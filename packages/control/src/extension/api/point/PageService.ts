import { Input } from "@portable-devshell/shared";
import type { ExtensionJsonValue, ExtensionPointDeclaration } from "@portable-devshell/extension";

import type { ExtensionRuntime } from "../../Api.js";
import type {
    ExtensionPointSandboxBridge,
    ExtensionPointSandboxInvocationContext,
    ExtensionPointValidationContext,
} from "../../registration/PointRegistry.js";
import type { ExtensionSandboxPointCodec } from "../../sandbox/bridge/PointCodec.js";

export interface ExtensionPageDescriptorBase {
    readonly extensionId: string;
    readonly id: string;
    readonly title: string;
}

export interface ExtensionPageInvocationContext {
    readonly localOwner?: boolean;
    readonly requestId: string;
    readonly signal: AbortSignal;
}

type PageHost = Pick<ExtensionRuntime, "acquireRegistration" | "listDeclarations">;

export class ExtensionPageService<TRequest, TSnapshot> {
    readonly #extensions: PageHost;
    readonly #label: string;
    readonly #pointId: string;
    readonly #validate: (snapshot: TSnapshot, pageId: string) => TSnapshot;

    constructor(
        extensions: PageHost,
        pointId: string,
        label: string,
        validate: (snapshot: TSnapshot, pageId: string) => TSnapshot,
    ) {
        this.#extensions = extensions;
        this.#pointId = pointId;
        this.#label = label;
        this.#validate = validate;
    }

    list(): readonly ExtensionPageDescriptorBase[] {
        return this.#extensions
            .listDeclarations(this.#pointId)
            .map((registration) => {
                const declaration = registration.declaration as {
                    readonly id: string;
                    readonly title: string;
                };
                return Object.freeze({
                    extensionId: registration.extensionId,
                    id: declaration.id,
                    title: declaration.title,
                });
            })
            .sort(
                (left, right) =>
                    left.title.localeCompare(right.title) || left.id.localeCompare(right.id),
            );
    }

    async invoke(
        pageId: string,
        request: TRequest,
        context: ExtensionPageInvocationContext,
    ): Promise<TSnapshot> {
        const { lease, registration } = await this.#extensions.acquireRegistration(
            this.#pointId,
            pageId,
        );
        try {
            if (typeof registration.binding !== "function") {
                throw new TypeError(`${this.#label} page ${pageId} has an invalid binding.`);
            }
            const snapshot = await (
                registration.binding as (
                    req: TRequest,
                    ctx: ExtensionPageInvocationContext,
                ) => Promise<TSnapshot> | TSnapshot
            )(request, Object.freeze(context));
            return this.#validate(snapshot, pageId);
        } finally {
            lease.release();
        }
    }
}

export function parseTitledPointDeclaration(
    value: ExtensionPointDeclaration,
    pointId: string,
): { readonly id: string; readonly title: string } {
    const record = value as ExtensionPointDeclaration &
        Record<string, ExtensionJsonValue | undefined>;
    const unknown = Object.keys(record).find((key) => key !== "id" && key !== "title");
    if (unknown !== undefined)
        throw new TypeError(`${pointId} declaration has unknown field ${unknown}.`);
    if (
        typeof record.title !== "string" ||
        record.title.length === 0 ||
        record.title.trim() !== record.title
    ) {
        throw new TypeError(`${pointId} declaration title must be a non-empty trimmed string.`);
    }
    return Object.freeze({ id: value.id, title: record.title });
}

export interface PageSandboxConfig {
    readonly idField: "itemId" | "rowId";
    readonly includeLocalOwnerInWireContext: boolean;
    readonly label: string;
    readonly pointId: string;
}

export function createPageSandboxSupport<
    TRequest extends
        { readonly kind: "read" } | { readonly kind: "action"; readonly actionId: string },
    TInvocation extends {
        readonly localOwner?: boolean;
        readonly requestId: string;
        readonly signal: AbortSignal;
    },
    TSnapshot,
>(config: PageSandboxConfig) {
    type Binding = (request: TRequest, invocation: TInvocation) => Promise<TSnapshot> | TSnapshot;

    const validateBinding = (
        binding: unknown,
        context: ExtensionPointValidationContext,
    ): Binding => {
        if (typeof binding !== "function") {
            throw new TypeError(
                `Extension ${context.extensionId} ${config.pointId}/${context.id} binding must be a function.`,
            );
        }
        return binding as Binding;
    };

    const readRequest = (value: ExtensionJsonValue | undefined): TRequest => {
        const record = Input.record(value, `${config.label} page request`);
        if (record.kind === "read" && Object.keys(record).every((key) => key === "kind")) {
            return { kind: "read" } as TRequest;
        }
        if (record.kind === "action") {
            const allowed = new Set(["actionId", config.idField, "kind"]);
            if (Object.keys(record).some((key) => !allowed.has(key))) {
                throw new TypeError(`${config.label} page action request contains unknown fields.`);
            }
            return {
                actionId: Input.string(record.actionId, "actionId"),
                kind: "action",
                ...(record[config.idField] === undefined
                    ? {}
                    : { [config.idField]: Input.string(record[config.idField], config.idField) }),
            } as TRequest;
        }
        throw new TypeError(`${config.label} page request kind is invalid.`);
    };

    const codec: ExtensionSandboxPointCodec = Object.freeze({
        describeBinding(
            binding: unknown,
            context: ExtensionPointValidationContext,
        ): ExtensionJsonValue {
            validateBinding(binding, context);
            return Object.freeze({ kind: "page" });
        },
        id: config.pointId,
        async invokeBinding(
            binding: unknown,
            input: ExtensionJsonValue | undefined,
            signal: AbortSignal,
            context: ExtensionPointSandboxInvocationContext,
        ): Promise<unknown> {
            const fn = validateBinding(binding, context);
            const value = Input.record(input, `${config.label} page invocation`);
            const invocation = Input.record(
                value.context,
                `${config.label} page invocation context`,
            );
            const callContext = {
                ...(config.includeLocalOwnerInWireContext
                    ? { localOwner: Input.boolean(invocation.localOwner, "localOwner") }
                    : {}),
                requestId: Input.string(invocation.requestId, "requestId"),
                signal,
            } as TInvocation;
            return await fn(readRequest(value.request), callContext);
        },
    });

    const createBinding = (
        descriptor: ExtensionJsonValue,
        context: ExtensionPointValidationContext,
        bridge: ExtensionPointSandboxBridge,
    ): Binding => {
        const value = Input.record(
            descriptor,
            `Extension ${context.extensionId} ${config.pointId}/${context.id} sandbox descriptor`,
        );
        if (value.kind !== "page" || Object.keys(value).some((key) => key !== "kind")) {
            throw new TypeError(
                `Extension ${context.extensionId} ${config.pointId}/${context.id} sandbox descriptor is invalid.`,
            );
        }
        return async (request, invocation) =>
            (await bridge.invokeBinding(
                config.pointId,
                context.id,
                {
                    context: {
                        ...(config.includeLocalOwnerInWireContext
                            ? { localOwner: invocation.localOwner === true }
                            : {}),
                        requestId: invocation.requestId,
                    },
                    request: request as unknown as ExtensionJsonValue,
                },
                {
                    scope: {
                        localOwner: invocation.localOwner === true,
                        requestId: invocation.requestId,
                    },
                    signal: invocation.signal,
                    timeoutLabel: `${config.label} page invocation`,
                },
            )) as TSnapshot;
    };

    return { codec, createBinding, validateBinding };
}
