import {
    defineExtensionPoint,
    type ExtensionJsonValue,
    type ExtensionPointDeclaration,
} from "../ExtensionCore.js";
import type {
    CliCommandResult,
    CliModelCommandBinding,
    CliNativeCommandBinding,
} from "./cli.js";

export type CodeObjectScopeLevel = "control" | "instance";
export type CodeObjectAudience = "model" | "native";

export type CodeMethodDeclaration =
    | {
          audiences: CodeObjectAudience[];
          example: string;
          inputSchema: ExtensionJsonValue;
          name: string;
          outputSchema: ExtensionJsonValue;
          summary: string;
      }
    | {
          audiences: CodeObjectAudience[];
          example: string;
          inputSchema: ExtensionJsonValue;
          name: string;
          summary: string;
      }
    | {
          audiences: CodeObjectAudience[];
          inputSchema: ExtensionJsonValue;
          name: string;
          outputSchema: ExtensionJsonValue;
          summary: string;
      }
    | {
          audiences: CodeObjectAudience[];
          inputSchema: ExtensionJsonValue;
          name: string;
          summary: string;
      };

export interface CodeObjectDeclaration extends ExtensionPointDeclaration {
    readonly callable?: boolean;
    readonly callableExample?: string;
    readonly callableInterface?: string;
    readonly callableSignature?: string;
    readonly handleMethods?: CodeMethodDeclaration[];
    readonly id: string;
    readonly methods: CodeMethodDeclaration[];
    readonly requiresWorkspace?: boolean;
    readonly scopeLevel: CodeObjectScopeLevel;
    readonly summary: string;
}

export interface CodeInstanceTargetResolution {
    readonly instance: string;
    readonly workspace?: string;
}

export interface CodeObjectInvocationContext {
    readonly allowedExtensions?: readonly string[];
    readonly audience: CodeObjectAudience;
    readonly autoRemote?: boolean;
    readonly ctxId?: string;
    /** Immutable entry instance of the originating Context (never overwritten by remote handle targets). */
    readonly entryInstance?: string;
    readonly instance?: string;
    readonly localOwner: boolean;
    readonly parentCallId: string;
    readonly remoteAccess?: boolean;
    readonly requestId: string;
    readonly resolveInstanceTarget?: (
        target: string,
        options?: { autoAttach?: boolean },
    ) => Promise<CodeInstanceTargetResolution | undefined>;
    /** Host-owned Context secret store bridge, exposed only to the builtin Secret Extension. */
    readonly secretStore?: (
        request: ExtensionJsonValue,
    ) => Promise<ExtensionJsonValue>;
    readonly signal: AbortSignal;
    readonly workingDirectory?: string;
    readonly workspace?: string;
}

export interface CodeObjectBinding {
    closeHandle?(handleId: string): Promise<void> | void;
    invoke(
        method: string,
        input: ExtensionJsonValue,
        context: CodeObjectInvocationContext,
    ): Promise<ExtensionJsonValue | undefined> | ExtensionJsonValue | undefined;
    invokeHandle?(
        handleId: string,
        method: string,
        input: ExtensionJsonValue,
        context: CodeObjectInvocationContext,
    ): Promise<ExtensionJsonValue | undefined> | ExtensionJsonValue | undefined;
    openHandle?(
        target: ExtensionJsonValue,
        context: CodeObjectInvocationContext,
    ): Promise<string> | string;
}

/** Structured programmatic object contributed by one Extension generation. */
export const objects = defineExtensionPoint<
    CodeObjectDeclaration,
    CodeObjectBinding
>("code.objects");

/**
 * Projects a structured `code.objects` declaration and binding into a native
 * or model CLI command binding (`devshell <id> <method> [--key value | <json>]`).
 */
