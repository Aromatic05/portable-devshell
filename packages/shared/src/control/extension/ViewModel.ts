import { Errors } from "../../util/Errors.js";
import { SnapshotProjection } from "../../client/Snapshot.js";
import type { OfficialExtensionId } from "./Catalog.js";
import type {
    ExtensionCatalogInstallResult,
    ExtensionChangeEvent,
    ExtensionPublicRuntimeRecord,
    ExtensionRemoveResult,
    ExtensionRuntimeRecord,
    ExtensionSnapshot,
    TuiPageDescriptor,
    TuiPageSnapshot,
    WebApplicationDescriptor,
    WebPageDescriptor,
    WebPageSnapshot,
} from "./Model.js";
import type { ExtensionRuntimeTransport, TuiPageTransport, WebPageTransport } from "./Transport.js";

export interface ExtensionViewModelState {
    extensions: ExtensionPublicRuntimeRecord[];
    revision: number;
    extensionsFailure?: Error;
    tuiFailure?: Error;
    tuiPages: TuiPageDescriptor[];
    tuiSnapshots: ReadonlyMap<string, TuiPageSnapshot>;
    tuiSupported: boolean;
    webApplications: WebApplicationDescriptor[];
    webFailure?: Error;
    webPages: WebPageDescriptor[];
    webSnapshots: ReadonlyMap<string, WebPageSnapshot>;
    webSupported: boolean;
}

export class ExtensionViewModel {
    readonly #projection: SnapshotProjection<
        ExtensionViewModelState,
        ExtensionSnapshot,
        ExtensionChangeEvent
    >;
    readonly #runtime: ExtensionRuntimeTransport;
    readonly #tui: TuiPageTransport;
    readonly #versions = new Map<string, number>();
    readonly #web: WebPageTransport;

    constructor(runtime: ExtensionRuntimeTransport, tui: TuiPageTransport, web: WebPageTransport) {
        this.#runtime = runtime;
        this.#tui = tui;
        this.#web = web;
        this.#projection = new SnapshotProjection<
            ExtensionViewModelState,
            ExtensionSnapshot,
            ExtensionChangeEvent
        >(
            emptyState,
            () => runtime.snapshot(),
            (revision) => runtime.subscribe(revision),
            (snapshot, previous) => {
                const tuiPages = orderPages(snapshot.tuiPages);
                const webPages = orderPages(snapshot.webPages);
                this.#invalidateRemovedPages("tui:page:", tuiPages);
                this.#invalidateRemovedPages("web:page:", webPages);
                return {
                    extensions: orderExtensions(snapshot.extensions),
                    extensionsFailure: undefined,
                    tuiFailure: undefined,
                    tuiPages,
                    tuiSnapshots: pruneSnapshots(previous.tuiSnapshots, tuiPages),
                    tuiSupported: snapshot.tuiSupported,
                    webApplications: orderPages(snapshot.webApplications),
                    webFailure: undefined,
                    webPages,
                    webSnapshots: pruneSnapshots(previous.webSnapshots, webPages),
                    webSupported: snapshot.webSupported,
                };
            },
            { debounceMs: 100, onError: (extensionsFailure) => ({ extensionsFailure }) },
        );
    }

    get state(): Readonly<ExtensionViewModelState> {
        return this.#projection.state;
    }
    getSnapshot(): Readonly<ExtensionViewModelState> {
        return this.#projection.state;
    }
    subscribe(listener: () => void): () => void {
        return this.#projection.subscribe(listener);
    }
    async refreshCatalogs(): Promise<void> {
        await this.#projection.coalescedRead();
    }

