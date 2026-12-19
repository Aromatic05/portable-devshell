import { isAbsolute } from "node:path";

import type {
    CliCommandInputOptions,
    CliCommandIo,
    CliCommandResult,
    CliNativeCommandInvocationContext,
} from "@portable-devshell/extension/cli";
import {
    Errors,
    Input,
    controlErrorCodes,
    createRemoteError,
    isLocalHostControlSubject,
    isOwnerControlSubject,
    requirePort,
    routeModule,
    toRemoteErrorBody,
    type CliCommandDescriptor,
    type CliCommandWireResult,
    type ControlPortContext,
    type ControlPortDefinition,
    type ControlStreamMessage,
    type JsonValue,
    type MessageStream,
} from "@portable-devshell/shared";

import type { ContextApi } from "../../../../context/Api.js";
import type { InstanceRegistry } from "../../../../instance/Api.js";
import type { ObjectCoreRuntime } from "../../../../object/Api.js";
import { ownerPrincipalFromControlSubject } from "../../../../object/Public.js";
import {
    fallbackAuditPrincipal,
    recordAllowAudit,
    recordErrorAudit,
    requireCli,
    resolveDowngradedOwnerSpace,
} from "../../../../server/auth/Route.js";
import { resolveInstanceDefaults } from "../../../InstanceDefaults.js";
import {
    extractExplicitInstanceArg,
    firstCommandMethod,
    type DowngradedModelCommandRequest,
} from "./command/Broker.js";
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
}

const CLI_ONLY_MSG = "CLI command access is available only to CLI clients.";

export function createCliRouteModule(
    port: CliCommandPort,
    options: CliRouteModuleOptions = {},
): ControlPortDefinition {
    return routeModule(
        "extension",
        {
            cliCommands: (_request, context) => {
                requireCli(context, controlErrorCodes.cliAccessDenied, CLI_ONLY_MSG, {
                    method: "list",
                    objectCore: options.objectCore,
                    path: "/control/cli",
                });
                return [...port.list()] as unknown as JsonValue;
            },
            cliCommand: async (request, context) => {
                requireCli(context, controlErrorCodes.cliAccessDenied, CLI_ONLY_MSG, {
                    method: "command",
                    objectCore: options.objectCore,
                    path: "/control/cli",
                });
                const input = readAuthorizedCommand(request.payload, context);
                return assertCommandResult(
                    await runCliCommand(port, options, input, context),
                    input.commandId,
                ) as unknown as JsonValue;
            },
        },
        {
            cliCommandStream: async (stream, request, context) => {
                requireCli(context, controlErrorCodes.cliAccessDenied, CLI_ONLY_MSG, {
                    method: "command",
                    objectCore: options.objectCore,
                    path: "/control/cli",
                });
                const input = readAuthorizedCommand(request.payload, context);
                const io = new CliCommandStreamIo();
                const offData = stream.onData((message) =>
                    io.accept(message as ControlStreamMessage),
                );
                const offClose = stream.onClose(() => io.closeInput());
                const offCancel = stream.onCancel(() => io.closeInput());
                io.bind(stream);
                try {
                    const result = assertCommandResult(
                        await runCliCommand(port, options, input, context, io),
                        input.commandId,
                    );
                    await stream.close(result as unknown as JsonValue);
                } catch (error) {
                    const body =
                        toRemoteErrorBody(error) ??
                        Errors.remote(
                            controlErrorCodes.cliCommandFailed,
                            `CLI command ${input.commandId} failed.`,
                            { commandId: input.commandId },
                        ).toBody();
                    await stream.cancel(body);
                } finally {
                    offData();
                    offClose();
                    offCancel();
                    io.closeInput();
                }
            },
        },
    );
}

function readAuthorizedCommand(payload: JsonValue | undefined, context: ControlPortContext) {
    const input = readCommand(payload);
    if (
        input.workingDirectory !== undefined &&
        !(context.peer === "cli" && isLocalHostControlSubject(context.subject))
    ) {
        throw Errors.remote(
            controlErrorCodes.cliAccessDenied,
            "CLI command workingDirectory is restricted to the local owner CLI.",
        );
    }
    return input;
}

