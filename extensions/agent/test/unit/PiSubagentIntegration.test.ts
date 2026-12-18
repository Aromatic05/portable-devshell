import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";

import {
    DefaultResourceLoader,
    ModelRuntime,
    SessionManager,
    SettingsManager,
    createAgentSession,
} from "@earendil-works/pi-coding-agent";

import {
    createDevshellPiExtension,
    type DevshellPiToolSession,
} from "../../src/provider/pi/adapt/Bridge.ts";
import { createStandalonePiToolExposureSurface } from "../../src/provider/pi/adapt/StandaloneClient.ts";
import { PiToolExposureController } from "../../src/provider/pi/adapt/ToolExposure.ts";
import { PiAgentProfileCatalog } from "../../src/provider/pi/profile/Loader.ts";
import { PiMainRuntime } from "../../src/provider/pi/runtime/MainRuntime.ts";
import {
    PiSubagentRuntime,
    type PiAgentProfileCatalogLike,
} from "../../src/provider/pi/subagent/Runtime.ts";
import {
    attachPiSubagentTools,
    createPiSubagentTools,
    PI_SUBAGENT_TOOL_NAMES,
} from "../../src/provider/pi/subagent/Tools.ts";

type FauxContext = {
    systemPrompt?: string;
    messages: unknown[];
};

type FauxOptions = { signal?: AbortSignal };

type FauxModule = {
    fauxAssistantMessage(content: unknown, options?: { stopReason?: string }): unknown;
    fauxProvider(options?: Record<string, unknown>): {
        provider: unknown;
        getModel(): unknown;
        appendResponses(
            responses: Array<
                (
                    context: FauxContext,
                    options?: FauxOptions,
                ) => unknown | Promise<unknown> | unknown
            >,
        ): void;
        setResponses(
            responses: Array<
                (
                    context: FauxContext,
                    options?: FauxOptions,
                ) => unknown | Promise<unknown> | unknown
            >,
        ): void;
    };
    fauxToolCall(name: string, args: unknown): unknown;
};

async function loadFauxModule(): Promise<FauxModule> {
    const codingAgentEntry = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"));
    const codingAgentRoot = dirname(dirname(codingAgentEntry));
    const fauxPath = join(
        dirname(dirname(codingAgentRoot)),
        "@earendil-works",
        "pi-ai",
        "dist",
        "providers",
        "faux.js",
    );
    return (await import(pathToFileURL(fauxPath).href)) as FauxModule;
}

function record(value: unknown): Record<string, unknown> | undefined {
    return typeof value === "object" && value !== null && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : undefined;
}

function effectiveToolNames(context: FauxContext): Set<string> {
    const names = new Set<string>();
    for (const message of context.messages) {
        const system = record(message);
        if (system?.role !== "system") continue;
        if (Array.isArray(system.toolsRemoved)) {
            for (const tool of system.toolsRemoved) {
                const name = record(tool)?.name;
                if (typeof name === "string") names.delete(name);
            }
        }
        if (Array.isArray(system.toolsAdded)) {
            for (const tool of system.toolsAdded) {
                const name = record(tool)?.name;
                if (typeof name === "string") names.add(name);
            }
        }
    }
    return names;
}

function assertTaskToolExposure(context: FauxContext, allowed: boolean): void {
    const names = effectiveToolNames(context);
    assert.equal(names.has("task_manage"), true);
    assert.equal(names.has("task_input"), allowed);
    assert.equal(names.has("task_inspect"), allowed);
}

function lastToolResultText(context: FauxContext, toolName: string, isError: boolean): string {
    const result = context.messages
        .map(record)
        .reverse()
        .find((message) => message?.role === "toolResult");
    assert.ok(result);
    assert.equal(result.toolName, toolName);
    assert.equal(result.isError, isError);
    assert.ok(Array.isArray(result.content));
    const text = record(result.content[0])?.text;
    assert.ok(typeof text === "string");
    return text;
}

const existingTerminal = "existing-terminal";
const terminalId = "terminal-integration";
const terminalCursor = "terminal-cursor";
const terminalInput = "printf TERMINAL_ECHO\n";
const terminalCalls = [
    {
        name: "task_input",
        input: { task: terminalId, cursor: terminalCursor, input: terminalInput },
    },
] as const;

