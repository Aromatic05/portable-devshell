import { mkdir } from "node:fs/promises";
import { join } from "node:path";

import { PiChildToolSession } from "../adapt/ChildToolSession.js";
import { PiGuiWeb } from "../render/GuiWeb.js";
import { PiMainRuntime } from "./MainRuntime.js";
import {
    PiSdkLoader,
    type PiModelLike,
    type PiModelRuntimeLike,
    type PiSdkModule,
    type PiSessionLike,
} from "./Sdk.js";
import type {
    PiChildAgentCommandMessage,
    PiChildAgentStartMessage,
    PiChildInitMessage,
    PiParentMessage,
} from "../protocol/Process.js";
import { deliverPiAgentMessage } from "./AgentCommands.js";
import { disposeManagedPiAgent } from "./AgentLifecycle.js";
import type { AgentWorkerTarget } from "../../../builtin/worker/AgentWorkerTarget.js";

interface ManagedPiAgent {
    localCwd: string;
    main: PiMainRuntime;
    session: PiSessionLike;
    target: AgentWorkerTarget;
    tools: PiChildToolSession;
}

let agentDir: string | undefined;
const agents = new Map<string, ManagedPiAgent>();
const toolSessions = new Map<string, PiChildToolSession>();
let gui: PiGuiWeb | undefined;
let modelRuntime: PiModelRuntimeLike | undefined;
let sdk: PiSdkModule | undefined;
let ownerLost = false;
let lastOwnerHeartbeatMs = Date.now();
const ownerHeartbeatTimeoutMs = readOwnerHeartbeatTimeout(process.argv[2]);
const ownerWatchdog = setInterval(
    () => {
        if (Date.now() - lastOwnerHeartbeatMs > ownerHeartbeatTimeoutMs) {
            loseOwner(new Error("Pi provider owner heartbeat timed out."));
        }
    },
    Math.max(25, Math.min(1_000, Math.floor(ownerHeartbeatTimeoutMs / 4))),
);
ownerWatchdog.unref();

process.on("message", (value: unknown) => {
    const message = value as PiParentMessage;
    if (message?.type === "owner.heartbeat") {
        lastOwnerHeartbeatMs = Date.now();
        return;
    }
    if (message?.type === "tool.result" || message?.type === "tool.progress") {
        toolSessions.get(message.agentId)?.accept(message);
        return;
    }
    void handleMessage(message).catch((error) => sendFailure(message, error));
});
process.once("disconnect", () => {
    loseOwner(new Error("Pi provider parent IPC disconnected."));
});

async function handleMessage(message: PiParentMessage): Promise<void> {
    switch (message.type) {
        case "init": {
            const upstream = await initialize(message);
            send({ ok: true, type: "ready", webUpstream: upstream.toString() });
            return;
        }
        case "agent.start":
            await startAgent(message);
            send({ id: message.id, ok: true, type: "result" });
            return;
        case "agent.command":
            await commandAgent(message);
            send({ id: message.id, ok: true, type: "result" });
            return;
        case "shutdown":
            await shutdown();
            send({ id: message.id, ok: true, type: "result" });
            setImmediate(() => process.exit(0));
            return;
    }
}

async function initialize(input: PiChildInitMessage): Promise<URL> {
    if (sdk !== undefined)
        throw new Error("Pi provider child is already initialized.");
    process.env.PI_CODING_AGENT_DIR = input.agentDirectory;
    process.env.PI_MANAGED_INSTALL_ROOT = input.managedInstallRoot;
    sdk = await new PiSdkLoader().load(input.entrypoint);
    agentDir = sdk.getAgentDir();
    await mkdir(agentDir, { recursive: true });
    modelRuntime = await sdk.ModelRuntime.create({
        authPath: join(agentDir, "auth.json"),
        modelsPath: join(agentDir, "models.json"),
    });
    gui = await PiGuiWeb.start(input.webBasePath);
    return gui.upstream;
}

async function startAgent(input: PiChildAgentStartMessage): Promise<void> {
    if (agents.has(input.agentId))
        throw new Error(`Pi Agent already exists: ${input.agentId}`);
    const activeSdk = requireSdk();
    const activeAgentDir = requireAgentDir();
    const activeModelRuntime = requireModelRuntime();
    const activeGui = requireGui();
    await mkdir(input.localCwd, { recursive: true });
    const tools = new PiChildToolSession({
        agentId: input.agentId,
        ...(input.capabilities === undefined
            ? {}
            : { capabilities: input.capabilities }),
        modelTools: input.modelTools,
        send,
        ...(input.skillPolicy === undefined
            ? {}
            : { skillPolicy: input.skillPolicy }),
        target: input.target,
        tools: input.tools,
    });
    toolSessions.set(input.agentId, tools);

    const settingsManager = activeSdk.SettingsManager.create(
        input.localCwd,
        activeAgentDir,
    );
    const main = new PiMainRuntime({
        agentDir: activeAgentDir,
        gui: activeGui,
        localCwd: input.localCwd,
        modelRuntime: activeModelRuntime,
        sdk: activeSdk,
        tools,
    });
    const mainExtension = main.extension();
    const resourceLoader = new activeSdk.DefaultResourceLoader({
        agentDir: activeAgentDir,
        cwd: input.localCwd,
        extensionFactories: [
            {
                factory: mainExtension,
                hidden: true,
                name: "portable-devshell",
            },
        ],
        settingsManager,
    });
    let session: PiSessionLike | undefined;
    try {
        await resourceLoader.reload();
        const sessionManager = activeSdk.SessionManager.create(
            input.localCwd,
            join(activeAgentDir, "sessions"),
        );
        const created = await activeSdk.createAgentSession({
            agentDir: activeAgentDir,
            cwd: input.localCwd,
            modelRuntime: activeModelRuntime,
            noTools: "builtin",
            resourceLoader,
            sessionManager,
            settingsManager,
        });
        session = created.session;
        session.setSessionName?.(
            `/root/main · ${input.target.instance}:${input.target.workspace}`,
        );
        activeGui.attach(session, input.localCwd);
        const activeSession = session;
        main.bindMain(
            () => sessionMainState(activeSession),
            activeSession,
        );
        agents.set(input.agentId, {
            localCwd: input.localCwd,
            main,
            session,
            target: { ...input.target },
            tools,
        });
    } catch (error) {
        await main.close().catch(() => undefined);
        session?.dispose();
        try {
            await tools.close().catch(() => undefined);
        } finally {
            toolSessions.delete(input.agentId);
        }
        throw error;
    }
}

