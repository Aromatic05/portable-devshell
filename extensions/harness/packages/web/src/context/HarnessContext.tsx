import {
    HarnessClient,
    type ClientState,
    type HarnessClientOptions,
    type OptimisticMessage,
    type ToastNotice as StoreToastNotice,
} from "@portable-devshell/harness-client-runtime";
import {
    createContext,
    useCallback,
    useContext,
    useEffect,
    useMemo,
    useRef,
    useSyncExternalStore,
    type ReactNode,
} from "react";

import { appendTokenToUrl, detectEndpointConfig, type EndpointConfig } from "../lib/endpoint.js";
import { setModuleLocale, translate } from "../lib/i18n.js";
import {
    applyDocumentTheme,
    resolveTheme,
    sendDesktopNotification,
    type ResolvedTheme,
} from "../lib/theme.js";

export type { OptimisticMessage };
export { useI18n } from "../lib/i18n.js";

export type SettingsTabId =
    "general" | "prompts" | "providers" | "memory" | "environments" | "projects";

export interface SettingsIntent {
    readonly tab?: SettingsTabId;
    readonly projectId?: string;
}

export interface NewThreadIntent {
    readonly mode?: "project" | "session";
    readonly parallel?: boolean;
    readonly projectId?: string;
}

export type ToastUndoAction =
    | (() => void | Promise<void>)
    | { readonly label?: string; readonly onUndo: () => void | Promise<void> };

export interface ToastNotice extends StoreToastNotice {
    readonly onUndo?: () => void;
}

interface HarnessClientContextValue {
    readonly client: HarnessClient;
    readonly endpoint: EndpointConfig;
    readonly notify: (
        text: string,
        tone?: ToastNotice["tone"],
        undoAction?: ToastUndoAction,
    ) => number;
    readonly dismissToast: (id: number) => void;
    readonly addOptimisticMessage: (threadId: string, text: string) => string;
    readonly removeOptimisticMessage: (threadId: string, id: string) => void;
    readonly openFileInSheet: (sessionId: string, filePath: string) => void;
    readonly clearRequestedFile: (sessionId: string) => void;
    readonly openSettings: (tab?: SettingsTabId, projectId?: string) => void;
    readonly openNewThread: (opts?: NewThreadIntent) => void;
}

interface HarnessUiContextValue {
    readonly resolvedTheme: ResolvedTheme;
    readonly toasts: readonly ToastNotice[];
    readonly optimisticByThread: Readonly<Record<string, readonly OptimisticMessage[]>>;
    readonly requestedFileBySession: Readonly<Record<string, string | undefined>>;
    readonly settingsIntent: SettingsIntent;
    readonly newThreadIntent: NewThreadIntent;
}

type HarnessContextValue = HarnessClientContextValue & HarnessUiContextValue;

const HarnessClientContext = createContext<HarnessClientContextValue | null>(null);
const HarnessUiContext = createContext<HarnessUiContextValue | null>(null);

export interface HarnessProviderProps {
    readonly children: ReactNode;
    readonly client?: HarnessClient;
    readonly clientOptions?: Partial<HarnessClientOptions>;
}

export function shallowEqual<T extends Record<string, unknown>>(a: T, b: T): boolean {
    if (Object.is(a, b)) return true;
    const keys = Object.keys(a);
    if (keys.length !== Object.keys(b).length) return false;
    for (const k of keys) if (!Object.is(a[k], b[k])) return false;
    return true;
}

function HarnessUiProvider({
    undoRef,
    children,
}: {
    readonly undoRef: { readonly current: Map<number, () => void> };
    readonly children: ReactNode;
}) {
    const slice = useHarnessSelector(
        (s) => ({
            theme: s.server.settings.theme,
            toasts: s.ui.toasts,
            optimisticByThread: s.ui.optimisticByThread,
            requestedFileBySession: s.ui.requestedFileBySession,
            settingsIntent: s.ui.settingsIntent as SettingsIntent,
            newThreadIntent: s.ui.newThreadIntent,
        }),
        shallowEqual,
    );

    const uiValue = useMemo<HarnessUiContextValue>(
        () => ({
            resolvedTheme: resolveTheme(slice.theme),
            toasts: slice.toasts.map((it) =>
                undoRef.current.has(it.id) ? { ...it, onUndo: undoRef.current.get(it.id)! } : it,
            ),
            optimisticByThread: slice.optimisticByThread,
            requestedFileBySession: slice.requestedFileBySession,
            settingsIntent: slice.settingsIntent,
            newThreadIntent: slice.newThreadIntent,
        }),
        [slice, undoRef],
    );

    return <HarnessUiContext.Provider value={uiValue}>{children}</HarnessUiContext.Provider>;
}