function terminalResponses(faux: FauxModule) {
    const call = (name: string, input: Record<string, unknown>) =>
        faux.fauxAssistantMessage(faux.fauxToolCall(name, input), { stopReason: "toolUse" });
    return [
        (context: FauxContext) => {
            assertTaskToolExposure(context, true);
            return call("task_input", terminalCalls[0].input);
        },
        (context: FauxContext) => {
            assert.match(lastToolResultText(context, "task_input", false), /TERMINAL_ECHO/u);
            return faux.fauxAssistantMessage("TERMINAL_DONE");
        },
    ];
}

function lastUserText(context: FauxContext): string {
    for (let index = context.messages.length - 1; index >= 0; index -= 1) {
        const message = record(context.messages[index]);
        if (message?.role !== "user") continue;
        const content = message.content;
        if (typeof content === "string") return content;
        if (!Array.isArray(content)) return "";
        return content
            .flatMap((part) => {
                const item = record(part);
                return item?.type === "text" && typeof item.text === "string" ? [item.text] : [];
            })
            .join("\n");
    }
    return "";
}

function toolResultDetails(result: unknown): Record<string, unknown> {
    const details = record(record(result)?.details);
    assert.notEqual(details, undefined);
    return details!;
}

function toolByName(runtime: PiSubagentRuntime, name: string) {
    const tool = createPiSubagentTools(runtime).find((candidate) => candidate.name === name);
    assert.notEqual(tool, undefined, `missing ${name}`);
    return {
        execute(toolCallId: string, params: Parameters<NonNullable<typeof tool>["execute"]>[1]) {
            return tool!.execute(
                toolCallId,
                params,
                undefined,
                undefined,
                {} as Parameters<NonNullable<typeof tool>["execute"]>[4],
            );
        },
    };
}

async function pollToolUntilIdle(
    runtime: PiSubagentRuntime,
    agent: string,
): Promise<Record<string, unknown>> {
    let cursor: number | undefined;
    for (let attempt = 0; attempt < 12; attempt += 1) {
        const details = toolResultDetails(
            await toolByName(runtime, "agent_poll").execute(`poll-until-idle-${attempt}`, {
                agents: [agent],
                ...(cursor === undefined ? {} : { cursor }),
                timeoutMs: 1_000,
            }),
        );
        const agents = details.agents as Array<Record<string, unknown>>;
        if (agents[0]?.activity === "idle") return details;
        assert.equal(typeof details.cursor, "number");
        cursor = details.cursor as number;
    }
    throw new Error(`Agent did not become idle: ${agent}`);
}