    install(sourcePath: string): Promise<ExtensionRuntimeRecord> {
        return this.#mutateExtensions(
            () => this.#runtime.install(sourcePath),
            (record) => this.#upsertExtension(record),
        );
    }

    installFromCatalog(
        extensionId: OfficialExtensionId,
        options?: {
            instance?: string;
            noRuntime?: boolean;
            signal?: AbortSignal;
            version?: string;
        },
    ): Promise<ExtensionCatalogInstallResult> {
        const installFromCatalog = this.#runtime.installFromCatalog;
        if (installFromCatalog === undefined) {
            return Promise.reject(
                new Error("Extension catalog installation is unavailable on this transport."),
            );
        }
        return this.#mutateExtensions(
            () => installFromCatalog(extensionId, options),
            (result) => this.#upsertExtension(result.extension),
        );
    }

    enable(extensionId: string): Promise<ExtensionRuntimeRecord> {
        return this.#mutateExtensions(
            () => this.#runtime.enable(extensionId),
            (record) => this.#upsertExtension(record),
        );
    }

    disable(extensionId: string, options?: { cascade?: boolean }): Promise<ExtensionRuntimeRecord> {
        return this.#mutateExtensions(
            () => this.#runtime.disable(extensionId, options),
            (record) => this.#upsertExtension(record),
        );
    }

    reload(extensionId: string): Promise<ExtensionRuntimeRecord> {
        return this.#mutateExtensions(
            () => this.#runtime.reload(extensionId),
            (record) => this.#upsertExtension(record),
        );
    }

    remove(extensionId: string, purge = false): Promise<ExtensionRemoveResult> {
        return this.#mutateExtensions(
            () => this.#runtime.remove(extensionId, purge),
            (result) => this.#removeExtension(result.id),
        );
    }

    readTuiPage(pageId: string): Promise<TuiPageSnapshot> {
        return this.#readPage("tui", pageId, () => this.#tui.page(pageId));
    }
    tuiAction(pageId: string, actionId: string, itemId?: string): Promise<TuiPageSnapshot> {
        return this.#readPage("tui", pageId, () => this.#tui.action(pageId, actionId, itemId));
    }
    readWebPage(pageId: string): Promise<WebPageSnapshot> {
        return this.#readPage("web", pageId, () => this.#web.page(pageId));
    }
    webAction(pageId: string, actionId: string, rowId?: string): Promise<WebPageSnapshot> {
        return this.#readPage("web", pageId, () => this.#web.action(pageId, actionId, rowId));
    }

    close(): void {
        this.#versions.clear();
        this.#projection.close();
    }

    async #mutateExtensions<Result>(
        operation: () => Promise<Result>,
        apply: (result: Result) => void,
    ): Promise<Result> {
        const epoch = this.#projection.epoch;
        const revision = this.#projection.state.revision;
        this.#projection.invalidate();
        try {
            const result = await operation();
            if (epoch !== this.#projection.epoch) return result;
            if (this.#projection.state.revision === revision) {
                this.#projection.invalidate();
                apply(result);
            }
            this.#projection.patch({ extensionsFailure: undefined });
            return result;
        } catch (error) {
            if (epoch === this.#projection.epoch) {
                this.#projection.patch({ extensionsFailure: Errors.toError(error) });
            }
            throw error;
        }
    }

    async #readPage<T extends TuiPageSnapshot | WebPageSnapshot>(
        surface: "tui" | "web",
        pageId: string,
        read: () => Promise<T>,
    ): Promise<T> {
        const epoch = this.#projection.epoch;
        const key = `${surface}:page:${pageId}`;
        const version = this.#nextVersion(key);
        const failureKey = surface === "tui" ? "tuiFailure" : "webFailure";
        const mapKey = surface === "tui" ? "tuiSnapshots" : "webSnapshots";
        try {
            const snapshot = await read();
            if (epoch !== this.#projection.epoch || this.#versions.get(key) !== version)
                return snapshot;
            this.#projection.patch((current) => ({
                [failureKey]: undefined,
                [mapKey]: new Map(current[mapKey] as ReadonlyMap<string, T>).set(pageId, snapshot),
            }));
            return snapshot;
        } catch (error) {
            if (epoch === this.#projection.epoch && this.#versions.get(key) === version) {
                this.#projection.patch({ [failureKey]: Errors.toError(error) });
            }
            throw error;
        }
    }

    #upsertExtension(record: ExtensionRuntimeRecord): void {
        const { retired: _retired, ...publicRecord } = record;
        this.#projection.patch((current) => ({
            extensions: orderExtensions([
                ...current.extensions.filter((entry) => entry.id !== record.id),
                publicRecord,
            ]),
        }));
    }

    #removeExtension(extensionId: string): void {
        this.#projection.patch((current) => ({
            extensions: current.extensions.filter((entry) => entry.id !== extensionId),
        }));
    }

    #nextVersion(key: string): number {
        const version = (this.#versions.get(key) ?? 0) + 1;
        this.#versions.set(key, version);
        return version;
    }

    #invalidateRemovedPages(prefix: string, pages: readonly { id: string }[]): void {
        const ids = new Set(pages.map((page) => page.id));
        for (const key of this.#versions.keys()) {
            if (key.startsWith(prefix) && !ids.has(key.slice(prefix.length)))
                this.#nextVersion(key);
        }
    }
}

const emptyState = (): ExtensionViewModelState => ({
    extensions: [],
    revision: 0,
    tuiPages: [],
    tuiSnapshots: new Map(),
    tuiSupported: true,
    webApplications: [],
    webPages: [],
    webSnapshots: new Map(),
    webSupported: true,
});
const orderExtensions = (
    records: readonly ExtensionPublicRuntimeRecord[],
): ExtensionPublicRuntimeRecord[] =>
    [...records].sort((left, right) => left.id.localeCompare(right.id));
const orderPages = <D extends { id: string; title: string }>(pages: readonly D[]): D[] =>
    [...pages].sort(
        (left, right) => left.title.localeCompare(right.title) || left.id.localeCompare(right.id),
    );
const pruneSnapshots = <S>(
    snapshots: ReadonlyMap<string, S>,
    pages: readonly { id: string }[],
): ReadonlyMap<string, S> => {
    const ids = new Set(pages.map((page) => page.id));
    const pruned = new Map<string, S>();
    for (const [id, snapshot] of snapshots) if (ids.has(id)) pruned.set(id, snapshot);
    return pruned;
};