async function commandAgent(
    message: PiChildAgentCommandMessage,
): Promise<void> {
    if (message.command === "stop") {
        await stopAgent(message.agentId);
        return;
    }
    const managed = requireAgent(message.agentId);
    const active = managed.session;
    switch (message.command) {
        case "prompt":
            managed.main.notifyMainInput();
            await deliverPiAgentMessage(
                active,
                "prompt",
                requireMessage(message),
            );
            return;
        case "steer":
            managed.main.notifyMainInput();
            await deliverPiAgentMessage(
                active,
                "steer",
                requireMessage(message),
            );
            return;
        case "followUp":
            managed.main.notifyMainInput();
            await deliverPiAgentMessage(
                active,
                "followUp",
                requireMessage(message),
            );
            return;
        case "wait":
            await active.waitForIdle();
            return;
        case "abort":
            await active.abort();
            return;
        case "reload":
            if (active.isStreaming === true)
                throw new Error(
                    "Cannot reload a Pi Agent while a turn is active.",
                );
            await active.reload();
            return;
    }
}

async function stopAgent(agentId: string): Promise<void> {
    const active = agents.get(agentId);
    if (active === undefined) return;
    agents.delete(agentId);
    try {
        await active.main.close();
        await disposeManagedPiAgent(active, requireGui());
    } finally {
        try {
            await active.tools.close();
        } finally {
            toolSessions.delete(agentId);
        }
    }
}

async function shutdown(): Promise<void> {
    clearInterval(ownerWatchdog);
    for (const agentId of [...agents.keys()]) {
        await stopAgent(agentId).catch(() => undefined);
    }
    await gui?.stop();
    gui = undefined;
    modelRuntime = undefined;
    sdk = undefined;
    toolSessions.clear();
}

function loseOwner(error: Error): void {
    if (ownerLost) return;
    ownerLost = true;
    clearInterval(ownerWatchdog);
    for (const session of toolSessions.values()) session.disconnect(error);
    const forceExit = setTimeout(() => process.exit(0), 2_000);
    void shutdown().finally(() => {
        clearTimeout(forceExit);
        process.exit(0);
    });
}

function readOwnerHeartbeatTimeout(value: string | undefined): number {
    if (value === undefined) return 10_000;
    const parsed = Number(value);
    if (!Number.isInteger(parsed) || parsed < 50 || parsed > 60_000) {
        throw new TypeError("Pi provider owner heartbeat timeout is invalid.");
    }
    return parsed;
}

function requireAgent(agentId: string): ManagedPiAgent {
    const active = agents.get(agentId);
    if (active !== undefined) return active;
    throw new Error(`Unknown Pi Agent: ${agentId}`);
}

function requireSdk(): PiSdkModule {
    if (sdk !== undefined) return sdk;
    throw new Error("Pi provider child is not initialized.");
}

function requireAgentDir(): string {
    if (agentDir !== undefined) return agentDir;
    throw new Error("Pi provider child has no state directory.");
}

function requireModelRuntime(): PiModelRuntimeLike {
    if (modelRuntime !== undefined) return modelRuntime;
    throw new Error("Pi provider child model runtime is not initialized.");
}

function requireGui(): PiGuiWeb {
    if (gui !== undefined) return gui;
    throw new Error("Pi provider child WebUI is not initialized.");
}

function requireMessage(message: PiChildAgentCommandMessage): string {
    if (typeof message.message === "string" && message.message.length > 0)
        return message.message;
    throw new Error(`${message.command} requires a message.`);
}

function sessionMainState(session: PiSessionLike): {
    model?: PiModelLike;
    running: boolean;
    thinkingLevel?: string;
} {
    const state = session.agent?.state;
    return {
        ...(state?.model === undefined ? {} : { model: state.model }),
        running: session.isStreaming === true,
        ...(state?.thinkingLevel === undefined
            ? {}
            : { thinkingLevel: state.thinkingLevel }),
    };
}

function sendFailure(message: PiParentMessage, error: unknown): void {
    const text = error instanceof Error ? error.message : String(error);
    if (message.type === "init") {
        send({ error: text, ok: false, type: "ready" });
        return;
    }
    if (
        message.type === "owner.heartbeat" ||
        message.type === "tool.result" ||
        message.type === "tool.progress"
    )
        return;
    send({ error: text, id: message.id, ok: false, type: "result" });
}

function send(message: object): void {
    process.send?.(message);
}