function createToolSession(
    callLog: Array<{ name: string; input: unknown }>,
): DevshellPiToolSession {
    const definitions = [
        [
            "file_read",
            { type: "object", properties: { files: { type: "array" } }, required: ["files"] },
        ],
        [
            "bash_run",
            {
                type: "object",
                properties: {
                    command: { type: "string" },
                    waitMs: { type: "number" },
                    pty: { type: "boolean" },
                },
                required: ["command"],
            },
        ],
        [
            "task_input",
            {
                type: "object",
                properties: {
                    task: { type: "string" },
                    input: { type: "string" },
                    cursor: { type: "string" },
                    waitMs: { type: "number" },
                    untilExit: { type: "boolean" },
                },
                required: ["task"],
            },
        ],
        [
            "task_inspect",
            { type: "object", properties: { task: { type: "string" } }, required: ["task"] },
        ],
        [
            "task_manage",
            {
                type: "object",
                properties: {
                    command: { type: "string" },
                    task: { type: "string" },
                    name: { type: "string" },
                    cwd: { type: "string" },
                    shell: { type: "string" },
                    cols: { type: "number" },
                    rows: { type: "number" },
                },
                required: ["command"],
            },
        ],
    ] as const;
    const modelTools = definitions.map(([name, inputSchema]) => ({
        description: `${name} test tool`,
        inputSchema,
        name,
    }));
    return {
        target: { instance: "integration", workspace: "/workspace" },
        modelTools,
        tools: modelTools,
        async callTool(name: string, input: unknown) {
            callLog.push({ name, input });
            if (name === "file_read") {
                return {
                    files: [
                        {
                            content: "1:PROFILE_CHILD_MARKER",
                            path: "./marker.txt",
                            view: "content",
                        },
                    ],
                };
            }
            if (name === "task_manage") {
                const args = record(input);
                const terminal = {
                    kind: "terminal",
                    persistent: true,
                    pty: true,
                    state: "running",
                };
                switch (args?.command) {
                    case "list":
                        return { tasks: [{ ...terminal, id: existingTerminal }] };
                    case "close":
                        return { taskId: args.task, killRequested: true, state: "exited" };
                    case "create":
                        if (args.task !== undefined) {
                            throw Object.assign(new Error("create does not accept task"), {
                                code: "tool.invalidArguments",
                            });
                        }
                        return { task: { ...terminal, id: terminalId }, cursor: terminalCursor };
                }
            }
            if (name === "task_input") {
                return { stdout: "TERMINAL_ECHO", stderr: "", termination: "running" };
            }
            if (name === "bash_run") {
                return {
                    stdout: "started",
                    stderr: "",
                    termination: "running",
                    waitReason: "timeout",
                    cursor: "1",
                    task: { id: "task-integration", status: "running" },
                };
            }
            return {};
        },
        async close() {},
    } as unknown as DevshellPiToolSession;
}

