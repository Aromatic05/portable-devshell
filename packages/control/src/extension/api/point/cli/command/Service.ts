import {
    modelCommands,
    nativeCommands,
    type CliCommandDeclaration,
    type CliCommandIo,
    type CliCommandResult,
    type CliModelCommandBinding,
    type CliModelCommandInvocationContext,
    type CliNativeCommandBinding,
    type CliNativeCommandInvocationContext,
} from "@portable-devshell/extension/cli";
import {
    createRemoteError,
    controlErrorCodes,
    type CliCommandDescriptor,
} from "@portable-devshell/shared";

import type { ExtensionHost } from "../../../../host/index.js";

export type CliExtensionCommandSurface = "model" | "native";

export interface CliExtensionCommandServiceOptions {
    surface: CliExtensionCommandSurface;
    secretService?: SecretServiceApi;
}

export class CliExtensionCommandService {
    readonly #extensions: Pick<
        ExtensionHost,
        "acquireRegistration" | "listDeclarations"
    >;
    readonly #pointId: string;
    readonly #secretService?: SecretServiceApi;
    readonly #surface: CliExtensionCommandSurface;

    constructor(
        extensions: Pick<
            ExtensionHost,
            "acquireRegistration" | "listDeclarations"
        >,
        options: CliExtensionCommandServiceOptions,
    ) {
        this.#extensions = extensions;
        this.#secretService = options.secretService;
        this.#surface = options.surface;
        this.#pointId =
            options.surface === "native" ? nativeCommands.id : modelCommands.id;
    }

    async command(
        commandId: string,
        argv: readonly string[],
        context:
            | CliNativeCommandInvocationContext
            | CliModelCommandInvocationContext,
        io?: CliCommandIo,
    ): Promise<CliCommandResult> {
        let acquired;
        try {
            acquired = await this.#extensions.acquireRegistration(
                this.#pointId,
                commandId,
            );
        } catch {
            throw unavailable(commandId);
        }
        const { lease, registration } = acquired;
        try {
            if (typeof registration.binding !== "function") {
                throw createRemoteError({
                    code: controlErrorCodes.cliCommandFailed,
                    details: { commandId, surface: this.#surface },
                    message: `CLI ${this.#surface} command ${commandId} has an invalid binding.`,
                    retryable: false,
                });
            }
            if (this.#surface === "native") {
                const secretStore =
                    commandId === "secret" && this.#secretService !== undefined
                        ? async (request: ExtensionJsonValue) =>
                              (await dispatchSecretStoreRequest(
                                  this.#secretService!,
                                  request,
                                  context.signal,
                                  {
                                      localOwner:
                                          (context as CliNativeCommandInvocationContext)
                                              .localOwner === true,
                                  },
                              )) as ExtensionJsonValue
                        : undefined;
                return await (registration.binding as CliNativeCommandBinding)(
                    argv,
                    Object.freeze({
                        ...(context as CliNativeCommandInvocationContext),
                        ...(io === undefined ? {} : { io }),
                        ...(secretStore === undefined ? {} : { secretStore }),
                    }),
                );
            }
            const secretStore =
                commandId === "secret" && this.#secretService !== undefined
                    ? async (request: ExtensionJsonValue) =>
                          (await dispatchSecretStoreRequest(
                              this.#secretService!,
                              request,
                              context.signal,
                              { localOwner: false },
                          )) as ExtensionJsonValue
                    : undefined;
            return await (registration.binding as CliModelCommandBinding)(
                argv,
                Object.freeze({
                    ...(context as CliModelCommandInvocationContext),
                    ...(io === undefined ? {} : { io }),
                    ...(secretStore === undefined ? {} : { secretStore }),
                }),
            );
        } finally {
            lease.release();
        }
    }

    has(commandId: string): boolean {
        return this.#extensions
            .listDeclarations(this.#pointId)
            .some(({ id }) => id === commandId);
    }

    list(): readonly CliCommandDescriptor[] {
        return this.#extensions
            .listDeclarations(this.#pointId)
            .map((registration) =>
                descriptor(
                    registration.extensionId,
                    registration.declaration as CliCommandDeclaration,
                ),
            )
            .sort(
                (left, right) =>
                    left.id.localeCompare(right.id) ||
                    left.extensionId.localeCompare(right.extensionId),
            );
    }
}

function unavailable(commandId: string): Error {
    return createRemoteError({
        code: controlErrorCodes.cliCommandFailed,
        details: { commandId },
        message: `CLI command ${commandId} is unavailable.`,
        retryable: false,
    });
}

function descriptor(
    extensionId: string,
    declaration: CliCommandDeclaration,
): CliCommandDescriptor {
    return Object.freeze({
        extensionId,
        id: declaration.id,
        ...(declaration.instanceScoped === true
            ? { instanceScoped: true }
            : {}),
        ...(declaration.summary === undefined
            ? {}
            : { summary: declaration.summary }),
        title: declaration.title,
        ...(declaration.usage === undefined
            ? {}
            : { usage: declaration.usage }),
    });
}
import type { ExtensionJsonValue } from "@portable-devshell/extension";
import type { SecretServiceApi } from "../../../../../secret/Api.js";
import { dispatchSecretStoreRequest } from "../../../../../secret/Public.js";