const cliInput = Input.parser(controlErrorCodes.cliCommandInvalid);

function readCommand(payload: JsonValue | undefined): {
    argv: string[];
    asSpace?: string;
    commandId: string;
    defaultInstance?: string;
    workingDirectory?: string;
} {
    const value = cliInput.record(payload, "cli.command");
    cliInput.onlyKeys(
        value,
        ["argv", "asSpace", "commandId", "defaultInstance", "workingDirectory"],
        "cli.command",
    );
    if (!Array.isArray(value.argv) || value.argv.some((c) => typeof c !== "string")) {
        throw cliInput.fail("cli.command argv must be an array of strings.");
    }
    const asSpace = cliInput.optionalString(value.asSpace, "cli.command asSpace", {
        nonEmpty: true,
        trim: true,
    });
    const defaultInstance = cliInput.optionalString(
        value.defaultInstance,
        "cli.command defaultInstance",
        { nonEmpty: true, trim: true },
    );
    const workingDirectory = cliInput.optionalString(
        value.workingDirectory,
        "cli.command workingDirectory",
        { nonEmpty: false },
    );
    if (workingDirectory !== undefined && !isAbsolute(workingDirectory)) {
        throw cliInput.fail("cli.command workingDirectory must be an absolute path.");
    }
    if (typeof value.commandId !== "string" || !/^[a-z][a-z0-9-]*$/u.test(value.commandId)) {
        throw cliInput.fail("commandId must match [a-z][a-z0-9-]*.");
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
    port: CliCommandPort,
    options: CliRouteModuleOptions,
    input: ReturnType<typeof readCommand>,
    context: ControlPortContext,
    io?: CliCommandIo,
): Promise<CliCommandResult> {
    const { explicitInstance, rest } = extractExplicitInstanceArg(input.argv, { strict: false });
    const auditMethod = firstCommandMethod(rest);
    if (input.asSpace !== undefined) {
        const { principal, resolved } = resolveDowngradedOwnerSpace(
            input.asSpace,
            context,
            options,
            `/control/${input.commandId}`,
            auditMethod,
            controlErrorCodes.cliAccessDenied,
        );
        const broker = requirePort(
            options.modelCommands,
            "Model CLI command broker is not available for --as downgrade.",
        );
        return await broker.executeDowngraded({
            argv: input.argv,
            commandId: input.commandId,
            ctxId: resolved.ctxId,
            entryInstance: resolved.entryInstanceName,
            ...(io === undefined ? {} : { io }),
            principal,
            requestId: context.requestId,
            signal: context.signal,
            stateless: resolved.stateless,
        });
    }

    const configuredDefault = options.configuredDefault?.();
    const resolved = resolveInstanceDefaults(
        input.defaultInstance,
        options.instances,
        configuredDefault === undefined ? {} : { configuredDefault },
    );
    const invCtx: CliNativeCommandInvocationContext = Object.freeze({
        ...(resolved.availableInstances === undefined
            ? {}
            : { availableInstances: Object.freeze([...resolved.availableInstances]) }),
        ...(resolved.defaultInstance === undefined
            ? {}
            : { defaultInstance: resolved.defaultInstance }),
        ...(resolved.invalidConfiguredDefault === undefined
            ? {}
            : { invalidDefaultInstance: resolved.invalidConfiguredDefault }),
        localOwner: isOwnerControlSubject(context.subject),
        requestId: context.requestId,
        signal: context.signal,
        ...(input.workingDirectory === undefined
            ? {}
            : { workingDirectory: input.workingDirectory }),
    });
    const auditPrincipal =
        ownerPrincipalFromControlSubject(context.subject) ?? fallbackAuditPrincipal(context);
    const targetInstance = explicitInstance ?? invCtx.defaultInstance;
    const auditPath =
        targetInstance === undefined
            ? `/control/${input.commandId}`
            : `/instances/${targetInstance}/${input.commandId}`;
    let resolvedMethod: string | undefined;
    try {
        const result = await port.command(input.commandId, input.argv, invCtx, io, {
            authorizeMethod: (canonicalMethod) => {
                resolvedMethod = canonicalMethod;
            },
        });
        recordAllowAudit(
            options.objectCore,
            auditPrincipal,
            auditPath,
            resolvedMethod ?? auditMethod,
        );
        return result;
    } catch (error) {
        recordErrorAudit(
            options.objectCore,
            auditPrincipal,
            auditPath,
            resolvedMethod ?? auditMethod,
            error,
        );
        throw error;
    }
}

function assertCommandResult(value: CliCommandResult, commandId: string): CliCommandWireResult {
    const failed = (message: string): never => {
        throw Errors.remote(controlErrorCodes.cliCommandFailed, message, { commandId });
    };
    if (value.kind === "text" && typeof value.text === "string")
        return { kind: "text", text: value.text };
    if (value.kind === "json") {
        if (value.text !== undefined && typeof value.text !== "string")
            failed(`CLI command ${commandId} returned an invalid text rendering.`);
        if (!Input.isJsonValue(value.value)) {
            throw Errors.remote(
                controlErrorCodes.cliCommandFailed,
                `CLI command ${commandId} result is not JSON serializable.`,
            );
        }
        return {
            kind: "json",
            ...(value.text === undefined ? {} : { text: value.text }),
            value: value.value,
        };
    }
    return failed(`CLI command ${commandId} returned an invalid result.`);
}

class CliCommandStreamIo implements CliCommandIo {
    readonly #queue: Buffer[] = [];
    readonly #waiters: Array<(chunk: Buffer | undefined) => void> = [];
    #closed = false;
    #stream?: MessageStream;

    bind(stream: MessageStream): void {
        if (this.#stream !== undefined) {
            throw new Error("CLI command stream I/O is already bound.");
        }
        this.#stream = stream;
    }

    accept(event: ControlStreamMessage): void {
        if (this.#closed) return;
        if (event.name === "eof") {
            this.closeInput();
            return;
        }
        if (event.name !== "input") {
            throw createRemoteError({
                code: controlErrorCodes.methodNotFound,
                message: `CLI command stream does not accept ${event.name}.`,
                retryable: false,
            });
        }
        const payload = Input.asRecord(event.payload);
        if (typeof payload?.data !== "string") {
            throw createRemoteError({
                code: controlErrorCodes.invalidTarget,
                message: "cli.input requires base64 data.",
                retryable: false,
            });
        }
        const chunk = Buffer.from(payload.data, "base64");
        const waiter = this.#waiters.shift();
        if (waiter !== undefined) waiter(chunk);
        else this.#queue.push(chunk);
    }

    closeInput(): void {
        if (this.#closed) return;
        this.#closed = true;
        for (const waiter of this.#waiters.splice(0)) waiter(undefined);
    }

    async readInput(): Promise<Buffer | undefined> {
        const chunk = this.#queue.shift();
        if (chunk !== undefined) return chunk;
        if (this.#closed) return undefined;
        return await new Promise<Buffer | undefined>((resolve) => this.#waiters.push(resolve));
    }

    async requestInput(options: CliCommandInputOptions = {}): Promise<void> {
        await this.#requireStream().send({
            name: "terminal",
            payload: { raw: options.raw === true },
        });
    }

    async writeStderr(chunk: string): Promise<void> {
        await this.#write("stderr", chunk);
    }

    async writeStdout(chunk: string): Promise<void> {
        await this.#write("stdout", chunk);
    }

    async #write(name: "stderr" | "stdout", chunk: string): Promise<void> {
        if (chunk.length === 0) return;
        await this.#requireStream().send({ name, payload: { chunk } });
    }

    #requireStream(): MessageStream {
        if (this.#stream === undefined) throw new Error("CLI command stream I/O is not bound.");
        return this.#stream;
    }
}
