import type { ToolDefinition } from "@portable-devshell/shared";

import {
    CODE_EVAL_DEFAULT_TIMEOUT_MS,
    CODE_EVAL_MAX_TIMEOUT_MS,
    CODE_EVAL_MIN_TIMEOUT_MS,
} from "../Timeout.js";

export const codeEvalToolName = "code_eval" as const;

export interface CodeEvalDefinitionOptions {
    readonly openaiLarkGrammar?: string;
}

export function codeEvalDefinition(
    options: CodeEvalDefinitionOptions = {},
): ToolDefinition {
    return {
        _meta: {
            devshell: {
                ...(options.openaiLarkGrammar === undefined
                    ? {}
                    : {
                          code: {
                              openaiLarkGrammar: options.openaiLarkGrammar,
                          },
                      }),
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
            "Execute JS in DevShell Code Mode (QuickJS sandbox, top-level await, last expression returns) with global `devshell` bound to the current instance/workspace.",
            "Prefer for chaining >=2 steps, filtering large outputs, concurrent `Promise.all`, multi-instance orchestration (`devshell.instance`), or external MCP (`devshell.mcp(profile).<tool>(args)`).",
            'Shapes: `devshell.file.glob`->{entries,nextCursor?}; `devshell.file.read({files:[{path,view:"raw"}]})`->{files:[{path,content}]} (default view prefixes `N:`); `devshell.bash.run`->{stdout,stderr,exitCode}; `devshell.mcp(p).<tool>(args)`->{content,structuredContent?,isError?}.',
            'Pass `describe` ("" overview, "file", "mcp", "file.read") instead of `source` for `.d.ts` docs.',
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
                    description: `Optional timeout in milliseconds (default ${CODE_EVAL_DEFAULT_TIMEOUT_MS}, max ${CODE_EVAL_MAX_TIMEOUT_MS}).`,
                    maximum: CODE_EVAL_MAX_TIMEOUT_MS,
                    minimum: CODE_EVAL_MIN_TIMEOUT_MS,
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
