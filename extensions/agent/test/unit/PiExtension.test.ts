import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import type { JsonValue } from "@portable-devshell/shared";

import {
    buildDevshellPiSystemPrompt,
    buildFileEditLarkGrammar,
    createDevshellPiExtension,
    expandDevshellPiPromptTemplate,
    loadDevshellPiWorkspaceContext,
    loadDevshellPiWorkspaceResources,
    transformDevshellPiSkillInput,
    type DevshellPiToolDefinition,
    type PiToolLike,
} from "../../src/provider/pi/adapt/index.ts";
import { selectDefaultLocalInstanceName } from "../../src/provider/pi/adapt/StandaloneClient.ts";
import { projectAgentModelTools } from "../../src/builtin/provider/AgentToolProjection.ts";

type PiToolResult = Awaited<ReturnType<PiToolLike["execute"]>>;
type PiTextContent = Extract<PiToolResult["content"][number], { type: "text" }>;

const piToolContext = {} as Parameters<PiToolLike["execute"]>[4];

function executePiTool(
    tool: PiToolLike,
    toolCallId: string,
    params: Parameters<PiToolLike["execute"]>[1],
    onUpdate?: Parameters<PiToolLike["execute"]>[3],
): Promise<PiToolResult> {
    return tool.execute(toolCallId, params, undefined, onUpdate, piToolContext);
}

function firstText(result: PiToolResult): string {
    const content = result.content[0];
    assert.equal(content?.type, "text");
    if (content?.type !== "text") throw new Error("Expected text tool content.");
    return content.text;
}

function textOnlyContent(result: PiToolResult): PiTextContent[] {
    return result.content.map((content) => {
        assert.equal(content.type, "text");
        if (content.type !== "text") throw new Error("Expected text tool content.");
        return content;
    });
}

test("Pi devshell tool forwards Worker progress through Pi onUpdate before the final result", async () => {
    let registeredTool: PiToolLike | undefined;
    const extension = createDevshellPiExtension(
        {
            target: { instance: "worker-a", workspace: "/repo" },
            modelTools: [
                {
                    description: "Run bash",
                    inputSchema: { type: "object" },
                    name: "bash_run",
                },
            ],
            tools: [
                {
                    description: "Run bash",
                    inputSchema: { type: "object" },
                    name: "bash_run",
                },
            ],
            async callTool(
                _toolName,
                _input,
                operationId,
                _signal,
                onProgress,
            ) {
                assert.equal(operationId, "call-stream");
                onProgress?.({
                    durationMs: 125,
                    stderr: "",
                    stdout: "partial\n",
                    termination: "running",
                });
                return {
                    durationMs: 250,
                    exitCode: 0,
                    stderr: "",
                    stdout: "partial\nfinal\n",
                    termination: "exited",
                };
            },
            close() {},
        },
        { closeSessionOnShutdown: false },
    );
    await extension({
        getCommands: () => [],
        on() {},
        registerCommand() {},
        registerTool(tool) {
            registeredTool = tool;
        },
        sendUserMessage() {},
    });
    assert.notEqual(registeredTool, undefined);
    const updates: PiToolResult[] = [];

    const result = await executePiTool(
        registeredTool!,
        "call-stream",
        { command: "printf partial; printf final" },
        (update) => updates.push(update),
    );

    assert.equal(updates.length, 1);
    assert.deepEqual(updates[0]?.details, {
        durationMs: 125,
        stderr: "",
        stdout: "partial\n",
        termination: "running",
    });
    assert.match(firstText(updates[0]!), /partial/u);
    assert.deepEqual(result.details, {
        durationMs: 250,
        exitCode: 0,
        stderr: "",
        stdout: "partial\nfinal\n",
        termination: "exited",
    });
});

async function loadPiAiModule<T>(...relativeParts: string[]): Promise<T> {
    const codingAgentEntry = fileURLToPath(
        import.meta.resolve("@earendil-works/pi-coding-agent"),
    );
    const codingAgentRoot = dirname(dirname(codingAgentEntry));
    const modulePath = join(
        dirname(dirname(codingAgentRoot)),
        "@earendil-works",
        "pi-ai",
        "dist",
        ...relativeParts,
    );
    return (await import(pathToFileURL(modulePath).href)) as T;
}