test("real Pi runtime executes Profile/Subagent and state-driven Agent/Process exposure end to end", async () => {
    const root = await mkdtemp(join(tmpdir(), "devshell-pi-subagent-integration-"));
    const agentDir = join(root, "agent");
    const cwd = join(root, "workspace");
    await mkdir(join(agentDir, "agents"), { recursive: true });
    await mkdir(cwd, { recursive: true });
    await writeFile(
        join(agentDir, "agents", "reviewer.md"),
        [
            "---",
            "name: reviewer",
            "models:",
            "  - missing/missing-model",
            "  - faux/faux-1",
            "---",
            "PROFILE_SENTINEL: reviewer instructions are active.",
        ].join("\n"),
        "utf8",
    );

    const fauxModule = await loadFauxModule();
    const faux = fauxModule.fauxProvider({ tokensPerSecond: 1_000_000 });
    const modelRuntime = await ModelRuntime.create({
        allowModelNetwork: false,
        authPath: join(agentDir, "auth.json"),
        modelsPath: join(agentDir, "models.json"),
    });
    modelRuntime.registerNativeProvider(faux.provider as never);
    const model = modelRuntime.getModel("faux", "faux-1");
    assert.notEqual(model, undefined);

    const runtimeForSubagents = new Proxy(modelRuntime, {
        get(target, property, receiver) {
            if (property === "checkAuth") return async () => ({ type: "api_key" as const });
            const value = Reflect.get(target, property, receiver);
            return typeof value === "function" ? value.bind(target) : value;
        },
    });

    const toolCalls: Array<{ name: string; input: unknown }> = [];
    const tools = createToolSession(toolCalls);
    const profiles: PiAgentProfileCatalogLike = new PiAgentProfileCatalog(agentDir, tools);
    const guiSessions = new Set<string>();
    const exposureRef: { current?: PiToolExposureController } = {};
    const subagents = new PiSubagentRuntime({
        agentDir,
        gui: {
            attach(session) {
                guiSessions.add(session.sessionId);
                return session.sessionId;
            },
            detach(session) {
                guiSessions.delete(session.sessionId);
            },
        },
        localCwd: cwd,
        modelRuntime: runtimeForSubagents as never,
        onChildrenChanged: (hasAliveChildren) => exposureRef.current?.setExpanded(hasAliveChildren),
        profiles,
        sdk: {
            DefaultResourceLoader,
            ModelRuntime,
            SessionManager,
            SettingsManager,
            createAgentSession,
            getAgentDir: () => agentDir,
        } as never,
        tools,
    });

    const baseExtension = createDevshellPiExtension(tools, {
        closeSessionOnShutdown: false,
    });
    const settingsManager = SettingsManager.create(cwd, agentDir);
    const resourceLoader = new DefaultResourceLoader({
        agentDir,
        cwd,
        extensionFactories: [
            {
                factory: async (pi) => {
                    await baseExtension(pi as never);
                    attachPiSubagentTools(pi as never, subagents);
                },
                hidden: true,
                name: "portable-devshell-integration",
            },
        ],
        settingsManager,
    });
    await resourceLoader.reload();
    const mainSessionManager = SessionManager.create(cwd, join(root, "main-sessions"));
    const { session: main } = await createAgentSession({
        agentDir,
        cwd,
        model,
        modelRuntime,
        noTools: "builtin",
        resourceLoader,
        sessionManager: mainSessionManager,
        settingsManager,
    });
    subagents.bindMain(() => ({
        model: main.agent.state.model,
        running: main.isStreaming,
        thinkingLevel: main.agent.state.thinkingLevel,
    }));
    const mainExposure = new PiToolExposureController(main as never, {
        expanded: PI_SUBAGENT_TOOL_NAMES,
        gateway: ["agent_spawn"],
    });
    exposureRef.current = mainExposure;

    try {
        const initial = new Set(main.getActiveToolNames());
        assert.equal(initial.has("agent_spawn"), true);
        assert.equal(initial.has("agent_poll"), false);
        assert.equal(initial.has("bash_run"), true);
        assert.equal(initial.has("task_input"), true);
        assert.equal(initial.has("task_inspect"), true);

        faux.setResponses([
            (context) => {
                const names = effectiveToolNames(context);
                assert.equal(names.has("agent_spawn"), false);
                assert.equal(names.has("bash_run"), true);
                assert.equal(names.has("task_input"), true);
                assert.equal(names.has("task_inspect"), true);
                return fauxModule.fauxAssistantMessage(
                    fauxModule.fauxToolCall("file_read", {
                        files: [{ path: "./marker.txt", view: "content" }],
                    }),
                    { stopReason: "toolUse" },
                );
            },
            (context) => {
                assert.equal(
                    context.messages.some((message) => record(message)?.role === "toolResult"),
                    true,
                );
                return fauxModule.fauxAssistantMessage("CHILD_FIRST_DONE");
            },
        ]);

        const spawnedResult = await toolByName(subagents, "agent_spawn").execute("spawn-1", {
            fork: false,
            name: "reviewer",
            profile: "reviewer",
            task: "read the marker file",
        });
        const spawned = toolResultDetails(spawnedResult);
        assert.equal(spawned.agent, "/root/main/reviewer");
        assert.equal(spawned.profile, "reviewer");
        assert.equal(spawned.model, "faux/faux-1");
        assert.equal(main.getActiveToolNames().includes("agent_poll"), true);
        assert.equal(main.getActiveToolNames().includes("agent_manage"), true);

        const polled = await pollToolUntilIdle(subagents, "/root/main/reviewer");
        const agents = polled.agents as Array<Record<string, unknown>>;
        assert.equal(agents[0]?.activity, "idle");
        assert.equal(record(agents[0]?.lastTurn)?.result, "CHILD_FIRST_DONE");
        assert.equal(
            toolCalls.some((call) => call.name === "file_read"),
            true,
        );

        faux.appendResponses([() => fauxModule.fauxAssistantMessage("CHILD_FOLLOWUP_DONE")]);
        await toolByName(subagents, "agent_interact").execute("interact-1", {
            agent: "/root/main/reviewer",
            interrupt: false,
            message: "follow up once",
        });
        const followup = await pollToolUntilIdle(subagents, "/root/main/reviewer");
        const followupAgents = followup.agents as Array<Record<string, unknown>>;
        assert.equal(record(followupAgents[0]?.lastTurn)?.result, "CHILD_FOLLOWUP_DONE");

        await assert.rejects(
            toolByName(subagents, "agent_spawn").execute("spawn-duplicate", {
                fork: false,
                name: "reviewer",
                task: "duplicate namespace",
            }),
            /Agent already exists/u,
        );

        const beforeTerminalCalls = toolCalls.length;
        faux.appendResponses(terminalResponses(fauxModule));
        await toolByName(subagents, "agent_interact").execute("interact-process", {
            agent: "reviewer",
            interrupt: false,
            message: "exercise child process",
        });
        const childProcess = await pollToolUntilIdle(subagents, "/root/main/reviewer");
        const childProcessAgents = childProcess.agents as Array<Record<string, unknown>>;
        assert.equal(record(childProcessAgents[0]?.lastTurn)?.result, "TERMINAL_DONE");
        assert.deepEqual(toolCalls.slice(beforeTerminalCalls), terminalCalls);

        let managedBlockStarted!: () => void;
        const managedBlock = new Promise<void>((resolve) => {
            managedBlockStarted = resolve;
        });
        faux.appendResponses([
            async (_context, options) => {
                managedBlockStarted();
                await new Promise<never>((_resolve, reject) => {
                    const signal = options?.signal;
                    const abort = () => reject(signal?.reason ?? new Error("aborted"));
                    if (signal?.aborted === true) abort();
                    else signal?.addEventListener("abort", abort, { once: true });
                });
            },
            () => fauxModule.fauxAssistantMessage("CHILD_AFTER_MANAGE_INTERRUPT"),
        ]);
        await toolByName(subagents, "agent_interact").execute("interact-manage-block", {
            agent: "reviewer",
            interrupt: false,
            message: "block for manage interrupt",
        });
        await managedBlock;
        const managedInterrupt = toolResultDetails(
            await toolByName(subagents, "agent_manage").execute("manage-interrupt", {
                action: "interrupt",
                agent: "reviewer",
            }),
        );
        assert.equal(managedInterrupt.activity, "idle");
        assert.equal(record(managedInterrupt.lastTurn)?.outcome, "interrupted");
        await toolByName(subagents, "agent_interact").execute("interact-after-manage-interrupt", {
            agent: "reviewer",
            interrupt: false,
            message: "resume after manage interrupt",
        });
        const managedResume = await pollToolUntilIdle(subagents, "/root/main/reviewer");
        const managedResumeAgents = managedResume.agents as Array<Record<string, unknown>>;
        assert.equal(
            record(managedResumeAgents[0]?.lastTurn)?.result,
            "CHILD_AFTER_MANAGE_INTERRUPT",
        );

        let blockedStarted!: () => void;
        const blocked = new Promise<void>((resolve) => {
            blockedStarted = resolve;
        });
        faux.appendResponses([
            async (_context, options) => {
                blockedStarted();
                await new Promise<never>((_resolve, reject) => {
                    const signal = options?.signal;
                    const abort = () => reject(signal?.reason ?? new Error("aborted"));
                    if (signal?.aborted === true) abort();
                    else signal?.addEventListener("abort", abort, { once: true });
                });
            },
            (context) => {
                assert.equal(lastUserText(context).includes("replacement"), true);
                return fauxModule.fauxAssistantMessage("CHILD_AFTER_INTERRUPT");
            },
        ]);
        await toolByName(subagents, "agent_interact").execute("interact-2", {
            agent: "reviewer",
            interrupt: false,
            message: "block until interrupted",
        });
        await blocked;

        const beforeMainWake = await subagents.poll({ timeoutMs: 0 });
        const wake = subagents.poll({ cursor: beforeMainWake.cursor, timeoutMs: 1_000 });
        setTimeout(() => subagents.notifyMainInput(), 10);
        const mainWake = await wake;
        assert.equal(
            mainWake.events.some((event) => event.agent === "/root/main" && event.type === "input"),
            true,
        );

        await toolByName(subagents, "agent_interact").execute("interact-3", {
            agent: "reviewer",
            interrupt: true,
            message: "replacement instruction",
        });
        const interruptedFollowup = await pollToolUntilIdle(subagents, "/root/main/reviewer");
        const interruptedAgents = interruptedFollowup.agents as Array<Record<string, unknown>>;
        assert.equal(record(interruptedAgents[0]?.lastTurn)?.result, "CHILD_AFTER_INTERRUPT");

        await toolByName(subagents, "agent_manage").execute("manage-1", {
            action: "terminate",
            agent: "reviewer",
        });
        assert.equal(main.getActiveToolNames().includes("agent_spawn"), true);
        assert.equal(main.getActiveToolNames().includes("agent_poll"), false);
        assert.equal(main.getActiveToolNames().includes("agent_manage"), false);
        await assert.rejects(
            toolByName(subagents, "agent_interact").execute("interact-dead", {
                agent: "reviewer",
                interrupt: false,
                message: "must fail",
            }),
            /Agent is terminated/u,
        );

        faux.appendResponses([
            (context) => {
                const names = effectiveToolNames(context);
                assert.equal(names.has("bash_run"), true);
                assert.equal(names.has("task_input"), true);
                assert.equal(names.has("task_inspect"), true);
                return fauxModule.fauxAssistantMessage(
                    fauxModule.fauxToolCall("bash_run", { command: "sleep 1", waitMs: 0 }),
                    { stopReason: "toolUse" },
                );
            },
            (context) => {
                const names = effectiveToolNames(context);
                assert.equal(names.has("task_input"), true);
                assert.equal(names.has("task_inspect"), true);
                assert.equal(names.has("task_manage"), true);
                return fauxModule.fauxAssistantMessage("MAIN_PROCESS_DONE");
            },
        ]);
        await main.prompt("exercise process exposure");
        assert.equal(
            toolCalls.some((call) => call.name === "bash_run"),
            true,
        );
        assert.equal(main.getActiveToolNames().includes("task_input"), true);
        assert.equal(main.getActiveToolNames().includes("task_inspect"), true);
        assert.equal(main.getActiveToolNames().includes("task_manage"), true);

        await assert.rejects(
            toolByName(subagents, "agent_spawn").execute("spawn-fork", {
                fork: true,
                name: "forked",
                task: "unsupported",
            }),
            /fork=true is not supported yet/u,
        );
    } finally {
        await subagents.close().catch(() => undefined);
        main.dispose();
        await rm(root, { force: true, recursive: true });
    }
});

