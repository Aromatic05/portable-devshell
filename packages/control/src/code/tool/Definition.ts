import type { ToolDefinition } from "@portable-devshell/shared";

export const codeEvalToolName = "code_eval" as const;

export function codeEvalDefinition(): ToolDefinition {
    return {
        _meta: {
            devshell: {
                mcp: {
                    activity: "execution",
                    annotations: {
                        destructiveHint: false,
                        idempotentHint: false,
                        openWorldHint: true,
                        readOnlyHint: false,
                    },
                    inputHints: {
                        describe:
                            'Optional namespace (or "" for overview) to return compact TypeScript .d.ts signatures without running code.',
                        filter:
                            "Optional substring filter applied when describe is provided.",
                        source:
                            "JavaScript code executed in an isolated QuickJS-NG sandbox with global `devshell` (top-level `await` supported; last expression returns automatically).",
                        timeoutMs:
                            "Optional execution timeout in milliseconds (default 120000).",
                    },
                    invoked: "Executed Code Mode script",
                    invoking: "Executing Code Mode script",
                    title: "Code Mode (QuickJS)",
                },
            },
        },
        description: [
            "Execute JavaScript in DevShell Code Mode (isolated QuickJS-NG sandbox) with global `devshell` bound to the current instance and workspace.",
            "Prefer `code_eval` over multiple single tool calls when chaining >=2 steps, filtering/aggregating large output, running `Promise.all` concurrently (automatically queued within concurrency bounds), orchestrating across instances via `devshell.instance({ handle, workspace })`, or calling external MCP servers via `const remote = devshell.mcp(profile); await remote.<toolName>(args)` (use `await remote.help()` to inspect remote tools).",
            'Key return shapes: `devshell.file.glob({ patterns })` -> `{ entries: [{ path, type }], nextCursor? }`; `devshell.file.read({ files: [{ path, view: "raw" }] })` -> `{ files: [{ path, content }] }` (use `view: "raw"` for exact unnumbered text suitable for `JSON.parse`; default `view: "auto"` prefixes `N:` line numbers); `devshell.bash.run({ command })` -> `{ stdout, stderr, exitCode }`; `devshell.mcp(profile).<tool>(args)` -> `{ content, structuredContent?, isError? }`.',
            'Pass `describe` (e.g. `""` for overview, `"file"` or `"mcp"` for a namespace, or `"file.read"` for one method\'s full docs) instead of `source` (mutually exclusive) to inspect compact `.d.ts` signatures on demand.',
        ].join(" "),
        group: "code",
        inputSchema: {
            additionalProperties: false,
            properties: {
                describe: {
                    description:
                        'Return compact TypeScript `.d.ts` declarations for `""` (overview) or a namespace such as `"file"` or `"mcp"`. Exclusive with `source`.',
                    type: ["string", "null"],
                },
                filter: {
                    description: "Optional substring filter used with `describe`.",
                    type: ["string", "null"],
                },
                source: {
                    description:
                        "JavaScript snippet to execute. Top-level `await` is supported and the last expression returns automatically.",
                    minLength: 1,
                    type: ["string", "null"],
                },
                timeoutMs: {
                    description: "Optional timeout in milliseconds (default 120000, max 600000).",
                    maximum: 600_000,
                    minimum: 1,
                    type: ["integer", "null"],
                },
            },
            type: "object",
        },
        name: codeEvalToolName,
        outputSchema: {
            additionalProperties: false,
            properties: {
                dts: { type: "string" },
                hasValue: { type: "boolean" },
                logs: {
                    items: {
                        additionalProperties: false,
                        properties: {
                            level: {
                                enum: ["log", "info", "warn", "error"],
                                type: "string",
                            },
                            text: { type: "string" },
                            timestampMs: { type: "number" },
                        },
                        required: ["level", "text", "timestampMs"],
                        type: "object",
                    },
                    type: "array",
                },
                meta: {
                    additionalProperties: false,
                    properties: {
                        callId: { type: "string" },
                        durationMs: { type: "number" },
                        toolCalls: { type: "integer" },
                        truncatedLogs: { type: "boolean" },
                        truncatedValue: { type: "boolean" },
                    },
                    required: [
                        "callId",
                        "durationMs",
                        "toolCalls",
                        "truncatedLogs",
                        "truncatedValue",
                    ],
                    type: "object",
                },
                mode: { enum: ["describe", "eval"], type: "string" },
                namespaces: { items: { type: "string" }, type: "array" },
                value: {},
            },
            required: ["mode"],
            type: "object",
        },
        requiredCapabilities: [],
    };
}