export function HarnessProvider({
    children,
    client: providedClient,
    clientOptions,
}: HarnessProviderProps) {
    const endpoint = useMemo(() => detectEndpointConfig(), []);
    const clientRef = useRef<HarnessClient | null>(providedClient ?? null);
    if (!clientRef.current) {
        const token = endpoint.token;
        clientRef.current = new HarnessClient({
            baseUrl: endpoint.baseUrl,
            basePath: endpoint.basePath,
            ...(token
                ? {
                      wsPath: `/rpc?token=${encodeURIComponent(token)}`,
                      fetchImpl: (input, init) => fetch(appendTokenToUrl(input, token), init),
                  }
                : {}),
            ...clientOptions,
        });
    }
    const client = clientRef.current;
    const toastSeqRef = useRef(0);
    const timersRef = useRef(new Map<number, number>());
    const undoRef = useRef(new Map<number, () => void>());

    useEffect(() => {
        if (providedClient) return;
        client.connect();
        return () => client.disconnect("unmount");
    }, [client, providedClient]);

    useEffect(() => {
        const timers = timersRef.current;
        const undos = undoRef.current;
        return () => {
            timers.forEach((t) => window.clearTimeout(t));
            timers.clear();
            undos.clear();
        };
    }, []);

    useEffect(() => {
        let prevLocale: string | undefined;
        let prevTheme: ClientState["server"]["settings"]["theme"] | undefined;
        let prevThreadsObj: ClientState["server"]["threads"] | undefined;
        let prevPendObj: ClientState["server"]["pendingInteractions"] | undefined;
        let prevRun = new Set<string>();
        let prevPend = new Set<string>();
        let mqCleanup: (() => void) | undefined;

        const sync = (isInit: boolean) => {
            const s = client.store.getState();
            const { locale, theme, desktopNotifications: on } = s.server.settings;
            if (locale !== prevLocale) {
                prevLocale = locale;
                setModuleLocale(locale);
            }
            if (theme !== prevTheme) {
                prevTheme = theme;
                mqCleanup?.();
                mqCleanup = undefined;
                applyDocumentTheme(resolveTheme(theme));
                if (theme === "system" && typeof window !== "undefined") {
                    const mq = window.matchMedia("(prefers-color-scheme: light)");
                    const onChange = () => applyDocumentTheme(resolveTheme("system"));
                    mq.addEventListener("change", onChange);
                    mqCleanup = () => mq.removeEventListener("change", onChange);
                }
            }
            if (s.server.threads !== prevThreadsObj) {
                prevThreadsObj = s.server.threads;
                const runNow = new Set(
                    Object.values(s.server.threads)
                        .filter((th) => th.status === "running")
                        .map((th) => th.id),
                );
                if (!isInit) {
                    for (const tid of prevRun) {
                        if (runNow.has(tid)) continue;
                        const th = s.server.threads[tid];
                        const sess = th ? s.server.sessions[th.sessionId] : undefined;
                        if (th?.role === "main" && sess) {
                            sendDesktopNotification(
                                translate(locale, "Completed: {title}", {
                                    title: sess.title || translate(locale, "DevShell Harness"),
                                }),
                                translate(locale, "Agent turn finished."),
                                on,
                            );
                        }
                    }
                }
                prevRun = runNow;
            }
            if (s.server.pendingInteractions !== prevPendObj) {
                prevPendObj = s.server.pendingInteractions;
                const pendNow = new Set(Object.keys(s.server.pendingInteractions));
                if (!isInit) {
                    for (const iid of pendNow) {
                        if (prevPend.has(iid)) continue;
                        const it = s.server.pendingInteractions[iid];
                        if (it) {
                            sendDesktopNotification(
                                translate(
                                    locale,
                                    it.kind === "approval" ? "Approval required" : "Agent question",
                                ),
                                it.title || it.toolName || "",
                                on,
                            );
                        }
                    }
                }
                prevPend = pendNow;
            }
        };

        sync(true);
        const unsub = client.store.subscribe(() => sync(false));
        return () => {
            unsub();
            mqCleanup?.();
        };
    }, [client]);

    const clientValue = useMemo<HarnessClientContextValue>(() => {
        const dismissToast = (id: number) => {
            const timer = timersRef.current.get(id);
            if (timer !== undefined) window.clearTimeout(timer);
            timersRef.current.delete(id);
            undoRef.current.delete(id);
            client.dismissToast(id);
        };
        const notify = (
            text: string,
            tone: ToastNotice["tone"] = "info",
            undoAction?: ToastUndoAction,
        ): number => {
            const id = ++toastSeqRef.current;
            const undoFn = typeof undoAction === "function" ? undoAction : undoAction?.onUndo;
            const undoLabel =
                typeof undoAction === "object" && undoAction?.label ? undoAction.label : undefined;
            if (undoFn) {
                undoRef.current.set(id, () => {
                    dismissToast(id);
                    void undoFn();
                });
            }
            client.pushToast({ id, text, tone, ...(undoLabel ? { undoLabel } : {}) });
            timersRef.current.set(
                id,
                window.setTimeout(() => dismissToast(id), undoFn ? 5500 : 3600),
            );
            return id;
        };
        return {
            client,
            endpoint,
            notify,
            dismissToast,
            addOptimisticMessage: (threadId: string, text: string) =>
                client.addOptimisticMessage(threadId, text).id,
            removeOptimisticMessage: (threadId: string, id: string) =>
                client.removeOptimisticMessage(threadId, id),
            openFileInSheet: (sessionId: string, filePath: string) => {
                client.setRequestedFile(sessionId, filePath);
                client.openSheetPanel(sessionId, "files");
            },
            clearRequestedFile: (sessionId: string) =>
                client.setRequestedFile(sessionId, undefined),
            openSettings: (tab?: SettingsTabId, projectId?: string) => {
                client.setSettingsIntent({
                    ...(tab ? { tab } : {}),
                    ...(projectId ? { projectId } : {}),
                });
                client.setOverlay("settings");
            },
            openNewThread: (opts?: NewThreadIntent) => {
                if (opts?.mode === "session" && !opts.parallel) {
                    client.setNewThreadIntent(opts.projectId ? { projectId: opts.projectId } : {});
                    client.setOverlay("none");
                    client.navigate({ view: "chat" });
                    return;
                }
                client.setNewThreadIntent(opts ?? {});
                client.setOverlay("new_thread");
            },
        };
    }, [client, endpoint]);

    return (
        <HarnessClientContext.Provider value={clientValue}>
            <HarnessUiProvider undoRef={undoRef}>{children}</HarnessUiProvider>
        </HarnessClientContext.Provider>
    );
}