test("Pi code_eval exposes raw source with grammar-constrained sampling and passes pi-ai provider adapters", async () => {
    const registeredTools = new Map<string, PiToolLike>();
    const calls: JsonValue[] = [];
    const modelTools = projectAgentModelTools(
        [
            {
                description:
                    "Execute JS. Pass `describe` instead of `source` for docs.",
                inputSchema: {
                    additionalProperties: false,
                    properties: {
                        describe: { type: "string" },
                        filter: { type: "string" },
                        source: { minLength: 1, type: "string" },
                        timeoutMs: { type: "integer" },
                    },
                    type: "object",
                },
                name: "code_eval",
            },
            {
                description: "Edit files",
                inputSchema: {
                    additionalProperties: false,
                    properties: {
                        changes: { minLength: 1, type: "string" },
                        resultDetail: { enum: ["summary", "diff"], type: "string" },
                    },
                    required: ["changes"],
                    type: "object",
                },
                name: "file_edit",
            },
            {
                description: "Manage tasks",
                inputSchema: {
                    additionalProperties: false,
                    properties: {
                        cols: { type: ["integer", "null"] },
                        command: { enum: ["list", "create", "close"], type: "string" },
                        cwd: { type: ["string", "null"] },
                        name: { type: ["string", "null"] },
                        rows: { type: ["integer", "null"] },
                        shell: { type: ["string", "null"] },
                        task: { type: ["string", "null"] },
                    },
                    required: ["command"],
                    type: "object",
                },
                name: "task_manage",
            },
        ],
        { codeMode: true, taskHandles: true },
    );
    const extension = createDevshellPiExtension(
        {
            target: { instance: "worker-a", workspace: "/repo" },
            modelTools,
            tools: [],
            async callTool(_toolName, input) {
                calls.push(input);
                return { hasValue: true, mode: "eval", value: 3 };
            },
            close() {},
        },
        { closeSessionOnShutdown: false },
    );
    await extension({
        getCommands: () => [],
        on() {},
        registerCommand() {},
        registerTool(tool) {
            registeredTools.set(tool.name, tool);
        },
        sendUserMessage() {},
    });

    const codeEvalTool = registeredTools.get("code_eval");
    const fileEditTool = registeredTools.get("file_edit");
    const taskManageTool = registeredTools.get("task_manage");
    assert.notEqual(codeEvalTool, undefined);
    assert.notEqual(fileEditTool, undefined);
    assert.notEqual(taskManageTool, undefined);
    assert.deepEqual(codeEvalTool?.parameters, {
        additionalProperties: false,
        properties: {
            source: {
                description:
                    "Raw JavaScript code to execute in DevShell Code Mode (no markdown code fence).",
                minLength: 1,
                type: "string",
            },
        },
        required: ["source"],
        type: "object",
    });
    assert.deepEqual(codeEvalTool?.constrainedSampling, {
        type: "grammar",
        variants: { openai_lark: "start: /.+/s" },
    });
    assert.doesNotMatch(codeEvalTool?.description ?? "", /\bdescribe\b/u);
    assert.match(codeEvalTool?.description ?? "", /raw JS \(not JSON, no markdown code fence\)/u);
    assert.match(codeEvalTool?.description ?? "", /devshell\.help\(/u);

    // Verify real pi-ai grammar resolution, OpenAI Responses custom/function fallback,
    // Google conversion, and argument validation against the registered Pi tools.
    const constrained = await loadPiAiModule<{
        resolveGrammarConstrainedSampling(
            tool: PiToolLike,
            supportsOpenAIGrammarTools: boolean,
        ): { definition: string; format: string; inputProperty: string } | undefined;
    }>("api", "constrained-sampling.js");
    const openaiResponses = await loadPiAiModule<{
        convertResponsesTools(
            tools: PiToolLike[],
            options?: { supportsOpenAIGrammarTools?: boolean; strict?: boolean | null },
        ): Array<Record<string, unknown>>;
    }>("api", "openai-responses-shared.js");
    const googleShared = await loadPiAiModule<{
        convertTools(tools: PiToolLike[]): Array<{ functionDeclarations: Array<Record<string, unknown>> }>;
    }>("api", "google-shared.js");
    const validation = await loadPiAiModule<{
        validateToolArguments(
            tool: PiToolLike,
            toolCall: { arguments: Record<string, unknown>; name: string },
        ): Record<string, unknown>;
    }>("utils", "validation.js");

    assert.deepEqual(
        constrained.resolveGrammarConstrainedSampling(codeEvalTool!, true),
        {
            definition: "start: /.+/s",
            format: "lark",
            inputProperty: "source",
        },
    );
    assert.equal(
        constrained.resolveGrammarConstrainedSampling(codeEvalTool!, false),
        undefined,
    );

    const openaiGrammarTools = openaiResponses.convertResponsesTools(
        [codeEvalTool!, fileEditTool!, taskManageTool!],
        { strict: false, supportsOpenAIGrammarTools: true },
    );
    assert.equal(openaiGrammarTools[0]?.type, "custom");
    assert.deepEqual(openaiGrammarTools[0]?.format, {
        definition: "start: /.+/s",
        syntax: "lark",
        type: "grammar",
    });
    assert.equal(openaiGrammarTools[1]?.type, "custom");
    assert.equal(openaiGrammarTools[1]?.name, "file_edit");
    assert.equal(
        (openaiGrammarTools[1]?.format as { syntax?: string; type?: string })?.type,
        "grammar",
    );
    assert.equal(
        (openaiGrammarTools[1]?.format as { syntax?: string })?.syntax,
        "lark",
    );
    assert.match(
        (openaiGrammarTools[1]?.format as { definition?: string })?.definition ?? "",
        /\*\*\* Begin Patch[\s\S]*\*\*\* End Patch/u,
    );
    assert.match(fileEditTool?.description ?? "", /\*\*\* Begin Patch/u);
    assert.equal(openaiGrammarTools[2]?.type, "function");

    const openaiFallbackTools = openaiResponses.convertResponsesTools(
        [codeEvalTool!, fileEditTool!],
        { strict: false, supportsOpenAIGrammarTools: false },
    );
    assert.equal(openaiFallbackTools[0]?.type, "function");
    assert.equal(openaiFallbackTools[1]?.type, "function");

    // Remote-enabled file_edit keeps OpenAI Lark constrained sampling via an optional first-line `instance: <name>` header.
    let remoteFileEditTool: PiToolLike | undefined;
    const remoteCalls: Array<{ input: unknown; name: string }> = [];
    const remoteExtension = createDevshellPiExtension(
        {
            target: { instance: "worker-a", workspace: "/repo" },
            modelTools: projectAgentModelTools(
                [
                    {
                        description: "Edit files",
                        inputSchema: {
                            additionalProperties: false,
                            properties: {
                                changes: { minLength: 1, type: "string" },
                                instance: { type: "string" },
                            },
                            required: ["changes"],
                            type: "object",
                        },
                        name: "file_edit",
                    },
                ],
                { remoteManagement: true },
            ),
            tools: [],
            async callTool(name, input) {
                remoteCalls.push({ input, name });
                return { operations: [] };
            },
            close() {},
        },
        { closeSessionOnShutdown: false },
    );
    await remoteExtension({
        getCommands: () => [],
        on() {},
        registerCommand() {},
        registerTool(tool) {
            remoteFileEditTool = tool;
        },
        sendUserMessage() {},
    });
    const remoteSampling =
        typeof remoteFileEditTool?.constrainedSampling === "object" &&
        remoteFileEditTool.constrainedSampling.type === "grammar"
            ? remoteFileEditTool.constrainedSampling
            : undefined;
    assert.notEqual(remoteSampling, undefined);
    assert.match(
        remoteSampling?.variants?.openai_lark ?? "",
        /start:\s*instance_header\?\s*begin_patch/u,
    );
    const remoteOpenaiTools = openaiResponses.convertResponsesTools(
        [remoteFileEditTool!],
        { strict: false, supportsOpenAIGrammarTools: true },
    );
    assert.equal(remoteOpenaiTools[0]?.type, "custom");
    assert.equal(
        (remoteOpenaiTools[0]?.format as { syntax?: string; type?: string })?.syntax,
        "lark",
    );
    await executePiTool(remoteFileEditTool!, "call-remote-edit", {
        changes:
            "instance: aromatic-pc\n*** Begin Patch\n*** Add File: /tmp/a.txt\n+hi\n*** End Patch\n",
    });
    assert.deepEqual(remoteCalls, [
        {
            input: {
                changes: "*** Begin Patch\n*** Add File: /tmp/a.txt\n+hi\n*** End Patch\n",
                instance: "aromatic-pc",
                resultDetail: "diff",
            },
            name: "file_edit",
        },
    ]);

    // Local-only file_edit (remoteManagement: false) must reject an `instance:` header instead of silently editing local.
    let localOnlyFileEditTool: PiToolLike | undefined;
    const localOnlyExtension = createDevshellPiExtension(
        {
            target: { instance: "worker-a", workspace: "/repo" },
            modelTools: projectAgentModelTools(
                [
                    {
                        description: "Edit files",
                        inputSchema: {
                            additionalProperties: false,
                            properties: {
                                changes: { minLength: 1, type: "string" },
                            },
                            required: ["changes"],
                            type: "object",
                        },
                        name: "file_edit",
                    },
                ],
                { remoteManagement: false },
            ),
            tools: [],
            async callTool() {
                throw new Error("local-only file_edit must not dispatch when instance: header is rejected");
            },
            close() {},
        },
        { closeSessionOnShutdown: false },
    );
    await localOnlyExtension({
        getCommands: () => [],
        on() {},
        registerCommand() {},
        registerTool(tool) {
            localOnlyFileEditTool = tool;
        },
        sendUserMessage() {},
    });
    const localOnlySampling =
        typeof localOnlyFileEditTool?.constrainedSampling === "object" &&
        localOnlyFileEditTool.constrainedSampling.type === "grammar"
            ? localOnlyFileEditTool.constrainedSampling
            : undefined;
    assert.notEqual(localOnlySampling, undefined);
    assert.doesNotMatch(
        localOnlySampling?.variants?.openai_lark ?? "",
        /instance_header/u,
    );
    await assert.rejects(
        () =>
            executePiTool(localOnlyFileEditTool!, "call-local-reject", {
                changes:
                    "instance: aromatic-pc\n*** Begin Patch\n*** Add File: /tmp/a.txt\n+hi\n*** End Patch\n",
            }),
        /Remote instance routing is disabled for file_edit/u,
    );

    // Ensure task_manage keeps top-level properties for Anthropic/Google/OpenAI compatibility.
    const taskManageParams = taskManageTool!.parameters as Record<string, unknown>;
    assert.equal(taskManageParams.oneOf, undefined);
    assert.equal(taskManageParams.anyOf, undefined);
    assert.deepEqual(
        Object.keys((taskManageParams.properties ?? {}) as Record<string, unknown>).sort(),
        ["command", "cwd", "instance", "name", "task"],
    );
    const googleDecls = googleShared.convertTools([codeEvalTool!, taskManageTool!])[0]!.functionDeclarations;
    assert.equal(googleDecls.length, 2);

    assert.deepEqual(
        validation.validateToolArguments(codeEvalTool!, {
            arguments: { source: "1 + 1" },
            name: "code_eval",
        }),
        { source: "1 + 1" },
    );
    assert.deepEqual(
        validation.validateToolArguments(taskManageTool!, {
            arguments: { command: "create", name: "sh1", task: 1 },
            name: "task_manage",
        }),
        { command: "create", name: "sh1", task: 1 },
    );

    const result = await executePiTool(codeEvalTool!, "call-code", {
        source: "const value = await devshell.file.glob({patterns: ['.']}); value.entries.length",
    });
    assert.deepEqual(calls, [
        {
            source: "const value = await devshell.file.glob({patterns: ['.']}); value.entries.length",
        },
    ]);
    assert.equal(firstText(result), "3");
});

test("Pi devshell structured tool failures remain errors with model-visible metadata", async () => {
    let registeredTool: PiToolLike | undefined;
    let toolResultHandler:
        | ((event: {
              content: Array<{ text: string; type: "text" }>;
              details: unknown;
              input: Record<string, unknown>;
              isError: boolean;
              toolCallId: string;
              toolName: string;
          }) =>
              | Promise<
                    | {
                          content?: Array<{ text: string; type: "text" }>;
                          details?: unknown;
                          isError?: boolean;
                      }
                    | void
                >
              | {
                    content?: Array<{ text: string; type: "text" }>;
                    details?: unknown;
                    isError?: boolean;
                }
              | void)
        | undefined;
    const extension = createDevshellPiExtension(
        {
            target: { instance: "worker-a", workspace: "/repo" },
            modelTools: [
                {
                    description: "Edit files",
                    inputSchema: { type: "object" },
                    name: "file_edit",
                },
            ],
            tools: [
                {
                    description: "Edit files",
                    inputSchema: { type: "object" },
                    name: "file_edit",
                },
            ],
            async callTool() {
                throw Object.assign(new Error("snapshot required"), {
                    code: "file.snapshotRequired",
                    details: { path: "./document.txt" },
                    retryable: true,
                });
            },
            close() {},
        },
        { closeSessionOnShutdown: false },
    );
    await extension({
        getCommands: () => [],
        on(event: string, handler: unknown) {
            if (event === "tool_result") {
                toolResultHandler = handler as typeof toolResultHandler;
            }
        },
        registerCommand() {},
        registerTool(tool) {
            registeredTool = tool;
        },
        sendUserMessage() {},
    });
    assert.notEqual(registeredTool, undefined);
    assert.notEqual(toolResultHandler, undefined);

    const result = await executePiTool(registeredTool!, "call-error", {
        changes: "...",
    });
    const modelText = firstText(result);
    assert.match(modelText, /^error=/u);
    assert.deepEqual(JSON.parse(modelText.slice("error=".length)), {
        code: "file.snapshotRequired",
        details: { path: "./document.txt" },
        message: "snapshot required",
        retryable: true,
    });

    const hookResult = await toolResultHandler!({
        content: textOnlyContent(result),
        details: result.details,
        input: { changes: "..." },
        isError: false,
        toolCallId: "call-error",
        toolName: "file_edit",
    });
    assert.equal(hookResult?.isError, true);
    assert.deepEqual(hookResult?.details, {
        error: {
            code: "file.snapshotRequired",
            details: { path: "./document.txt" },
            message: "snapshot required",
            retryable: true,
        },
    });
});

test("Pi devshell leaves non-namespaced runtime errors on the native throw path", async () => {
    let registeredTool: PiToolLike | undefined;
    const extension = createDevshellPiExtension(
        {
            target: { instance: "worker-a", workspace: "/repo" },
            modelTools: [
                {
                    description: "Run bash",
                    inputSchema: { type: "object" },
                    name: "bash_run",
                },
            ],
            tools: [
                {
                    description: "Run bash",
                    inputSchema: { type: "object" },
                    name: "bash_run",
                },
            ],
            async callTool() {
                throw Object.assign(new Error("pipe closed"), { code: "EPIPE" });
            },
            close() {},
        },
        { closeSessionOnShutdown: false },
    );
    await extension({
        getCommands: () => [],
        on() {},
        registerCommand() {},
        registerTool(tool) {
            registeredTool = tool;
        },
        sendUserMessage() {},
    });
    assert.notEqual(registeredTool, undefined);

    await assert.rejects(
        () =>
            executePiTool(registeredTool!, "call-runtime-error", {
                command: "true",
            }),
        (error: unknown) =>
            error instanceof Error &&
            error.message === "pipe closed" &&
            (error as Error & { code?: string }).code === "EPIPE",
    );
});

test("Pi devshell workspace context respects tool capability restrictions", async () => {
    let calls = 0;
    const contextFiles = await loadDevshellPiWorkspaceContext(
        { instance: "worker-a", workspace: "/repo" },
        new Set(["file_read"]),
        async () => {
            calls += 1;
            return {};
        },
    );
    assert.deepEqual(contextFiles, []);
    assert.equal(calls, 0);
});

test("Pi devshell workspace context bounds root file_glob lookup to maxDepth 1", async () => {
    const globInputs: JsonValue[] = [];
    const contextFiles = await loadDevshellPiWorkspaceContext(
        { instance: "worker-a", workspace: "/repo" },
        new Set(["file_glob", "file_read"]),
        async (toolName, input): Promise<JsonValue> => {
            if (toolName === "file_glob") {
                globInputs.push(input);
                return { entries: [] };
            }
            return {};
        },
    );
    assert.deepEqual(contextFiles, []);
    assert.deepEqual(globInputs, [
        {
            gitignore: false,
            hidden: true,
            maxDepth: 1,
            patterns: ["./AGENTS*", "./CLAUDE*"],
            type: "file",
        },
    ]);
});

test("Pi devshell remote prompt expansion matches Pi positional and aggregate argument semantics", () => {
    const prompt = {
        content:
            "one=$1 all=$ARGUMENTS fallback=${3:-stable} tail=${@:2} pair=${@:2:2}",
        description: "release",
        filePath: "/repo/.pi/prompts/release.md",
        name: "release",
        sourceInfo: {
            baseDir: "/repo/.pi/prompts",
            origin: "top-level" as const,
            path: "/repo/.pi/prompts/release.md",
            scope: "project" as const,
            source: "local",
        },
    };
    assert.equal(
        expandDevshellPiPromptTemplate(prompt, "v1 'release candidate'"),
        "one=v1 all=v1 release candidate fallback=stable tail=release candidate pair=release candidate",
    );
});

test("Pi devshell bridge translates short task handles and manages default cursors end to end", async () => {
    const registered = new Map<string, PiToolLike>();
    const rawCalls: Array<{ input: JsonValue; name: string }> = [];
    const rawTools: DevshellPiToolDefinition[] = [
        {
            description: "Run bash",
            inputSchema: {
                properties: { command: { type: "string" } },
                required: ["command"],
                type: "object",
            },
            name: "bash_run",
        },
        {
            description: "Task input",
            inputSchema: {
                properties: {
                    cursor: { type: ["string", "null"] },
                    input: { type: ["string", "null"] },
                    task: { type: "string" },
                },
                required: ["task"],
                type: "object",
            },
            name: "task_input",
        },
        {
            description: "Task manage",
            inputSchema: {
                properties: {
                    command: { enum: ["list", "create", "close"], type: "string" },
                    task: { type: ["string", "null"] },
                },
                required: ["command"],
                type: "object",
            },
            name: "task_manage",
        },
    ];
    const modelTools = projectAgentModelTools(rawTools, { taskHandles: true });
    const extension = createDevshellPiExtension(
        {
            target: { instance: "worker-a", workspace: "/repo" },
            modelTools,
            tools: rawTools,
            async callTool(
                name,
                input,
                _operationId,
                _signal,
                onProgress,
            ): Promise<JsonValue> {
                rawCalls.push({ input, name });
                if (name === "bash_run") {
                    onProgress?.({
                        cursor: "tc3_progress_ignore",
                        stdout: "booting",
                        stderr: "",
                        task: { id: "process-uuid-1", status: "running" },
                        termination: "running",
                    });
                    return {
                        cursor: "tc3_after_boot",
                        stdout: "ready\n",
                        stderr: "",
                        task: { id: "process-uuid-1", status: "running" },
                        termination: "running",
                    };
                }
                if (name === "task_input") {
                    return {
                        cursor: "tc3_after_poll",
                        stdout: "done\n",
                        stderr: "",
                        task: { id: "process-uuid-1", status: "exited" },
                        termination: "exited",
                        exitCode: 0,
                    };
                }
                if (name === "task_manage") {
                    return {
                        killRequested: true,
                        state: "exited",
                        taskId: "process-uuid-1",
                    };
                }
                return {};
            },
            close() {},
        },
        { closeSessionOnShutdown: false },
    );

    await extension({
        getCommands: () => [],
        on() {},
        registerCommand() {},
        registerTool(tool) {
            registered.set(tool.name, tool);
        },
        sendUserMessage() {},
    });

    const updates: string[] = [];
    const bashResult = await executePiTool(
        registered.get("bash_run")!,
        "call-1",
        { command: "npm run dev" },
        (update) => {
            updates.push(firstText(update as PiToolResult));
        },
    );
    assert.match(updates[0] ?? "", /^task=1$/mu);
    assert.match(firstText(bashResult), /^task=1$/mu);
    assert.doesNotMatch(firstText(bashResult), /process-uuid-1|tc3_/u);

    const pollResult = await executePiTool(
        registered.get("task_input")!,
        "call-2",
        { task: 1 },
    );
    assert.deepEqual(rawCalls[1], {
        input: { cursor: "tc3_after_boot", task: "process-uuid-1" },
        name: "task_input",
    });
    assert.match(firstText(pollResult), /exitCode=0/u);

    const closeResult = await executePiTool(
        registered.get("task_manage")!,
        "call-3",
        { command: "close", task: 1 },
    );
    assert.deepEqual(rawCalls[2], {
        input: { command: "close", task: "process-uuid-1" },
        name: "task_manage",
    });
    assert.equal(JSON.parse(firstText(closeResult)).taskId, 1);
});

test("buildDevshellPiSystemPrompt preserves focused file guidance and adds code_eval guidance only when enabled", () => {
    const emptyResources = { contextFiles: [], prompts: [], skills: [] };
    const target = { instance: "local", workspace: "/repo" };
    const baseOptions = {
        appendSystemPrompt: "",
        contextFiles: [],
        cwd: "/repo",
        hiddenTools: [] as string[],
        promptGuidelines: [],
        sections: {},
        selectedTools: [] as string[],
        skills: [],
        toolGuidelines: {},
        toolSnippets: {},
    };

    const corePrompt = buildDevshellPiSystemPrompt(
        {
            ...baseOptions,
            selectedTools: [
                "file_read",
                "file_glob",
                "file_grep",
                "file_edit",
                "bash_run",
                "task_input",
                "task_inspect",
                "task_manage",
            ],
        },
        target,
        emptyResources,
        "/tmp/pi-agent",
    );
    for (const toolName of ["file_read", "file_grep", "file_edit"]) {
        assert.match(corePrompt, new RegExp(`^- ${toolName}:`, "mu"));
    }
    assert.doesNotMatch(corePrompt, /^- (bash_run|file_glob|task_input|task_inspect|task_manage|code_eval|agent_spawn):/mu);

    const codeModePrompt = buildDevshellPiSystemPrompt(
        {
            ...baseOptions,
            selectedTools: [
                "file_read",
                "file_grep",
                "file_edit",
                "bash_run",
                "code_eval",
                "agent_spawn",
            ],
        },
        target,
        emptyResources,
        "/tmp/pi-agent",
    );
    assert.match(codeModePrompt, /^- code_eval:/mu);
    assert.match(codeModePrompt, /devshell\.mcp\(name\)/u);
    assert.doesNotMatch(codeModePrompt, /^- (bash_run|agent_spawn):/mu);
});

test("selectDefaultLocalInstanceName prefers the local-provider instance even when remote instances are also ready", () => {
    const selected = selectDefaultLocalInstanceName(
        [
            { enabled: true, name: "aromatic-pc", snapshot: { ready: true } },
            { enabled: true, name: "aromatic-server", snapshot: { ready: true } },
            { enabled: true, name: "reverse-mac", snapshot: { ready: false } },
        ],
        [
            { enabled: true, name: "aromatic-pc", provider: "local" },
            { enabled: true, name: "aromatic-server", provider: "ssh" },
            { enabled: true, name: "reverse-mac", provider: "reverse" },
        ],
    );
    assert.equal(selected, "aromatic-pc");
});

test("loadDevshellPiWorkspaceResources discovers .agents/skills and ~/.devshell/skills with ACL/extension filtering", async () => {
    const files: Record<string, string> = {
        "./.agents/skills/review/SKILL.md":
            "1:---\n2:name: review\n3:description: Project review skill\n4:---\n5:# Review",
        "/home/dev/.devshell/skills/review/SKILL.md":
            "1:---\n2:name: review\n3:description: Managed duplicate review\n4:---\n5:# Duplicate",
        "/home/dev/.devshell/skills/devshell-remote/SKILL.md":
            "1:---\n2:name: devshell-remote\n3:description: Remote workflow\n4:metadata:\n5:  devshell-extension: instance\n6:  devshell-requires: remote\n7:---\n8:# Remote",
        "/home/dev/.devshell/skills/devshell-browser/SKILL.md":
            "1:---\n2:name: devshell-browser\n3:description: Browser workflow\n4:metadata:\n5:  devshell-extension: browser\n6:---\n7:# Browser",
    };
    const callTool = async (
        toolName: string,
        input: JsonValue,
    ): Promise<JsonValue> => {
        const record = input as Record<string, unknown>;
        if (toolName === "file_read") {
            const reqFiles = (record.files as Array<Record<string, unknown>>) ?? [];
            if (reqFiles[0]?.view === "metadata") {
                return {
                    files: reqFiles.map((entry) => ({
                        metadata: {
                            exists:
                                entry.path === "./.agents/skills" ||
                                entry.path === "/home/dev/.devshell/skills",
                            type: "directory",
                        },
                        path: String(entry.path ?? ""),
                    })),
                };
            }
            const path = String(reqFiles[0]?.path ?? "");
            return {
                files: [{ content: files[path] ?? "", path }],
            };
        }
        if (toolName === "file_glob") {
            const patterns = (record.patterns as string[]) ?? [];
            if (patterns.includes("./.agents/skills/*/SKILL.md")) {
                return {
                    entries: [
                        {
                            path: "./.agents/skills/review/SKILL.md",
                            type: "file",
                        },
                    ],
                };
            }
            if (patterns.includes("/home/dev/.devshell/skills/*/SKILL.md")) {
                return {
                    entries: [
                        {
                            path: "/home/dev/.devshell/skills/review/SKILL.md",
                            type: "file",
                        },
                        {
                            path: "/home/dev/.devshell/skills/devshell-remote/SKILL.md",
                            type: "file",
                        },
                        {
                            path: "/home/dev/.devshell/skills/devshell-browser/SKILL.md",
                            type: "file",
                        },
                    ],
                };
            }
            return { entries: [] };
        }
        throw new Error(`unexpected tool ${toolName}`);
    };

    const toolNames = new Set(["file_glob", "file_read"]);
    const target = {
        homeDirectory: "/home/dev",
        instance: "local",
        workspace: "/repo",
    };

    const restricted = await loadDevshellPiWorkspaceResources(
        target,
        toolNames,
        callTool,
        { allowedExtensions: ["instance", "skill"], remoteAccess: false },
    );
    assert.deepEqual(
        restricted.skills.map((skill) => ({
            description: skill.resource.description,
            filePath: skill.resource.filePath,
            name: skill.resource.name,
        })),
        [
            {
                description: "Project review skill",
                filePath: "/repo/.agents/skills/review/SKILL.md",
                name: "review",
            },
        ],
    );

    const allowed = await loadDevshellPiWorkspaceResources(
        target,
        toolNames,
        callTool,
        {
            allowedExtensions: ["instance", "browser", "skill"],
            remoteAccess: true,
        },
    );
    assert.deepEqual(
        allowed.skills.map((skill) => ({
            filePath: skill.resource.filePath,
            name: skill.resource.name,
        })),
        [
            {
                filePath: "/repo/.agents/skills/review/SKILL.md",
                name: "review",
            },
            {
                filePath: "/home/dev/.devshell/skills/devshell-browser/SKILL.md",
                name: "devshell-browser",
            },
            {
                filePath: "/home/dev/.devshell/skills/devshell-remote/SKILL.md",
                name: "devshell-remote",
            },
        ],
    );
});

test("loadDevshellPiWorkspaceResources falls back to Control skill catalog on remote instances without ~/.devshell/skills", async () => {
    const codeEvalSources: string[] = [];
    const callTool = async (
        toolName: string,
        input: JsonValue,
    ): Promise<JsonValue> => {
        const record = input as Record<string, unknown>;
        if (toolName === "file_read") {
            const reqFiles = (record.files as Array<Record<string, unknown>>) ?? [];
            return {
                files: reqFiles.map((entry) => ({
                    metadata: { exists: false, type: "missing" },
                    path: String(entry.path ?? ""),
                })),
            };
        }
        if (toolName === "file_glob") {
            return { entries: [] };
        }
        if (toolName === "code_eval") {
            codeEvalSources.push(String(record.source ?? ""));
            return {
                value: [
                    {
                        content:
                            "---\nname: devshell-remote\ndescription: Remote multi-host workflow\nmetadata:\n  devshell-extension: instance\n  devshell-requires: remote\n---\n# Remote Guide\n",
                        name: "devshell-remote",
                    },
                    {
                        content:
                            "---\nname: devshell-browser\ndescription: Browser automation\nmetadata:\n  devshell-extension: browser\n---\n# Browser Guide\n",
                        name: "devshell-browser",
                    },
                ],
            };
        }
        throw new Error(`unexpected tool ${toolName}`);
    };

    const toolNames = new Set(["file_glob", "file_read", "code_eval"]);
    const target = {
        homeDirectory: "/home/remote-user",
        instance: "prod-ssh",
        workspace: "/srv/app",
    };

    const resources = await loadDevshellPiWorkspaceResources(
        target,
        toolNames,
        callTool,
        {
            allowedExtensions: ["instance", "skill"],
            remoteAccess: true,
        },
    );
    assert.equal(codeEvalSources.length, 1);
    assert.deepEqual(
        resources.skills.map((skill) => ({
            filePath: skill.resource.filePath,
            loadVia: skill.loadVia,
            name: skill.resource.name,
        })),
        [
            {
                filePath: "devshell-skill://devshell-remote/SKILL.md",
                loadVia: "control-catalog",
                name: "devshell-remote",
            },
        ],
    );

    const prompt = buildDevshellPiSystemPrompt(
        {} as Parameters<typeof buildDevshellPiSystemPrompt>[0],
        target,
        resources,
    );
    assert.match(prompt, /devshell-skill:\/\/devshell-remote\/SKILL\.md/u);
    assert.match(prompt, /devshell skill load <name>/u);

    const expanded = transformDevshellPiSkillInput(resources.skills, {
        source: "interactive",
        text: "/skill:devshell-remote check prod-a",
        type: "input",
    });
    assert.equal(expanded?.action, "transform");
    assert.match(expanded?.text ?? "", /devshell skill read devshell-remote <path>/u);
    assert.match(expanded?.text ?? "", /# Remote Guide/u);

    // When remoteAccess is false, Control catalog devshell-remote is filtered out too
    const noRemote = await loadDevshellPiWorkspaceResources(
        target,
        toolNames,
        callTool,
        {
            allowedExtensions: ["instance", "skill"],
            remoteAccess: false,
        },
    );
    assert.deepEqual(noRemote.skills, []);
});

test("buildFileEditLarkGrammar parameterizes optional instance header cleanly", () => {
    const localGrammar = buildFileEditLarkGrammar(false);
    const remoteGrammar = buildFileEditLarkGrammar(true);

    assert.match(localGrammar, /^start: begin_patch operation\+ end_patch$/mu);
    assert.doesNotMatch(localGrammar, /instance_header|INSTANCE/u);

    assert.match(
        remoteGrammar,
        /^start: instance_header\? begin_patch operation\+ end_patch$/mu,
    );
    assert.match(
        remoteGrammar,
        /^instance_header: "instance: " INSTANCE LF$/mu,
    );
    assert.match(
        remoteGrammar,
        /^INSTANCE: \/\[A-Za-z0-9\]\[A-Za-z0-9\._-\]\*\/$/mu,
    );
    // Shared body rules remain identical between local and remote grammars.
    assert.ok(remoteGrammar.includes('begin_patch: "*** Begin Patch" LF'));
    assert.ok(localGrammar.includes('begin_patch: "*** Begin Patch" LF'));
});

test("loadDevshellPiWorkspaceContext prefers file_read view=raw and falls back to view=content", async () => {
    const requestedViews: string[] = [];
    const rawContext = await loadDevshellPiWorkspaceContext(
        { instance: "worker-a", workspace: "/repo" },
        new Set(["file_glob", "file_read"]),
        async (toolName, input): Promise<JsonValue> => {
            if (toolName === "file_glob") {
                return { entries: [{ path: "./AGENTS.md", type: "file" }] };
            }
            const req = ((input as Record<string, unknown>).files as Array<Record<string, unknown>>)[0]!;
            requestedViews.push(String(req.view));
            return {
                files: [
                    {
                        content: "\uFEFF# Project Rules\nKeep it concise.",
                        path: "./AGENTS.md",
                        view: "raw",
                    },
                ],
            };
        },
    );
    assert.deepEqual(requestedViews, ["raw"]);
    assert.deepEqual(rawContext, [
        {
            content: "# Project Rules\nKeep it concise.",
            path: "worker-a:/repo/AGENTS.md",
        },
    ]);

    const fallbackViews: string[] = [];
    const fallbackContext = await loadDevshellPiWorkspaceContext(
        { instance: "worker-a", workspace: "/repo" },
        new Set(["file_glob", "file_read"]),
        async (toolName, input): Promise<JsonValue> => {
            if (toolName === "file_glob") {
                return { entries: [{ path: "./AGENTS.md", type: "file" }] };
            }
            const req = ((input as Record<string, unknown>).files as Array<Record<string, unknown>>)[0]!;
            fallbackViews.push(String(req.view));
            if (req.view === "raw") {
                throw new Error("raw view unsupported by mock");
            }
            return {
                files: [
                    {
                        content: "1:# Legacy\n2:Numbered",
                        path: "./AGENTS.md",
                        view: "content",
                    },
                ],
            };
        },
    );
    assert.deepEqual(fallbackViews, ["raw", "content"]);
    assert.deepEqual(fallbackContext, [
        {
            content: "# Legacy\nNumbered",
            path: "worker-a:/repo/AGENTS.md",
        },
    ]);
});

test("DevshellPiToolSession typed listControlSkills/loadControlSkill hooks discover Control skills without code_eval", async () => {
    const toolCalls: string[] = [];
    const extension = createDevshellPiExtension(
        {
            capabilities: {
                codeMode: false,
                remoteManagement: true,
                taskHandles: true,
            },
            skillPolicy: {
                allowedExtensions: ["instance", "skill"],
                remoteAccess: true,
            },
            target: { instance: "local", workspace: "/repo" },
            modelTools: [],
            tools: [
                {
                    description: "Glob files",
                    inputSchema: { type: "object" },
                    name: "file_glob",
                },
                {
                    description: "Read files",
                    inputSchema: { type: "object" },
                    name: "file_read",
                },
            ],
            async listControlSkills() {
                return [
                    { name: "devshell-remote", source: "managed" },
                    { name: "project-dup", source: "project" },
                ];
            },
            async loadControlSkill(name) {
                if (name !== "devshell-remote") return undefined;
                return {
                    content:
                        "---\nname: devshell-remote\ndescription: Native Control remote skill\nmetadata:\n  devshell-extension: instance\n  devshell-requires: remote\n---\n# Native Remote\n",
                    name,
                };
            },
            async callTool(toolName, input): Promise<JsonValue> {
                toolCalls.push(toolName);
                if (toolName === "file_read") {
                    const reqFiles =
                        ((input as Record<string, unknown>).files as Array<
                            Record<string, unknown>
                        >) ?? [];
                    return {
                        files: reqFiles.map((entry) => ({
                            metadata: { exists: false, type: "missing" },
                            path: String(entry.path ?? ""),
                        })),
                    };
                }
                return { entries: [] };
            },
            close() {},
        },
        { closeSessionOnShutdown: false },
    );

    const registeredCommands: string[] = [];
    let sessionStartHandler: ((event: { type: "session_start" }) => void) | undefined;
    await extension({
        getCommands: () => [],
        on(event: string, handler: unknown) {
            if (event === "session_start") {
                sessionStartHandler = handler as typeof sessionStartHandler;
            }
        },
        registerCommand(name) {
            registeredCommands.push(name);
        },
        registerTool() {},
        sendUserMessage() {},
    });
    sessionStartHandler?.({ type: "session_start" });
    assert.ok(registeredCommands.includes("skill:devshell-remote"));
    assert.ok(!toolCalls.includes("code_eval"));
});
