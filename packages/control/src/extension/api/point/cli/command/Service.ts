import {
    compileCapabilityToCliDeclaration,
    objects as capabilityObjects,
    projectCapabilityObjectToCli,
    type CanonicalCapabilityObjectDescriptor,
} from "@portable-devshell/extension/capability";
import type {
    CliCommandDeclaration,
    CliCommandIo,
    CliCommandResult,
    CliModelCommandInvocationContext,
    CliNativeCommandInvocationContext,
} from "@portable-devshell/extension/cli";
import {
    controlErrorCodes,
    createRemoteError,
    type CliCommandDescriptor,
} from "@portable-devshell/shared";
import type { ExtensionHost } from "../../../../host/index.js";
import type { SecretServiceApi } from "../../../../../secret/Api.js";
import {
    createLazyCapabilityBinding,
    isCanonicalCapabilityRegistration,
    type InstanceExtensionEnableCheck,
    type InstanceIdResolver,
} from "../../capability/Guard.js";

export type CliExtensionCommandSurface = "model" | "native";

export interface CliCommandExecutionOptions {
    readonly authorizeMethod?: (canonicalMethod: string) => void;
}

export interface CliExtensionCommandServiceOptions {
    isExtensionEnabled?: InstanceExtensionEnableCheck;
    resolveInstanceId?: InstanceIdResolver;
    surface: CliExtensionCommandSurface;
    secretService?: SecretServiceApi;
}

export class CliExtensionCommandService {
    readonly #extensions: Pick<ExtensionHost, "acquireRegistration" | "listDeclarations">;
    readonly #isExtensionEnabled?: InstanceExtensionEnableCheck;
    readonly #resolveInstanceId?: InstanceIdResolver;
    readonly #secretService?: SecretServiceApi;
    readonly #surface: CliExtensionCommandSurface;

    constructor(
        extensions: Pick<ExtensionHost, "acquireRegistration" | "listDeclarations">,
        options: CliExtensionCommandServiceOptions,
    ) {
        this.#extensions = extensions;
        this.#isExtensionEnabled = options.isExtensionEnabled;
        this.#resolveInstanceId = options.resolveInstanceId;
        this.#secretService = options.secretService;
        this.#surface = options.surface;
    }

    async command(
        commandId: string,
        argv: readonly string[],
        context: CliNativeCommandInvocationContext | CliModelCommandInvocationContext,
        io?: CliCommandIo,
        options?: CliCommandExecutionOptions,
    ): Promise<CliCommandResult> {
        const entry = this.#findCapabilityCommand(commandId);
        if (entry === undefined) throw unavailable(commandId);
        const { descriptor: capDecl, extensionId } = entry;
        const secretService =
            this.#secretService === undefined ? undefined : () => this.#secretService;
        const lazyBinding = createLazyCapabilityBinding({
            authorizeMethod: options?.authorizeMethod,
            decl: capDecl,
            extensionId,
            extensions: this.#extensions,
            isExtensionEnabled: this.#isExtensionEnabled,
            onAcquireError: () => {
                throw unavailable(capDecl.id);
            },
            resolveInstanceId: this.#resolveInstanceId,
            secretService,
            surfaceLabel: "Command",
        });
        const handler = projectCapabilityObjectToCli(
            capDecl,
            lazyBinding,
            this.#surface as "native",
        ) as (
            args: readonly string[],
            ctx: CliNativeCommandInvocationContext | CliModelCommandInvocationContext,
        ) => Promise<CliCommandResult>;
        return await handler(
            argv,
            Object.freeze({ ...context, ...(io === undefined ? {} : { io }) }),
        );
    }

    has(commandId: string): boolean {
        return this.#findCapabilityCommand(commandId) !== undefined;
    }

    list(): readonly CliCommandDescriptor[] {
        const items: CliCommandDescriptor[] = [];
        for (const registration of this.#extensions.listDeclarations(capabilityObjects.id)) {
            if (
                !isCanonicalCapabilityRegistration(registration) ||
                !hasVisibleCliMethods(registration.declaration, this.#surface)
            )
                continue;
            items.push(
                descriptor(
                    registration.extensionId,
                    compileCapabilityToCliDeclaration(registration.declaration, this.#surface),
                ),
            );
        }
        return items.sort(
            (left, right) =>
                left.id.localeCompare(right.id) ||
                left.extensionId.localeCompare(right.extensionId),
        );
    }

    #findCapabilityCommand(
        commandId: string,
    ):
        | { readonly descriptor: CanonicalCapabilityObjectDescriptor; readonly extensionId: string }
        | undefined {
        const entry = this.#extensions
            .listDeclarations(capabilityObjects.id)
            .find(
                (registration) =>
                    registration.id === commandId &&
                    isCanonicalCapabilityRegistration(registration),
            );
        if (
            entry === undefined ||
            !isCanonicalCapabilityRegistration(entry) ||
            !hasVisibleCliMethods(entry.declaration, this.#surface)
        ) {
            return undefined;
        }
        return { descriptor: entry.declaration, extensionId: entry.extensionId };
    }
}

const hasVisibleCliMethods = (
    decl: CanonicalCapabilityObjectDescriptor,
    surface: CliExtensionCommandSurface,
): boolean =>
    decl.methods.some(
        (method) => method.audiences.includes(surface) && method.cli?.hidden !== true,
    );

const unavailable = (commandId: string): Error =>
    createRemoteError({
        code: controlErrorCodes.cliCommandFailed,
        details: { commandId },
        message: `CLI command ${commandId} is unavailable.`,
        retryable: false,
    });

const descriptor = (
    extensionId: string,
    declaration: CliCommandDeclaration,
): CliCommandDescriptor =>
    Object.freeze({
        extensionId,
        id: declaration.id,
        ...(declaration.instanceScoped === true ? { instanceScoped: true } : {}),
        ...(declaration.summary === undefined ? {} : { summary: declaration.summary }),
        title: declaration.title,
        ...(declaration.usage === undefined ? {} : { usage: declaration.usage }),
    });
