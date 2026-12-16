import { isAbsolute } from "node:path";

import type { CliCommandIo, CliCommandResult, CliNativeCommandInvocationContext } from "@portable-devshell/extension/cli";
import {
    controlErrorCodes, createRemoteError, isLocalHostControlSubject, isOwnerControlSubject,
    requirePort, routeModule, toRemoteErrorBody,
    type CliCommandDescriptor, type CliCommandWireResult, type ControlPortContext,
    type ControlPortDefinition, type ControlStreamMessage, type JsonValue,
} from "@portable-devshell/shared";

import type { ContextApi } from "../../../../context/Api.js";
import type { InstanceRegistry } from "../../../../instance/Api.js";
import type { ObjectCoreRuntime } from "../../../../object/Api.js";
import { ownerPrincipalFromControlSubject } from "../../../../object/Public.js";
import {
    assertOnlyKeys, fallbackAuditPrincipal, readOptionalString, readRecord,
    recordAllowAudit, recordErrorAudit, requireCli, resolveDowngradedOwnerSpace,
} from "../../../../server/auth/Route.js";
import { resolveInstanceDefaults } from "../../../InstanceDefaults.js";
import { extractExplicitInstanceArg, firstCommandMethod, type DowngradedModelCommandRequest } from "./command/Broker.js";
import { CliCommandStreamIo } from "./command/Io.js";
import type { CliCommandExecutionOptions } from "./command/Service.js";

export interface DowngradedCliCommandExecutor {
    executeDowngraded(request: DowngradedModelCommandRequest): Promise<CliCommandResult>;
}

export interface CliCommandPort {
    command(
        commandId: string,
        argv: readonly string[],
        context: CliNativeCommandInvocationContext,
        io?: CliCommandIo,
        options?: CliCommandExecutionOptions,
    ): Promise<CliCommandResult>;
    list(): readonly CliCommandDescriptor[];
}

export interface CliRouteModuleOptions {
    readonly configuredDefault?: () => string | undefined;
    readonly contexts?: Pick<ContextApi, "registry">;
    readonly instances?: Pick<InstanceRegistry, "list">;
    readonly modelCommands?: DowngradedCliCommandExecutor;
    readonly objectCore?: ObjectCoreRuntime;
    readonly resolveContextEntryInstance?: (ctxId: string) => string | undefined;
    readonly syncObjectCore?: () => void;
}

const CLI_ONLY_MSG = "CLI command access is available only to CLI clients.";

export function createCliRouteModule(port: CliCommandPort, options: CliRouteModuleOptions = {}): ControlPortDefinition {
    return routeModule(
        "extension",
        {
            cliCommands: (_request, context) => {
                requireCli(context, controlErrorCodes.cliAccessDenied, CLI_ONLY_MSG, { method: "list", objectCore: options.objectCore, path: "/control/cli" });
                return [...port.list()] as unknown as JsonValue;
            },
            cliCommand: async (request, context) => {
                requireCli(context, controlErrorCodes.cliAccessDenied, CLI_ONLY_MSG, { method: "command", objectCore: options.objectCore, path: "/control/cli" });
                const input = readAuthorizedCommand(request.payload, context);
                return assertCommandResult(await runCliCommand(port, options, input, context), input.commandId) as unknown as JsonValue;
            },
        },
        {
            cliCommandStream: async (stream, request, context) => {
                requireCli(context, controlErrorCodes.cliAccessDenied, CLI_ONLY_MSG, { method: "command", objectCore: options.objectCore, path: "/control/cli" });
                const input = readAuthorizedCommand(request.payload, context);
                const io = new CliCommandStreamIo();
                const offData = stream.onData((message) => io.accept(message as ControlStreamMessage));
                const offClose = stream.onClose(() => io.closeInput());
                const offCancel = stream.onCancel(() => io.closeInput());
                io.bind(stream);
                try {
                    const result = assertCommandResult(await runCliCommand(port, options, input, context, io), input.commandId);
                    await stream.close(result as unknown as JsonValue);
                } catch (error) {
                    const body = toRemoteErrorBody(error) ?? createRemoteError({
                        code: controlErrorCodes.cliCommandFailed, details: { commandId: input.commandId },
                        message: `CLI command ${input.commandId} failed.`, retryable: false,
                    }).toBody();
                    await stream.cancel(body);
                } finally {
                    offData(); offClose(); offCancel(); io.closeInput();
                }
            },
        },
    );
}

function readAuthorizedCommand(payload: JsonValue | undefined, context: ControlPortContext) {
    const input = readCommand(payload);
    if (input.workingDirectory !== undefined && !(context.peer === "cli" && isLocalHostControlSubject(context.subject))) {
        throw createRemoteError({
            code: controlErrorCodes.cliAccessDenied,
            message: "CLI command workingDirectory is restricted to the local owner CLI.",
            retryable: false,
        });
    }
    return input;
}

