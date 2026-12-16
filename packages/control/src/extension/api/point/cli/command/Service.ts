import type { ExtensionJsonValue } from "@portable-devshell/extension";
import {
    compileCapabilityToCliDeclaration,
    objects as capabilityObjects,
    projectCapabilityObjectToCli,
    type CanonicalCapabilityObjectDescriptor,
} from "@portable-devshell/extension/capability";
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
import type {
    CodeObjectBinding,
    CodeObjectInvocationContext,
} from "@portable-devshell/extension/code";
import {
    createRemoteError,
    controlErrorCodes,
    type CliCommandDescriptor,
} from "@portable-devshell/shared";

import type { ExtensionHost } from "../../../../host/index.js";
import type { SecretServiceApi } from "../../../../../secret/Api.js";
import { dispatchSecretStoreRequest } from "../../../../../secret/Public.js";
import {
    assertCapabilityMethodAccess,
    assertInstanceExtensionEnabled,
    isCanonicalCapabilityRegistration,
    withResolvedInstanceId,
    type InstanceExtensionEnableCheck,
    type InstanceIdResolver,
} from "../../capability/Guard.js";

export type CliExtensionCommandSurface = "model" | "native";

export interface CliExtensionCommandServiceOptions {
    isExtensionEnabled?: InstanceExtensionEnableCheck;
    resolveInstanceId?: InstanceIdResolver;
    surface: CliExtensionCommandSurface;
    secretService?: SecretServiceApi;
}

