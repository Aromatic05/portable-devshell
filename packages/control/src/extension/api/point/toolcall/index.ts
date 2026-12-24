import type { ToolCallHooks, ToolCallHookValue } from "@portable-devshell/shared";
import {
    review,
    rewrite,
    type ToolCallExtensionDeclaration,
    type ToolCallReviewBinding,
    type ToolCallReviewInvocation,
    type ToolCallRewriteBinding,
    type ToolCallRewriteInvocation,
    type ToolCallValue,
} from "@portable-devshell/extension/toolcall";
import type { JsonValue } from "@portable-devshell/shared";

import type { ExtensionHost } from "../../../host/index.js";
import { ToolCallSecretRewrite } from "../../interface/secret/index.js";
type ToolCallHookContribution = Awaited<
    ReturnType<Parameters<ToolCallHooks["registerContributor"]>[0]>
>;
type ToolCallReviewHook = NonNullable<ToolCallHookContribution["reviews"]>[number];
type ToolCallRewriteHook = NonNullable<ToolCallHookContribution["rewrites"]>[number];

export class ToolCallExtensionBinding {
    readonly #secret: ToolCallSecretRewrite;
    readonly #extensions: Pick<ExtensionHost, "acquireRegistration" | "listDeclarations">;

    constructor(
        extensions: Pick<ExtensionHost, "acquireRegistration" | "listDeclarations">,
        secret: ToolCallSecretRewrite = new ToolCallSecretRewrite(),
    ) {
        this.#secret = secret;
        this.#extensions = extensions;
    }

    install(hooks: ToolCallHooks): () => void {
        return hooks.registerContributor(
            async (_context, runtime) => {
                const releases: Array<() => void> = [];
                try {
                    const reviews = await this.#acquireReviews(releases, runtime.signal);
                    const rewrites = await this.#acquireRewrites(releases, runtime.signal);
                    return {
                        reviews,
                        rewrites,
                        release() {
                            for (const release of [...releases].reverse()) release();
                        },
                    };
                } catch (error) {
                    for (const release of [...releases].reverse()) release();
                    throw error;
                }
            },
            () => ({
                reviews: this.#extensions.listDeclarations(review.id).map((declaration) => ({
                    hook: (declaration.declaration as ToolCallExtensionDeclaration).hook,
                    id: declaration.id,
                    owner: declaration.extensionId,
                })),
                rewrites: this.#extensions.listDeclarations(rewrite.id).map((declaration) => ({
                    hook: (declaration.declaration as ToolCallExtensionDeclaration).hook,
                    id: declaration.id,
                    owner: declaration.extensionId,
                })),
            }),
        );
    }

    async #acquireReviews(
        releases: Array<() => void>,
        signal: AbortSignal,
    ): Promise<readonly ToolCallReviewHook[]> {
        const entries: ToolCallReviewHook[] = [];
        for (const declaration of this.#extensions.listDeclarations(review.id)) {
            const { id } = declaration;
            const { extensionId, lease, registration } = await this.#extensions.acquireRegistration(
                review.id,
                id,
                declaration,
            );
            releases.push(() => lease.release());
            const binding = registration.binding as ToolCallReviewBinding;
            entries.push({
                hook: (declaration.declaration as ToolCallExtensionDeclaration).hook,
                id,
                owner: extensionId,
                review: async (input) => {
                    const invocation: ToolCallReviewInvocation = {
                        callId: input.callId,
                        direction: input.direction,
                        value: extensionValue(input.value),
                    };
                    return await binding(invocation, {
                        signal,
                        requestInterface: async (operation: string): Promise<never> => {
                            throw new TypeError(
                                `Unsupported ToolCall review interface operation for Extension ${extensionId ?? "unknown"}: ${operation}.`,
                            );
                        },
                    });
                },
            });
        }
        return entries;
    }

    async #acquireRewrites(
        releases: Array<() => void>,
        signal: AbortSignal,
    ): Promise<readonly ToolCallRewriteHook[]> {
        const bindings: ToolCallRewriteHook[] = [];
        for (const declaration of this.#extensions.listDeclarations(rewrite.id)) {
            const { id } = declaration;
            const { extensionId, lease, registration } = await this.#extensions.acquireRegistration(
                rewrite.id,
                id,
                declaration,
            );
            releases.push(() => lease.release());
            let binding = registration.binding as ToolCallRewriteBinding;
            let currentLease = lease;
            const secret = this.#secret.scope(extensionId);
            bindings.push({
                hook: (declaration.declaration as ToolCallExtensionDeclaration).hook,
                id,
                owner: extensionId,
                rewrite: async (input) => {
                    // A sandbox can retire while a long Worker command runs.
                    // Rebind before invoking the outbound hook, but never
                    // replay a hook that has already started.
                    if (
                        input.direction === "outbound" &&
                        currentLease.retirementSignal?.aborted === true
                    ) {
                        const renewed = await this.#extensions.acquireRegistration(
                            rewrite.id,
                            id,
                            declaration,
                        );
                        if (renewed.extensionId !== extensionId) {
                            renewed.lease.release();
                            throw new Error(
                                `ToolCall rewrite hook ownership changed for ${id}; result delivery is unavailable.`,
                            );
                        }
                        releases.push(() => renewed.lease.release());
                        currentLease = renewed.lease;
                        binding = renewed.registration.binding as ToolCallRewriteBinding;
                    }
                    const invocation: ToolCallRewriteInvocation = {
                        callId: input.callId,
                        direction: input.direction,
                        value: extensionValue(input.value),
                    };
                    try {
                        return hookValue(
                            await binding(invocation, secret.context(invocation, signal)),
                            input.value.context,
                        );
                    } catch (error) {
                        // Do not log hook inputs, outputs or exception messages:
                        // they may contain secrets the hook was about to mask.
                        console.warn("Extension ToolCall rewrite hook unavailable", {
                            extensionId,
                            hookId: id,
                            direction: input.direction,
                            causeCode:
                                typeof error === "object" &&
                                error !== null &&
                                "code" in error &&
                                typeof error.code === "string"
                                    ? error.code
                                    : "error.unknown",
                        });
                        throw error;
                    }
                },
            });
        }
        return bindings;
    }
}