function readCommand(payload: JsonValue | undefined): {
    argv: string[]; asSpace?: string; commandId: string; defaultInstance?: string; workingDirectory?: string;
} {
    const invalidCode = controlErrorCodes.cliCommandInvalid;
    const value = readRecord(payload, "cli.command", invalidCode);
    assertOnlyKeys(value, ["argv", "asSpace", "commandId", "defaultInstance", "workingDirectory"], "cli.command", invalidCode);
    if (!Array.isArray(value.argv) || value.argv.some((c) => typeof c !== "string")) {
        throw invalid("cli.command argv must be an array of strings.");
    }
    const asSpace = readOptionalString(value.asSpace, "cli.command asSpace", invalidCode, true);
    const defaultInstance = readOptionalString(value.defaultInstance, "cli.command defaultInstance", invalidCode, true);
    const workingDirectory = readOptionalString(value.workingDirectory, "cli.command workingDirectory", invalidCode);
    if (workingDirectory !== undefined && !isAbsolute(workingDirectory)) {
        throw invalid("cli.command workingDirectory must be an absolute path.");
    }
    if (typeof value.commandId !== "string" || !/^[a-z][a-z0-9-]*$/u.test(value.commandId)) {
        throw invalid("commandId must match [a-z][a-z0-9-]*.");
    }
    return {
        argv: [...value.argv] as string[],
        ...(asSpace === undefined ? {} : { asSpace }),
        commandId: value.commandId,
        ...(defaultInstance === undefined ? {} : { defaultInstance }),
        ...(workingDirectory === undefined ? {} : { workingDirectory }),
    };
}

async function runCliCommand(
    port: CliCommandPort, options: CliRouteModuleOptions, input: ReturnType<typeof readCommand>, context: ControlPortContext, io?: CliCommandIo,
): Promise<CliCommandResult> {
    const { explicitInstance, rest } = extractExplicitInstanceArg(input.argv, { strict: false });
    const auditMethod = firstCommandMethod(rest);
    if (input.asSpace !== undefined) {
        const { principal, resolved } = resolveDowngradedOwnerSpace(
            input.asSpace, context, options, `/control/${input.commandId}`, auditMethod, controlErrorCodes.cliAccessDenied,
        );
        const broker = requirePort(options.modelCommands, "Model CLI command broker is not available for --as downgrade.");
        return await broker.executeDowngraded({
            argv: input.argv, commandId: input.commandId, ctxId: resolved.ctxId, entryInstance: resolved.entryInstanceName,
            ...(io === undefined ? {} : { io }), principal, requestId: context.requestId, signal: context.signal, stateless: resolved.stateless,
        });
    }

    const configuredDefault = options.configuredDefault?.();
    const resolved = resolveInstanceDefaults(input.defaultInstance, options.instances, configuredDefault === undefined ? {} : { configuredDefault });
    const invCtx: CliNativeCommandInvocationContext = Object.freeze({
        ...(resolved.availableInstances === undefined ? {} : { availableInstances: Object.freeze([...resolved.availableInstances]) }),
        ...(resolved.defaultInstance === undefined ? {} : { defaultInstance: resolved.defaultInstance }),
        ...(resolved.invalidConfiguredDefault === undefined ? {} : { invalidDefaultInstance: resolved.invalidConfiguredDefault }),
        localOwner: isOwnerControlSubject(context.subject),
        requestId: context.requestId,
        signal: context.signal,
        ...(input.workingDirectory === undefined ? {} : { workingDirectory: input.workingDirectory }),
    });
    const auditPrincipal = ownerPrincipalFromControlSubject(context.subject) ?? fallbackAuditPrincipal(context);
    const targetInstance = explicitInstance ?? invCtx.defaultInstance;
    const auditPath = targetInstance === undefined ? `/control/${input.commandId}` : `/instances/${targetInstance}/${input.commandId}`;
    let resolvedMethod: string | undefined;
    try {
        const result = await port.command(input.commandId, input.argv, invCtx, io, {
            authorizeMethod: (canonicalMethod) => { resolvedMethod = canonicalMethod; },
        });
        recordAllowAudit(options.objectCore, auditPrincipal, auditPath, resolvedMethod ?? auditMethod);
        return result;
    } catch (error) {
        recordErrorAudit(options.objectCore, auditPrincipal, auditPath, resolvedMethod ?? auditMethod, error);
        throw error;
    }
}

function assertCommandResult(value: CliCommandResult, commandId: string): CliCommandWireResult {
    const failed = (message: string): never => {
        throw createRemoteError({ code: controlErrorCodes.cliCommandFailed, details: { commandId }, message, retryable: false });
    };
    if (value.kind === "text" && typeof value.text === "string") return { kind: "text", text: value.text };
    if (value.kind === "json") {
        if (value.text !== undefined && typeof value.text !== "string") failed(`CLI command ${commandId} returned an invalid text rendering.`);
        return {
            kind: "json",
            ...(value.text === undefined ? {} : { text: value.text }),
            value: assertJsonValue(value.value, `CLI command ${commandId} result`),
        };
    }
    return failed(`CLI command ${commandId} returned an invalid result.`);
}

function assertJsonValue(value: unknown, label: string): JsonValue {
    if (value === null || typeof value === "string" || typeof value === "boolean") return value;
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (Array.isArray(value)) return value.map((candidate) => assertJsonValue(candidate, label));
    if (typeof value === "object" && value !== null) {
        const result: Record<string, JsonValue> = {};
        for (const [key, candidate] of Object.entries(value)) {
            if (candidate === undefined) {
                throw createRemoteError({ code: controlErrorCodes.cliCommandFailed, message: `${label} is not JSON serializable.`, retryable: false });
            }
            result[key] = assertJsonValue(candidate, label);
        }
        return result;
    }
    throw createRemoteError({ code: controlErrorCodes.cliCommandFailed, message: `${label} is not JSON serializable.`, retryable: false });
}

const invalid = (message: string) => createRemoteError({ code: controlErrorCodes.cliCommandInvalid, message, retryable: false });