for (const mode of ["embedded", "standalone"] as const) {
    test(`real Pi ${mode} main can use an allowed terminal tool on its first turn`, async (t) => {
        const root = await mkdtemp(join(tmpdir(), "devshell-pi-terminal-integration-"));
        t.after(() => rm(root, { force: true, recursive: true }));
        const agentDir = join(root, "agent");
        const cwd = join(root, "workspace");
        await mkdir(agentDir);
        await mkdir(cwd);

        const fauxModule = await loadFauxModule();
        const faux = fauxModule.fauxProvider({ tokensPerSecond: 1_000_000 });
        const modelRuntime = await ModelRuntime.create({
            allowModelNetwork: false,
            authPath: join(agentDir, "auth.json"),
            modelsPath: join(agentDir, "models.json"),
        });
        modelRuntime.registerNativeProvider(faux.provider as never);
        const model = modelRuntime.getModel("faux", "faux-1");
        assert.ok(model);

        const toolCalls: Array<{ name: string; input: unknown }> = [];
        const main = new PiMainRuntime({
            agentDir,
            gui: { attach: (session) => session.sessionId, detach() {} },
            localCwd: cwd,
            modelRuntime: modelRuntime as never,
            sdk: {
                DefaultResourceLoader,
                ModelRuntime,
                SessionManager,
                SettingsManager,
                createAgentSession,
                getAgentDir: () => agentDir,
            } as never,
            tools: createToolSession(toolCalls),
        });
        const mainState = () => ({ model, running: false });
        const settingsManager = SettingsManager.create(cwd, agentDir);
        const resourceLoader = new DefaultResourceLoader({
            agentDir,
            cwd,
            extensionFactories: [
                {
                    factory: async (pi) => {
                        await main.extension()(pi);
                        if (mode === "standalone") {
                            pi.on("session_start", () => {
                                main.bindMain(mainState, createStandalonePiToolExposureSurface(pi));
                            });
                        }
                    },
                    hidden: true,
                    name: "portable-devshell-terminal-integration",
                },
            ],
            settingsManager,
        });
        await resourceLoader.reload();
        const { session } = await createAgentSession({
            agentDir,
            cwd,
            model,
            modelRuntime,
            noTools: "builtin",
            resourceLoader,
            sessionManager: SessionManager.create(cwd, join(root, "sessions")),
            settingsManager,
        });
        try {
            if (mode === "embedded") main.bindMain(mainState, session);
            await session.bindExtensions({});
            faux.setResponses(terminalResponses(fauxModule));

            await session.prompt("exercise persistent terminal exposure");
            assert.deepEqual(toolCalls, terminalCalls);
            assert.equal(session.getLastAssistantText(), "TERMINAL_DONE");
        } finally {
            await main.close();
            session.dispose();
        }
    });

    test(`real Pi ${mode} main keeps denied terminal tools out of the model`, async (t) => {
        const root = await mkdtemp(join(tmpdir(), "devshell-pi-denied-terminal-integration-"));
        t.after(() => rm(root, { force: true, recursive: true }));
        const agentDir = join(root, "agent");
        const cwd = join(root, "workspace");
        await mkdir(agentDir);
        await mkdir(cwd);

        const fauxModule = await loadFauxModule();
        const faux = fauxModule.fauxProvider({ tokensPerSecond: 1_000_000 });
        const modelRuntime = await ModelRuntime.create({
            allowModelNetwork: false,
            authPath: join(agentDir, "auth.json"),
            modelsPath: join(agentDir, "models.json"),
        });
        modelRuntime.registerNativeProvider(faux.provider as never);
        const model = modelRuntime.getModel("faux", "faux-1");
        assert.ok(model);

        const toolCalls: Array<{ name: string; input: unknown }> = [];
        const main = new PiMainRuntime({
            agentDir,
            gui: { attach: (session) => session.sessionId, detach() {} },
            localCwd: cwd,
            modelRuntime: modelRuntime as never,
            sdk: {
                DefaultResourceLoader,
                ModelRuntime,
                SessionManager,
                SettingsManager,
                createAgentSession,
                getAgentDir: () => agentDir,
            } as never,
            tools: createToolSession(toolCalls),
        });
        const mainState = () => ({ model, running: false });
        const settingsManager = SettingsManager.create(cwd, agentDir);
        const resourceLoader = new DefaultResourceLoader({
            agentDir,
            cwd,
            extensionFactories: [
                {
                    factory: async (pi) => {
                        await main.extension()(pi);
                        if (mode === "standalone") {
                            pi.on("session_start", () => {
                                main.bindMain(mainState, createStandalonePiToolExposureSurface(pi));
                            });
                        }
                    },
                    hidden: true,
                    name: "portable-devshell-denied-terminal-integration",
                },
            ],
            settingsManager,
        });
        await resourceLoader.reload();
        const { session } = await createAgentSession({
            agentDir,
            cwd,
            excludeTools: ["task_input", "task_inspect"],
            model,
            modelRuntime,
            noTools: "builtin",
            resourceLoader,
            sessionManager: SessionManager.create(cwd, join(root, "sessions")),
            settingsManager,
        });
        try {
            if (mode === "embedded") main.bindMain(mainState, session);
            await session.bindExtensions({});
            faux.setResponses([
                (context) => {
                    assertTaskToolExposure(context, false);
                    return fauxModule.fauxAssistantMessage(
                        fauxModule.fauxToolCall("task_manage", { command: "list" }),
                        { stopReason: "toolUse" },
                    );
                },
                (context) => {
                    assertTaskToolExposure(context, false);
                    assert.match(
                        lastToolResultText(context, "task_manage", false),
                        /existing-terminal/u,
                    );
                    return fauxModule.fauxAssistantMessage("DENIED_TERMINAL_DONE");
                },
            ]);

            await session.prompt("do not use denied terminal tools");
            assert.deepEqual(toolCalls, [{ name: "task_manage", input: { command: "list" } }]);
            assert.equal(session.getLastAssistantText(), "DENIED_TERMINAL_DONE");
        } finally {
            await main.close();
            session.dispose();
        }
    });
}