function extensionValue(value: Readonly<ToolCallHookValue>): ToolCallValue {
    // OAuth identity, Extension origin, autoRemote mode, and external session authority belong to the Host,
    // not to the Extension's rewritable ToolCall context.
    const {
        autoRemote: _autoRemote,
        principal: _principal,
        externalBindings: _externalBindings,
        contextMode: _contextMode,
        extensionId: _extensionId,
        ...context
    } = value.context;
    return {
        context,
        kind: value.kind,
        payload: value.payload,
        toolName: value.toolName,
    };
}

function hookValue(
    value: ToolCallValue,
    original: Readonly<ToolCallHookValue["context"]>,
): ToolCallHookValue {
    const {
        autoRemote: _autoRemote,
        ctxId: _ctxId,
        entryInstance: _entryInstance,
        instance: _instance,
        principal: _principal,
        source: _source,
        workspace: _workspace,
        externalBindings: _externalBindings,
        contextMode: _contextMode,
        extensionId: _extensionId,
        ...context
    } = value.context as ToolCallHookValue["context"] & {
        readonly entryInstance?: string;
    };
    const originalEntryInstance = (original as { readonly entryInstance?: string }).entryInstance;
    return {
        context: {
            ...context,
            ...(original.autoRemote === undefined ? {} : { autoRemote: original.autoRemote }),
            ...(original.ctxId === undefined ? {} : { ctxId: original.ctxId }),
            ...(originalEntryInstance === undefined
                ? {}
                : { entryInstance: originalEntryInstance }),
            instance: original.instance,
            ...(original.principal === undefined ? {} : { principal: original.principal }),
            source: original.source,
            ...(original.workspace === undefined ? {} : { workspace: original.workspace }),
            ...(original.externalBindings === undefined
                ? {}
                : { externalBindings: original.externalBindings }),
            ...(original.contextMode === undefined ? {} : { contextMode: original.contextMode }),
            ...(original.extensionId === undefined ? {} : { extensionId: original.extensionId }),
        },
        kind: value.kind,
        payload: value.payload as JsonValue,
        toolName: value.toolName,
    };
}