export function projectCodeObjectToCli(
    declaration: CodeObjectDeclaration,
    binding: CodeObjectBinding,
    audience: "native",
): CliNativeCommandBinding;
export function projectCodeObjectToCli(
    declaration: CodeObjectDeclaration,
    binding: CodeObjectBinding,
    audience: "model",
): CliModelCommandBinding;
export function projectCodeObjectToCli(
    declaration: CodeObjectDeclaration,
    binding: CodeObjectBinding,
    audience: CodeObjectAudience,
): CliNativeCommandBinding | CliModelCommandBinding {
    const methods = declaration.methods.filter((method) =>
        method.audiences.includes(audience),
    );
    const usage = renderObjectCliUsage(declaration, methods);

    return async (
        argv: readonly string[],
        invocation: {
            ctxId?: string;
            instance?: string;
            localOwner?: boolean;
            requestId: string;
            signal: AbortSignal;
            workingDirectory?: string;
            workspace?: string;
        },
    ): Promise<CliCommandResult> => {
        invocation.signal.throwIfAborted();
        if (
            argv.length === 0 ||
            argv[0] === "help" ||
            argv[0] === "--help" ||
            argv[0] === "-h"
        ) {
            return { kind: "text", text: usage };
        }
        const methodName = argv[0]!;
        const method = methods.find((entry) => entry.name === methodName);
        if (method === undefined) {
            throw new TypeError(
                `Unknown ${declaration.id} subcommand: ${methodName}\n\n${usage}`,
            );
        }
        const input = parseProjectedCliArgs(
            argv.slice(1),
            method.inputSchema,
            `${declaration.id} ${method.name}`,
        );
        const result = await binding.invoke(
            method.name,
            input,
            Object.freeze({
                audience,
                ...(invocation.ctxId === undefined ? {} : { ctxId: invocation.ctxId }),
                ...(invocation.instance === undefined
                    ? {}
                    : { instance: invocation.instance }),
                localOwner: invocation.localOwner === true,
                parentCallId: invocation.requestId,
                requestId: invocation.requestId,
                signal: invocation.signal,
                ...(invocation.workingDirectory === undefined
                    ? {}
                    : { workingDirectory: invocation.workingDirectory }),
                ...(invocation.workspace === undefined
                    ? {}
                    : { workspace: invocation.workspace }),
            }),
        );
        return {
            kind: "json",
            value: (result === undefined ? null : result) as ExtensionJsonValue,
        };
    };
}

function renderObjectCliUsage(
    declaration: CodeObjectDeclaration,
    methods: readonly CodeMethodDeclaration[],
): string {
    const lines = [`Usage: devshell ${declaration.id} <method> [--key value | <json>]`, ""];
    for (const method of methods) {
        lines.push(`  ${method.name.padEnd(20)} ${method.summary}`);
    }
    return lines.join("\n");
}

function parseProjectedCliArgs(
    argv: readonly string[],
    schema: ExtensionJsonValue,
    label: string,
): Record<string, ExtensionJsonValue> {
    if (argv.length === 0) return {};
    if (argv.length === 1 && argv[0]!.startsWith("{")) {
        let parsed: unknown;
        try {
            parsed = JSON.parse(argv[0]!) as unknown;
        } catch {
            throw new TypeError(`${label} JSON argument is invalid.`);
        }
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
            throw new TypeError(`${label} JSON argument must be an object.`);
        }
        return parsed as Record<string, ExtensionJsonValue>;
    }
    const properties =
        typeof schema === "object" &&
        schema !== null &&
        !Array.isArray(schema) &&
        typeof schema.properties === "object" &&
        schema.properties !== null &&
        !Array.isArray(schema.properties)
            ? (schema.properties as Record<string, ExtensionJsonValue>)
            : {};
    const out: Record<string, ExtensionJsonValue> = {};
    for (let index = 0; index < argv.length; index += 1) {
        const token = argv[index]!;
        if (!token.startsWith("--") || token.length <= 2) {
            throw new TypeError(
                `${label} unexpected argument "${token}"; pass --<field> <value> or a JSON object.`,
            );
        }
        const eq = token.indexOf("=");
        const key = eq === -1 ? token.slice(2) : token.slice(2, eq);
        const propSchema = properties[key];
        const expectedType =
            typeof propSchema === "object" &&
            propSchema !== null &&
            !Array.isArray(propSchema)
                ? propSchema.type
                : undefined;
        let rawValue: string;
        if (eq !== -1) {
            rawValue = token.slice(eq + 1);
        } else if (
            expectedType === "boolean" &&
            (index + 1 >= argv.length || argv[index + 1]!.startsWith("--"))
        ) {
            out[key] = true;
            continue;
        } else if (index + 1 < argv.length) {
            index += 1;
            rawValue = argv[index]!;
        } else {
            throw new TypeError(`${label} flag --${key} requires a value.`);
        }
        out[key] = coerceCliValue(rawValue, expectedType);
    }
    return out;
}

function coerceCliValue(
    raw: string,
    expectedType: ExtensionJsonValue | undefined,
): ExtensionJsonValue {
    if (expectedType === "boolean") {
        if (raw === "true") return true;
        if (raw === "false") return false;
    }
    if (expectedType === "number" || expectedType === "integer") {
        const parsed = Number(raw);
        if (Number.isFinite(parsed)) return parsed;
    }
    if (expectedType === "array" || expectedType === "object") {
        try {
            return JSON.parse(raw) as ExtensionJsonValue;
        } catch {
            // fall through to string so schema validator reports exact error
        }
    }
    return raw;
}
