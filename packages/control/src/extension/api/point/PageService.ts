import type { ExtensionRuntime } from "../../Api.js";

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
                const declaration = registration.declaration as { readonly id: string; readonly title: string };
                return Object.freeze({
                    extensionId: registration.extensionId,
                    id: declaration.id,
                    title: declaration.title,
                });
            })
            .sort((left, right) => left.title.localeCompare(right.title) || left.id.localeCompare(right.id));
    }

    async invoke(
        pageId: string,
        request: TRequest,
        context: ExtensionPageInvocationContext,
    ): Promise<TSnapshot> {
        const { lease, registration } = await this.#extensions.acquireRegistration(this.#pointId, pageId);
        try {
            if (typeof registration.binding !== "function") {
                throw new TypeError(`${this.#label} page ${pageId} has an invalid binding.`);
            }
            const snapshot = await (registration.binding as (req: TRequest, ctx: ExtensionPageInvocationContext) => Promise<TSnapshot> | TSnapshot)(
                request,
                Object.freeze(context),
            );
            return this.#validate(snapshot, pageId);
        } finally {
            lease.release();
        }
    }
}