export function useHarnessClient(): HarnessClientContextValue {
    const ctx = useContext(HarnessClientContext);
    if (!ctx) throw new Error("useHarnessClient must be used inside HarnessProvider");
    return ctx;
}

export function useHarness(): HarnessContextValue {
    const clientCtx = useHarnessClient();
    const uiCtx = useContext(HarnessUiContext);
    if (!uiCtx) throw new Error("useHarness must be used inside HarnessProvider");
    return useMemo(() => ({ ...clientCtx, ...uiCtx }), [clientCtx, uiCtx]);
}

export function useHarnessSelector<T>(
    selector: (s: ClientState) => T,
    eq: (a: T, b: T) => boolean = Object.is,
): T {
    const { client } = useHarnessClient();
    const selectorRef = useRef(selector);
    const eqRef = useRef(eq);
    selectorRef.current = selector;
    eqRef.current = eq;
    const cacheRef = useRef<{
        has: boolean;
        state?: ClientState;
        selector?: (s: ClientState) => T;
        value?: T;
    }>({ has: false });

    const getSnapshot = useCallback((): T => {
        const nextState = client.store.getState();
        const cache = cacheRef.current;
        if (cache.has && cache.state === nextState && cache.selector === selectorRef.current) {
            return cache.value as T;
        }
        const nextValue = selectorRef.current(nextState);
        if (cache.has && eqRef.current(cache.value as T, nextValue)) {
            cache.state = nextState;
            cache.selector = selectorRef.current;
            return cache.value as T;
        }
        cache.has = true;
        cache.state = nextState;
        cache.selector = selectorRef.current;
        cache.value = nextValue;
        return nextValue;
    }, [client]);

    return useSyncExternalStore(client.store.subscribe, getSnapshot, getSnapshot);
}

export function useHarnessState(): ClientState {
    const { client } = useHarnessClient();
    return useSyncExternalStore(client.store.subscribe, client.store.getState);
}

export function useRunAction(): <T>(
    fn: () => Promise<T>,
    successMsg?: string,
) => Promise<T | undefined> {
    const { notify } = useHarnessClient();
    return useCallback(
        async <T,>(fn: () => Promise<T>, successMsg?: string): Promise<T | undefined> => {
            try {
                const res = await fn();
                if (successMsg) notify(successMsg, "success");
                return res;
            } catch (err) {
                notify(err instanceof Error ? err.message : String(err), "error");
                return undefined;
            }
        },
        [notify],
    );
}
