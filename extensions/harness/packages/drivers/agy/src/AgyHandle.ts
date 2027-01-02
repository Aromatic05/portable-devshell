import {
    asString,
    isRecord,
    pickString,
    StdioSessionHandle,
    type DriverOpenOptions,
    type HarnessHandle,
    type NativeSubagentSnapshot,
} from "@portable-devshell/harness-driver-core";

import {
    cmpVer,
    collectAgyConvIds,
    ensureManagedAgyStrictAgent,
    getAgyPromptAppendFlag,
    parseAntigravityVersion,
    resolveAgyMode,
} from "./AgyProtocol.js";
import {
    queryAgySubagentsFromDb,
    readAgySessionContextWindow,
    readAgySubagentTranscript,
} from "./AgySubagents.js";

const MCP_SERVER_NAME = "devshell-harness";

export async function openAgyHandle(options: DriverOpenOptions): Promise<HarnessHandle> {
    const command = options.instanceConfig.command?.trim() || "agy";
    const isStrict = options.executionMode === "devshell-strict";
    const env: Record<string, string | undefined> = {
        ...options.instanceConfig.env,
        ...options.env,
    };
    const homeDir = env.HOME || (Object.hasOwn(env, "HOME") ? undefined : process.env.HOME);
    const geminiHome =
        env.GEMINI_HOME ||
        (Object.hasOwn(env, "GEMINI_HOME") ? undefined : process.env.GEMINI_HOME);
    const rawArgs = [...(options.instanceConfig.args ?? [])];
    const args = rawArgs.includes("acp") ? [...rawArgs] : ["acp", ...rawArgs];

    if (
        !isStrict &&
        options.approvalProfile === "auto" &&
        !args.includes("--dangerously-skip-permissions")
    ) {
        args.push("--dangerously-skip-permissions");
    }
    if (isStrict) {
        const agentName = await ensureManagedAgyStrictAgent(true, homeDir, geminiHome);
        if (!rawArgs.some((a) => a === "--agent" || a.startsWith("--agent="))) {
            args.push("--agent", agentName);
        }
    }

    const subagentWatchers = new Set<(nodes: readonly NativeSubagentSnapshot[]) => void>();
    const watcherTimers = new Set<NodeJS.Timeout>();
    const callIdByExternalId = new Map<string, string>();
    const displayNameByExternalId = new Map<string, string>();
    const pendingSubagentCalls = new Map<string, { readonly displayName?: string }>();
    let currentSessionId = options.externalSessionId;

    const querySubagents = (sessionId: string | undefined): NativeSubagentSnapshot[] => {
        if (!sessionId) return [];
        return queryAgySubagentsFromDb({
            parentSessionId: sessionId,
            args: options.instanceConfig.args,
            homeDir,
            geminiHome,
            callIdByExternalId,
            displayNameByExternalId,
        });
    };

    const flushSubagentWatchers = () => {
        if (subagentWatchers.size === 0 || !currentSessionId) return;
        const nodes = querySubagents(currentSessionId);
        for (const fn of subagentWatchers) {
            try {
                fn(nodes);
            } catch {
                // isolate listener
            }
        }
    };

    const handle = await StdioSessionHandle.open({
        driverKind: "agy",
        command,
        args,
        env,
        openOptions: options,
        hooks: {
            canSteer(agentInfo) {
                const ver = parseAntigravityVersion(asString(agentInfo?.version));
                return ver === undefined || cmpVer(ver, [1, 5, 0]) >= 0;
            },
            preferResumeMethod: true,
            eagerAuthenticate: true,
            selectAuthMethod(methods) {
                return (
                    methods.find((m) => m.id === "oauth-personal")?.id ??
                    methods.find((m) => !m.type || m.type === "agent")?.id ??
                    "oauth-personal"
                );
            },
            buildSessionMeta({ agentInfo, agentCapabilities, mcpServers, systemInstructions }) {
                const ver = parseAntigravityVersion(asString(agentInfo?.version));
                const agy: Record<string, unknown> = {};
                let systemPromptSentViaMeta = false;
                if (mcpServers.length > 0 && (ver === undefined || cmpVer(ver, [1, 5, 26]) >= 0)) {
                    agy.eagerMcpServers = [MCP_SERVER_NAME];
                }
                if (
                    systemInstructions?.trim() &&
                    getAgyPromptAppendFlag(agentCapabilities) !== false
                ) {
                    agy.systemPrompt = { append: systemInstructions.trim() };
                    systemPromptSentViaMeta = true;
                }
                return {
                    ...(Object.keys(agy).length > 0 ? { meta: { antigravity: agy } } : {}),
                    systemPromptSentViaMeta,
                };
            },
            resolveMode: resolveAgyMode,
            readContextWindow(sessionId) {
                currentSessionId = sessionId;
                return readAgySessionContextWindow(
                    sessionId,
                    options.instanceConfig.args,
                    homeDir,
                    geminiHome,
                );
            },
            collectToolOutputIds(rawOutput, meta) {
                return collectAgyConvIds(meta, 0, collectAgyConvIds(rawOutput));
            },
            onToolCall(callId, toolName, rawInput) {
                if (toolName === "invoke_subagent" && isRecord(rawInput)) {
                    pendingSubagentCalls.set(callId, {
                        displayName: pickString(rawInput, "Role", "role", "TypeName", "typeName"),
                    });
                }
            },
            onToolResult(callId, rawOutput, content) {
                const subMeta = pendingSubagentCalls.get(callId);
                if (!subMeta) return;
                pendingSubagentCalls.delete(callId);
                for (const cid of collectAgyConvIds(rawOutput, 0, collectAgyConvIds(content))) {
                    callIdByExternalId.set(cid, callId);
                    if (subMeta.displayName) displayNameByExternalId.set(cid, subMeta.displayName);
                }
                flushSubagentWatchers();
            },
            onTurnEnd() {
                flushSubagentWatchers();
            },
            watchNativeSubagents(getSessionId, onSnapshot) {
                let lastSig = "";
                const emitIfChanged = (nodes: readonly NativeSubagentSnapshot[]) => {
                    const sig = JSON.stringify(nodes);
                    if (sig !== lastSig) {
                        lastSig = sig;
                        onSnapshot(nodes);
                    }
                };
                subagentWatchers.add(emitIfChanged);
                const poll = () => {
                    currentSessionId = getSessionId();
                    if (!currentSessionId) return;
                    emitIfChanged(querySubagents(currentSessionId));
                };
                poll();
                const timer = setInterval(poll, 750);
                timer.unref?.();
                watcherTimers.add(timer);
                return {
                    stop: () => {
                        clearInterval(timer);
                        watcherTimers.delete(timer);
                        subagentWatchers.delete(emitIfChanged);
                    },
                };
            },
            readNativeSubagentTranscript(externalId, opts) {
                return readAgySubagentTranscript({
                    conversationId: externalId,
                    args: options.instanceConfig.args,
                    homeDir,
                    geminiHome,
                    limit: opts.limit,
                    signal: opts.signal,
                });
            },
        },
    });
    currentSessionId = handle.externalSessionId;

    const origClose = handle.close.bind(handle);
    handle.close = async () => {
        for (const t of watcherTimers) clearInterval(t);
        watcherTimers.clear();
        subagentWatchers.clear();
        await origClose();
    };
    return handle;
}