export class CliExtensionCommandService {
    readonly #extensions: Pick<
        ExtensionHost,
        "acquireRegistration" | "listDeclarations"
    >;
    readonly #isExtensionEnabled?: InstanceExtensionEnableCheck;
    readonly #pointId: string;
    readonly #resolveInstanceId?: InstanceIdResolver;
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
        this.#isExtensionEnabled = options.isExtensionEnabled;
        this.#resolveInstanceId = options.resolveInstanceId;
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
        const explicitDecl = this.#extensions
            .listDeclarations(this.#pointId)
            .find(({ id }) => id === commandId);
        if (explicitDecl === undefined) {
            const capabilityEntry = this.#findCapabilityCommand(commandId);
            if (capabilityEntry !== undefined) {
                return await this.#runCapabilityCommand(
                    capabilityEntry.extensionId,
                    capabilityEntry.descriptor,
                    argv,
                    context,
                    io,
                );
            }
        }
        const assertExplicitModelEnabled = (extensionId: string): void => {
            if (this.#surface !== "model") return;
            const modelCtx = context as CliModelCommandInvocationContext;
            assertInstanceExtensionEnabled({
                detailKey: "objectId",
                extensionId,
                instance: modelCtx.instance,
                ...(this.#isExtensionEnabled === undefined
                    ? {}
                    : { isExtensionEnabled: this.#isExtensionEnabled }),
                isOwner: false,
                subjectId: commandId,
                surfaceLabel: "Command",
            });
        };
        if (explicitDecl !== undefined) {
            assertExplicitModelEnabled(explicitDecl.extensionId);
        }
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
            const declaredExtensionId =
                (registration as { readonly extensionId?: string }).extensionId ??
                explicitDecl?.extensionId ??
                this.#extensions
                    .listDeclarations(this.#pointId)
                    .find(({ id }) => id === commandId)?.extensionId;
            const resolvedExtensionId = declaredExtensionId ?? commandId;
            // Re-verify after awaiting registration acquisition in case the extension was hot-disabled mid-flight.
            assertExplicitModelEnabled(resolvedExtensionId);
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
                    declaredExtensionId === "secret" && this.#secretService !== undefined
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
                declaredExtensionId === "secret" && this.#secretService !== undefined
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
        return (
            this.#extensions
                .listDeclarations(this.#pointId)
                .some(({ id }) => id === commandId) ||
            this.#findCapabilityCommand(commandId) !== undefined
        );
    }

    list(): readonly CliCommandDescriptor[] {
        const seen = new Set<string>();
        const items: CliCommandDescriptor[] = [];
        for (const registration of this.#extensions.listDeclarations(
            this.#pointId,
        )) {
            seen.add(registration.id);
            items.push(
                descriptor(
                    registration.extensionId,
                    registration.declaration as CliCommandDeclaration,
                ),
            );
        }
        for (const registration of this.#extensions.listDeclarations(
            capabilityObjects.id,
        )) {
            if (
                seen.has(registration.id) ||
                !isCanonicalCapabilityRegistration(registration)
            ) {
                continue;
            }
            const fullDecl = registration.declaration;
            if (!hasVisibleCliMethods(fullDecl, this.#surface)) continue;
            seen.add(registration.id);
            items.push(
                descriptor(
                    registration.extensionId,
                    compileCapabilityToCliDeclaration(fullDecl, this.#surface),
                ),
            );
        }
        return items.sort(
            (left, right) =>
                left.id.localeCompare(right.id) ||
                left.extensionId.localeCompare(right.extensionId),
        );
    }

    #findCapabilityCommand(commandId: string):
        | {
              readonly descriptor: CanonicalCapabilityObjectDescriptor;
              readonly extensionId: string;
          }
        | undefined {
        const entry = this.#extensions
            .listDeclarations(capabilityObjects.id)
            .find(
                (registration) =>
                    registration.id === commandId &&
                    isCanonicalCapabilityRegistration(registration),
            );
        if (entry === undefined || !isCanonicalCapabilityRegistration(entry)) {
            return undefined;
        }
        if (!hasVisibleCliMethods(entry.declaration, this.#surface)) {
            return undefined;
        }
        return { descriptor: entry.declaration, extensionId: entry.extensionId };
    }

    async #runCapabilityCommand(
        extensionId: string,
        capDecl: CanonicalCapabilityObjectDescriptor,
        argv: readonly string[],
        context:
            | CliNativeCommandInvocationContext
            | CliModelCommandInvocationContext,
        io?: CliCommandIo,
    ): Promise<CliCommandResult> {
        const assertCapabilityAllowed = (
            method: string,
            invocation: CodeObjectInvocationContext,
        ): void => {
            assertCapabilityMethodAccess({
                audience: invocation.audience,
                decl: capDecl,
                extensionId,
                ...(invocation.instance === undefined
                    ? {}
                    : { instance: invocation.instance }),
                ...(this.#isExtensionEnabled === undefined
                    ? {}
                    : { isExtensionEnabled: this.#isExtensionEnabled }),
                ...(invocation.localOwner === undefined
                    ? {}
                    : { localOwner: invocation.localOwner }),
                methodName: method,
                surfaceLabel: "Command",
            });
        };

        // Lazy-activation binding: --help / usage and disabled-extension rejections
        // return without ever activating the extension worker.
        const lazyBinding: CodeObjectBinding = {
            invoke: async (
                method: string,
                input: ExtensionJsonValue,
                invocation: CodeObjectInvocationContext,
            ) => {
                assertCapabilityAllowed(method, invocation);
                let acquired;
                try {
                    acquired = await this.#extensions.acquireRegistration(
                        capabilityObjects.id,
                        capDecl.id,
                    );
                } catch {
                    throw unavailable(capDecl.id);
                }
                const { lease, registration } = acquired;
                try {
                    invocation.signal.throwIfAborted();
                    // Re-verify after awaiting registration acquisition in case the extension was hot-disabled mid-flight.
                    assertCapabilityAllowed(method, invocation);
                    const rawBinding = registration.binding as CodeObjectBinding;
                    const effectiveInvocation = withResolvedInstanceId(
                        invocation,
                        this.#resolveInstanceId,
                    );
                    return await rawBinding.invoke(
                        method,
                        input,
                        effectiveInvocation,
                    );
                } finally {
                    lease.release();
                }
            },
        };
        const secretStore =
            extensionId === "secret" && this.#secretService !== undefined
                ? async (request: ExtensionJsonValue) =>
                      (await dispatchSecretStoreRequest(
                          this.#secretService!,
                          request,
                          context.signal,
                          {
                              localOwner:
                                  this.#surface === "native" &&
                                  (context as CliNativeCommandInvocationContext)
                                      .localOwner === true,
                          },
                      )) as ExtensionJsonValue
                : undefined;
        if (this.#surface === "native") {
            const handler = projectCapabilityObjectToCli(
                capDecl,
                lazyBinding,
                "native",
            );
            return await handler(
                argv,
                Object.freeze({
                    ...(context as CliNativeCommandInvocationContext),
                    ...(io === undefined ? {} : { io }),
                    ...(secretStore === undefined ? {} : { secretStore }),
                }),
            );
        }
        const handler = projectCapabilityObjectToCli(
            capDecl,
            lazyBinding,
            "model",
        );
        return await handler(
            argv,
            Object.freeze({
                ...(context as CliModelCommandInvocationContext),
                ...(io === undefined ? {} : { io }),
                ...(secretStore === undefined ? {} : { secretStore }),
            }),
        );
    }
}

function hasVisibleCliMethods(
    decl: CanonicalCapabilityObjectDescriptor,
    surface: CliExtensionCommandSurface,
): boolean {
    return decl.methods.some(
        (method) =>
            method.audiences.includes(surface) && method.cli?.hidden !== true,
    );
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
