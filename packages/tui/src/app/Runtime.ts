import { PassThrough } from "node:stream";
import type { ReadStream, WriteStream } from "node:tty";

import React from "react";
import { render, type Instance as InkInstance } from "ink";

import {
    createTuiDomainSession,
    type TuiDomainSession,
} from "./control/Client.js";
import { TuiCommandDispatcher } from "../interaction/command/Dispatch.js";
import { TuiControlSession } from "./control/Session.js";
import { TuiFocusManager } from "../interaction/focus/Manager.js";
import { TuiKeyDispatcher } from "../interaction/Input.js";
import { TuiRenderScheduler, type TuiRenderSource } from "./Render.js";
import { buildFocusGraphForState } from "../view/shell/Router.js";
import { TuiAppStore } from "../state/store/App.js";
import { topTuiOverlay } from "../state/Overlay.js";
import {
    createTuiViewProjection,
    selectErrorMessage,
} from "../view/projection/View.js";
import { TuiDomainReader } from "./control/Reader.js";
import type { TuiInteractionProjection } from "../interaction/Projection.js";
import type { TuiTerminalTab } from "../state/route/Model.js";
import {
    currentTuiRoute,
    tuiRouteContextKey,
} from "../state/route/State.js";
import { TuiApp } from "../view/shell/App.js";
import type { TuiAppKey } from "../view/shell/App.js";
import {
    buildTuiHitRegions,
    buildTuiTextDetailImageRegion,
    hitTargetAt,
    tuiScreenSelectionColumnBounds,
    type TuiHitTarget,
} from "../view/projection/HitRegion.js";
import { tuiSidebarSectionAt } from "../view/projection/Sidebar.js";
import { tuiBlockHeight, tuiMainLayoutMetrics } from "../view/shell/Layout.js";
import { TuiRuntimeOperations } from "./Operations.js";
import { TuiRouteDataLoader } from "./control/Route.js";
import { TuiRouteLifecycleController } from "./control/Route.js";
import {
    detectTerminalGraphicsSupport,
    type TuiTerminalGraphicsMode,
} from "../terminal/graphics/Renderer.js";
import {
    detectTerminalImageSupport,
    renderTerminalImageFrame,
    terminalImageClearSequence,
    type TuiTerminalImageSupport,
} from "../terminal/graphics/Image.js";
import { projectTuiTerminalInputFrame } from "../terminal/Input.js";
import { TuiControlTerminalPtyFactory } from "../terminal/control/Pty.js";
import { TuiTerminalSession } from "../terminal/emulation/Session.js";
import { TuiSharedTerminalList } from "../terminal/SharedList.js";
import { TuiTerminalController } from "../terminal/Controller.js";
import {
    createTuiScreenCaptureStdout,
    TuiScreenTextSelection,
} from "../interaction/selection/Screen.js";
import { TuiInputFramer, type TuiInputFrame } from "../interaction/Framer.js";
import { TuiViewport } from "./Render.js";

const APPLICATION_ESCAPE_TIMEOUT_MS = 25;
const TERMINAL_ESCAPE_TIMEOUT_MS = 100;

export interface TuiRuntimeOptions {
    controlToken?: string;
    controlUrl?: string;
    environment?: NodeJS.ProcessEnv;
    stdin?: ReadStream;
    stdout?: WriteStream;
    xdgRuntimeDir?: string;
}

export interface TuiRuntimeDependencies {
    domains?: TuiDomainSession;
    graphicsMode?: TuiTerminalGraphicsMode;
    inkDebug?: boolean;
    terminal?: TuiTerminalSession;
}

export class TuiRuntime {
    readonly commandDispatcher: TuiCommandDispatcher;
    readonly focusManager: TuiFocusManager;
    readonly keyDispatcher: TuiKeyDispatcher;
    readonly routeLifecycle: TuiRouteLifecycleController;
    readonly scheduler: TuiRenderScheduler;
    readonly selection: TuiScreenTextSelection;
    readonly session: TuiControlSession;
    readonly domains: TuiDomainSession;
    readonly reader: TuiDomainReader;
    readonly projection: TuiInteractionProjection;
    readonly store: TuiAppStore;
    readonly terminal: TuiTerminalSession;
    readonly sharedTerminals: TuiSharedTerminalList;
    readonly viewport: TuiViewport;
    readonly #alternateScreen: AlternateScreen;
    readonly #inkDebug: boolean;
    readonly #inkStdin: ReadStream;
    readonly #operations: TuiRuntimeOperations;
    readonly #stdin: ReadStream;
    readonly #storeUnsubscribe: () => void;
    readonly #stdout: WriteStream;
    readonly #terminalImageSupport: TuiTerminalImageSupport;
    readonly #inputFramer = new TuiInputFramer();
    readonly #controlTerminalPty?: TuiControlTerminalPtyFactory;
    readonly #terminalController: TuiTerminalController;
    #inputDeliveryQueue: Promise<void> = Promise.resolve();
    #inputEscapeTimer?: ReturnType<typeof setTimeout>;
    #cursorBlinkTimer?: ReturnType<typeof setInterval>;
    #ink?: InkInstance;
    #inputStarted = false;
    #inputQueue: Promise<void> = Promise.resolve();
    #screenMouseGesture?: {
        anchor: { x: number; y: number };
        selecting: boolean;
        target?: TuiHitTarget;
    };
    #stopped = false;
    #reconcilingFocus = false;

    constructor(
        options: TuiRuntimeOptions = {},
        dependencies: TuiRuntimeDependencies = {},
    ) {
        this.#stdin = options.stdin ?? process.stdin;
        const stdout = options.stdout ?? process.stdout;
        this.viewport = new TuiViewport({
            columns: stdout.columns ?? 120,
            rows: stdout.rows ?? 40,
        });
        this.selection = new TuiScreenTextSelection({
            columns: this.viewport.getSnapshot().columns,
            rows: this.viewport.getSnapshot().rows,
        });
        this.#stdout = createTuiScreenCaptureStdout(stdout, this.selection);
        this.#stdout.on("resize", this.#handleHostResize);
        this.#inkDebug = dependencies.inkDebug ?? false;
        const terminalGraphicsSupport = detectTerminalGraphicsSupport(
            process.env,
            dependencies.graphicsMode,
        );
        this.#terminalImageSupport = detectTerminalImageSupport(
            process.env,
            dependencies.graphicsMode,
        );
        this.#inkStdin = createInkStdin(this.#stdin);
        this.#alternateScreen = new AlternateScreen(this.#stdout);

        const domains =
            dependencies.domains ??
            createTuiDomainSession({
                ...(options.controlToken === undefined
                    ? {}
                    : { controlToken: options.controlToken }),
                ...(options.controlUrl === undefined
                    ? {}
                    : { controlUrl: options.controlUrl }),
                ...(options.environment === undefined
                    ? {}
                    : { environment: options.environment }),
                xdgRuntimeDir: options.xdgRuntimeDir,
            });
        this.domains = domains;
        // Reader subscriptions can attach before the scheduler is constructed.
        // eslint-disable-next-line prefer-const
        let scheduler: TuiRenderScheduler | undefined;
        const pending = new Set<{
            detach?: () => void;
            detached: boolean;
            source: TuiRenderSource;
        }>();
        this.reader = new TuiDomainReader(domains, (source) => {
            const binding: {
                detach?: () => void;
                detached: boolean;
                source: TuiRenderSource;
            } = { detached: false, source };
            if (scheduler === undefined) pending.add(binding);
            else binding.detach = scheduler.attach(source);
            return () => {
                binding.detached = true;
                pending.delete(binding);
                binding.detach?.();
            };
        });
        this.store = new TuiAppStore({ domains: this.reader });
        scheduler = new TuiRenderScheduler(this.store);
        this.scheduler = scheduler;
        for (const binding of pending) {
            pending.delete(binding);
            if (!binding.detached)
                binding.detach = scheduler.attach(binding.source);
        }
        this.projection = createTuiViewProjection(this.reader);
        this.focusManager = new TuiFocusManager(this.store, {
            boxIdForLine: (lineId) =>
                this.projection
                    .selectMainScreenModel(this.store.getState())
                    .boxes.find((box) =>
                        box.expandedLines.some((line) => line.id === lineId),
                    )?.id,
            currentPage: () => this.store.getState().ui.selectedPage,
            expandedKeyFor: (boxId) =>
                this.projection
                    .selectMainScreenModel(this.store.getState())
                    .boxes.find((box) => box.id === boxId)?.expandedKey,
            graphFor: (page, mode) =>
                buildFocusGraphForState(
                    {
                        ...this.store.getState(),
                        interaction: {
                            ...this.store.getState().interaction,
                            focusScope: mode,
                        },
                        ui: {
                            ...this.store.getState().ui,
                            selectedPage: page,
                        },
                    },
                    this.reader,
                ),
            mode: () => this.store.getState().interaction.focusScope,
        });
        this.keyDispatcher = new TuiKeyDispatcher();
        if (dependencies.terminal === undefined) {
            const domainEndpoint =
                "endpoint" in domains ? domains.endpoint : undefined;
            const domainPeerManager =
                "peerManager" in domains ? domains.peerManager : undefined;
            this.#controlTerminalPty = new TuiControlTerminalPtyFactory({
                client: (instance) => domains.terminalTransport(instance),
                direct: {
                    ...(domainEndpoint === undefined ||
                    domainPeerManager === undefined
                        ? {}
                        : {
                              endpoint: domainEndpoint,
                              peerManager: domainPeerManager,
                              ...("resolveTerminalPeerScope" in domains &&
                              typeof domains.resolveTerminalPeerScope ===
                                  "function"
                                  ? {
                                        resolveTerminalScope: (
                                            input: {
                                                readonly targetHost: string;
                                                readonly terminalId: string;
                                                readonly generation: number;
                                                readonly takeover?: boolean;
                                            },
                                            signal?: AbortSignal,
                                        ) =>
                                            domains.resolveTerminalPeerScope(
                                                input,
                                                signal,
                                            ),
                                    }
                                  : {}),
                              targetHostForInstance: (instance: string) =>
                                  `${instance}-worker`,
                          }),
                    stunServers: () =>
                        domains.config.state.view?.network
                            ?.stunServers ?? [],
                },
                workspaceForInstance: (instance) =>
                    this.#requireInstanceHome(instance),
            });
            this.terminal = new TuiTerminalSession({
                ptyFactory: this.#controlTerminalPty.create(),
            });
        } else {
            this.terminal = dependencies.terminal;
        }
        this.session = new TuiControlSession({
            domains,
            store: this.store,
        });
        const operationClients = {
            artifact: domains.artifactTransport,
            config: domains.configTransport,
            instance: domains.instanceTransport,
            reverse: domains.reverse,
            server: domains.serverTransport,
            task: (instance: string) => domains.taskTransport(instance),
            tool: (instance: string) => domains.toolTransport(instance),
        };
        this.#operations = new TuiRuntimeOperations({
            clients: operationClients,
            domains,
            reconnect: async () => await this.session.reconnect(),
            store: this.store,
        });
        this.sharedTerminals = new TuiSharedTerminalList({
            kill: (instance, identity) =>
                domains.terminalTransport(instance).kill(identity),
            list: (instance) => domains.terminalTransport(instance).list(),
            open: (instance, input) =>
                domains.terminalTransport(instance).open({
                    ...input,
                    workspace: this.#resolveSharedTerminalWorkspace(instance),
                }),
        });
        this.#terminalController = new TuiTerminalController({
            columns: () => this.columns,
            graphicsSupport: terminalGraphicsSupport,
            rows: () => this.rows,
            domains,
            setSharedControl: async (instance, terminalId, takeover) => {
                if (this.#controlTerminalPty === undefined) {
                    throw new Error("Control terminal transport is unavailable.");
                }
                await this.#controlTerminalPty.setControl(
                    instance,
                    terminalId,
                    takeover,
                );
            },
            stdout: this.#stdout,
            store: this.store,
            terminal: this.terminal,
            sharedTerminals: this.sharedTerminals,
            copyText: (text) => this.#copyText(text),
            enqueueInput: (operation) => {
                void this.#enqueueInput(operation);
            },
            handleAppMouse: async (event) => await this.#handleMouse(event),
            writeAppInput: (data) => {
                this.#inkStdin.write(data);
            },
        });
        const routeDataLoader = new TuiRouteDataLoader({
            domains,
            store: this.store,
        });
        this.routeLifecycle = new TuiRouteLifecycleController({
            onEnter: async (context) => await routeDataLoader.enter(context),
            onError: ({ route }, error) => {
                this.store.setScreenStatus(
                    route.page,
                    `Route load failed: ${readErrorMessage(error)}`,
                );
            },
            store: this.store,
        });
        this.commandDispatcher = new TuiCommandDispatcher({
            focusManager: this.focusManager,
            mainBoxInnerColumns: () =>
                tuiMainLayoutMetrics(this.columns, this.rows).boxInnerWidth,
            mainContentColumns: () =>
                tuiMainLayoutMetrics(this.columns, this.rows).contentWidth,
            mainViewportRows: () => {
                const geometry = tuiMainLayoutMetrics(this.columns, this.rows);
                const state = this.store.getState();
                return Math.max(
                    0,
                    geometry.contentHeight -
                        tuiBlockHeight(selectErrorMessage(state)) -
                        (state.connection.status === "connecting" ? 1 : 0),
                );
            },
            onApprovalDecision: async (instance, approvalId, decision) => {
                await this.#operations.decideApproval(
                    instance,
                    approvalId,
                    decision,
                );
            },
            onArtifactCancelTransfer: async (transferId) => {
                await this.#operations.cancelArtifactTransfer(transferId);
            },
            onArtifactRevokeShare: async (shareId) => {
                await this.#operations.revokeArtifactShare(shareId);
            },
            onArtifactViewImage: async (instance, input) => {
                if ("imageRef" in input) {
                    const stored = await domains.artifactTransport.readImage(
                        input.imageRef,
                    );
                    return {
                        ...stored,
                        name: input.name,
                        source: input.source,
                    };
                }
                if ("path" in input) {
                    return await domains.artifactTransport.viewImage(instance, {
                        ...(input.instance === undefined
                            ? {}
                            : { instance: input.instance }),
                        path: input.path,
                        workspace:
                            input.workspace ??
                            this.#requireInstanceHome(
                                input.instance ?? instance,
                            ),
                    });
                }
                return await domains.artifactTransport.viewImage(
                    instance,
                    input,
                );
            },
            onContextMessage: async (instance, ctxId, text) => {
                await this.#operations.queueContextMessage(
                    instance,
                    ctxId,
                    text,
                );
            },
            onContextDisable: async (instance, ctxId) => {
                await this.#operations.disableContext(instance, ctxId);
            },
            onContextRenew: async (instance, ctxId) => {
                await this.#operations.renewContext(instance, ctxId);
            },
            onContextSecrets: async (_instance, ctxId) => {
                const secrets = await this.#operations.listContextSecrets(ctxId);
                const lines =
                    secrets.length === 0
                        ? ["No secrets stored in this Context."]
                        : secrets.map(
                              (entry) =>
                                  `- ${entry.key} (${entry.bytes} bytes, source=${entry.source}${entry.once ? ", once" : ""}${entry.expiresAtMs === undefined ? "" : `, expires=${new Date(entry.expiresAtMs).toISOString()}`})`,
                          );
                lines.push(
                    "",
                    "Add via CLI:",
                    `  pbpaste | devshell secret set <KEY> --ctx ${ctxId}`,
                    `  devshell secret set <KEY> --file <path> --ctx ${ctxId}`,
                    "Delete via CLI:",
                    `  devshell secret delete <KEY> --ctx ${ctxId}`,
                );
                return lines.join("\n");
            },
            onMessagePreferencesUpdate: async (patch) => {
                await domains.messagePreferences.update(patch);
            },
            onOpenTerminal: async (instance) => {
                await domains.instances.refresh();
                this.store.setSelectedInstance(instance);
                this.store.setSelectedPage("terminal");
                this.store.setFocusScope("terminal");
                await this.#terminalController.syncSession();
            },
            onTerminalKill: async (instance) => {
                const killed = await this.#controlTerminalPty?.kill(instance);
                if (killed === undefined) {
                    throw new Error(
                        `No running persistent terminal is available for ${instance}.`,
                    );
                }
            },
            onControlRestart: async () => {
                await this.#operations.restartControl();
            },
            onCreateInstance: async (draft) => {
                return await this.#operations.createInstance(draft);
            },
            onCreateReverseCode: async (instance) => {
                return await this.#operations.createReverseCode(instance);
            },
            onRevokeReverseToken: async (instance) => {
                await this.#operations.revokeReverseToken(instance);
            },
            onListReverseInvites: async () => {
                return await this.#operations.listReverseInvites();
            },
            onCreateReverseInvite: async (input) => {
                return await this.#operations.createReverseInvite(input);
            },
            onRevokeReverseInvite: async (inviteId) => {
                return await this.#operations.revokeReverseInvite(inviteId);
            },
            onGetReverseMigrationStatus: async () => {
                return await this.#operations.getReverseMigrationStatus();
            },
            onStartReverseMigration: async (input) => {
                return await this.#operations.startReverseMigration(input);
            },
            onCancelReverseMigration: async (migrationId) => {
                return await this.#operations.cancelReverseMigration(migrationId);
            },
            onGetInstanceCreateSchema: async () => {
                return await this.#operations.getInstanceCreateSchema();
            },
            onInstanceAction: async (action, instance) => {
                await this.#operations.runInstanceAction(action, instance);
            },
            onConfigUpdate: async (request) => {
                return await this.#operations.updateConfig(request);
            },
            onInstanceDangerAction: async (_action, instance) => {
                await this.#operations.deleteInstance(instance);
            },
            onExtensionManage: async (action, extensionId) => {
                switch (action) {
                    case "enable":
                        await domains.extension.enable(extensionId);
                        return;
                    case "disable":
                        await domains.extension.disable(extensionId);
                        return;
                    case "reload":
                        await domains.extension.reload(extensionId);
                        return;
                    case "remove":
                        await domains.extension.remove(extensionId, false);
                        return;
                    case "purge":
                        await domains.extension.remove(extensionId, true);
                        return;
                    case "install": {
                        const result =
                            await domains.extension.installFromCatalog(
                                extensionId as import("@portable-devshell/shared").OfficialExtensionId,
                            );
                        const runtime = result.runtimeInstall;
                        if (runtime?.status === "skipped") {
                            return `Installed "${extensionId}", but runtime was skipped (${runtime.reason ?? "unknown error"}). ${runtime.hint ?? ""}`.trim();
                        }
                        if (runtime?.status === "on-demand") {
                            return `Installed "${extensionId}". ${runtime.hint ?? ""}`.trim();
                        }
                        if (runtime?.status === "installed") {
                            return `Installed "${extensionId}" and its runtime.`;
                        }
                        return;
                    }
                }
            },
            onExtensionPageAction: async (pageId, actionId, itemId) => {
                await domains.extension.tuiAction(pageId, actionId, itemId);
            },
            onInstanceEnabledChange: async (instance, enabled) => {
                await this.#operations.setInstanceEnabled(instance, enabled);
            },
            onOAuthApprovalDecision: async (approvalId, decision) => {
                await this.#operations.decideOAuthApproval(
                    approvalId,
                    decision,
                );
            },
            onPageReload: async (page, instance) => {
                if (page === "terminal") {
                    this.#terminalController.invalidate();
                    await this.#terminalController.syncSession();
                    return;
                }
                if (page === "extensions") {
                    const route = currentTuiRoute(this.store.getState());
                    if (route.page === "extensions" && route.view === "page")
                        await domains.extension.readTuiPage(route.pageId);
                    else await domains.extension.refreshCatalogs();
                    return;
                }
                await this.#operations.reloadPage(page, instance);
            },
            onAuditLoadOlder: async (instance, ctxId) =>
                await domains.toolCalls.loadOlderContext(instance, ctxId),
            onMessageLoadOlder: async (instance, ctxId) =>
                await domains.messageHistory.loadOlderContext(instance, ctxId),
            onQuit: async () => {
                await this.stop();
            },
            onRedraw: () => {
                this.redraw();
            },
            onToolCall: async (instance, toolName, input) => {
                return await this.#operations.callTool(
                    instance,
                    toolName,
                    input,
                );
            },
            onToolCallDetail: async (instance, callId) => {
                return (
                    await domains.toolCalls.readDetail(instance, callId)
                )[0];
            },
            onValidateConfigDraft: async (draft) => {
                await this.#operations.validateConfigDraft(draft);
            },
            projection: this.projection,
            onValidateInstanceCreateDraft: async (draft) => {
                return await this.#operations.validateInstanceCreateDraft(
                    draft,
                );
            },
            store: this.store,
        });
        this.#storeUnsubscribe = this.store.subscribe(() => {
            const scope = this.store.getState().interaction.focusScope;
            const reconcile =
                scope === "mainBoxes" ||
                scope === "boxDetail" ||
                scope === "form" ||
                scope === "wizard";
            if (reconcile && !this.#reconcilingFocus) {
                this.#reconcilingFocus = true;
                try {
                    this.focusManager.syncPanel(
                        this.store.getState().ui.selectedPage,
                        this.store.getState().interaction.focusScope,
                    );
                } finally {
                    this.#reconcilingFocus = false;
                }
            }
            this.#terminalController.syncSharedTerminals();
            this.#terminalController.syncFocus();
            void this.#terminalController.syncSession();
        });
        this.focusManager.syncPanel(
            this.store.getState().ui.selectedPage,
            this.store.getState().interaction.focusScope,
        );
    }

    async run(): Promise<void> {
        this.store.setSelectedPage("overview");
        this.#alternateScreen.enter();
        this.#startInput();
        this.#startCursorBlink();
        this.#mountInk();
        await this.session.start();
        // Startup already loads the default Overview, but input may navigate
        // elsewhere while the remaining Control domains are still hydrating.
        // That route must receive its first load instead of being skipped.
        this.routeLifecycle.start(
            this.store.getState().ui.selectedPage === "overview" &&
                this.store.getState().ui.selectedInstance === undefined,
        );

        while (!this.#stopped) {
            const ink = this.#ink;
            if (ink === undefined) {
                break;
            }
            await ink.waitUntilExit();
            if (this.#stopped) {
                break;
            }
            break;
        }
        await this.stop();
    }

    async reconnect(): Promise<void> {
        await this.session.reconnect();
    }

    get columns(): number {
        return this.viewport.getSnapshot().columns;
    }

    get rows(): number {
        return this.viewport.getSnapshot().rows;
    }

    handleInput(input: string, key: TuiAppKey): Promise<void> {
        return this.#enqueueInput(async () => {
            this.selection.clearSelection();
            const intents = this.keyDispatcher.dispatch(
                this.store.getState().interaction.focusScope,
                { input, key },
            );
            await this.commandDispatcher.dispatchMany(intents);
        });
    }
    async openTerminal(
        instance: string | undefined,
        columns: number,
        rows: number,
    ): Promise<void> {
        await this.#terminalController.open(instance, columns, rows);
    }
    selectTerminalTab(tab: TuiTerminalTab): void {
        this.#terminalController.selectTab(tab);
    }

    subscribeTerminalLinkMode(listener: () => void): () => void {
        return (
            this.#controlTerminalPty?.subscribeLinkMode(listener) ??
            (() => undefined)
        );
    }

    terminalLinkMode(instance?: string): "relay" | "direct" | undefined {
        if (instance === undefined) return undefined;
        return this.#controlTerminalPty?.linkMode(instance);
    }

    async stop(): Promise<void> {
        if (this.#stopped) {
            return;
        }
        this.#stopped = true;
        this.#clearInputEscapeTimer();
        this.#stopCursorBlink();
        this.renderTextDetailImage(false);
        this.renderTerminalGraphics(false);
        this.#storeUnsubscribe();
        this.routeLifecycle.stop();
        this.terminal.dispose();
        this.sharedTerminals.dispose();
        this.reader.dispose();
        await this.session.stop();
        this.scheduler.dispose();
        this.#ink?.unmount();
        this.#ink = undefined;
        this.#stopInput();
        this.#stdout.off("resize", this.#handleHostResize);
        this.#alternateScreen.exit();
        this.selection.dispose();
    }

    #handleHostResize = (): void => {
        const columns = this.#stdout.columns ?? 120;
        const rows = this.#stdout.rows ?? 40;
        if (!this.viewport.resize(columns, rows)) return;
        this.selection.resize(columns, rows);
        void this.#terminalController.syncSession();
    };

    redraw(): void {
        this.#stdout.write("\u001B[2J\u001B[H");
        queueMicrotask(() => {
            this.renderTextDetailImage(true);
            this.renderTerminalGraphics(true);
        });
    }

    renderTextDetailImage(visible: boolean): void {
        const detail = topTuiOverlay(
            this.store.getState().interaction.overlays,
        );
        if (
            !visible ||
            detail?.kind !== "text-detail" ||
            detail.image === undefined
        ) {
            const clear = terminalImageClearSequence(
                this.#terminalImageSupport,
            );
            if (clear.length > 0) {
                this.#stdout.write(clear);
            }
            return;
        }

        const region = buildTuiTextDetailImageRegion(this.store.getState(), {
            columns: this.columns,
            rows: this.rows,
        });
        if (region === undefined) {
            return;
        }
        const frame = renderTerminalImageFrame({
            image: detail.image,
            region,
            support: this.#terminalImageSupport,
        });
        if (frame.protocol === "none" && frame.reason !== undefined) {
            const { image: _image, ...textDetail } = detail;
            this.store.replaceTopOverlay({
                ...textDetail,
                body: `${detail.body}\n\nImage preview unavailable: ${frame.reason}`,
            });
            return;
        }
        if (frame.sequence.length > 0) {
            this.#stdout.write(frame.sequence);
        }
    }
    renderTerminalGraphics(visible: boolean): void {
        this.#terminalController.renderGraphics(visible);
    }

    #startCursorBlink(): void {
        this.#cursorBlinkTimer = setInterval(() => {
            const editor = this.store.getState().interaction.editor;
            if (editor?.editing === true && editor.kind !== "comment") {
                this.store.bumpRedrawNonce();
            }
        }, 500);
    }

    #stopCursorBlink(): void {
        if (this.#cursorBlinkTimer === undefined) {
            return;
        }
        clearInterval(this.#cursorBlinkTimer);
        this.#cursorBlinkTimer = undefined;
    }

    #mountInk(): void {
        this.#ink = render(React.createElement(TuiApp, { runtime: this }), {
            debug: this.#inkDebug,
            exitOnCtrlC: false,
            stdin: this.#inkStdin,
            stdout: this.#stdout,
        });
    }

    #startInput(): void {
        if (this.#inputStarted) {
            return;
        }
        this.#inputStarted = true;
        this.#stdin.on("data", this.#forwardInput);
    }

    #stopInput(): void {
        if (!this.#inputStarted) {
            return;
        }
        this.#inputStarted = false;
        this.#stdin.off("data", this.#forwardInput);
    }

    #forwardInput = (chunk: string | Buffer): void => {
        if (this.#ink === undefined) {
            return;
        }
        this.#clearInputEscapeTimer();
        this.#dispatchInputFrames(this.#inputFramer.push(chunk));
        if (!this.#inputFramer.hasPendingEscape()) return;
        const timeoutMs = this.#terminalOwnsInput()
            ? TERMINAL_ESCAPE_TIMEOUT_MS
            : APPLICATION_ESCAPE_TIMEOUT_MS;
        this.#inputEscapeTimer = setTimeout(() => {
            this.#inputEscapeTimer = undefined;
            this.#dispatchInputFrames(this.#inputFramer.flushPendingEscape());
        }, timeoutMs);
    };

    #dispatchInputFrames(frames: readonly TuiInputFrame[]): void {
        const delivery = this.#inputDeliveryQueue.then(async () => {
            for (let index = 0; index < frames.length; index += 1) {
                if (this.#ink === undefined) return;
                const frame = frames[index]!;
                if (this.#terminalOwnsInput()) {
                    const action = projectTuiTerminalInputFrame(frame);
                    if (action.type === "data" && action.data !== "\u001B") {
                        let data = action.data;
                        while (index + 1 < frames.length) {
                            const next = projectTuiTerminalInputFrame(
                                frames[index + 1]!,
                            );
                            if (
                                next.type !== "data" ||
                                next.data === "\u001B"
                            ) {
                                break;
                            }
                            data += next.data;
                            index += 1;
                        }
                        this.#terminalController.dispatchInputActions([
                            { data, type: "data" },
                        ]);
                    } else {
                        this.#terminalController.dispatchInputActions([action]);
                    }
                    await this.#inputQueue;
                    continue;
                }
                if (frame.type === "mouse") {
                    await this.#enqueueInput(
                        async () => await this.#handleMouse(frame),
                    );
                    continue;
                }
                if (frame.type === "paste") {
                    await this.#enqueueInput(async () => {
                        this.selection.clearSelection();
                        await this.commandDispatcher.dispatchMany(
                            this.keyDispatcher.dispatch(
                                this.store.getState().interaction.focusScope,
                                { input: frame.data, key: {}, paste: true },
                            ),
                        );
                    });
                    continue;
                }
                // Ink otherwise reports both terminal erase (DEL) and CSI 3~ as Delete.
                this.#inkStdin.write(frame.data === "\x7f" ? "\b" : frame.data);
                await new Promise<void>((resolve) => setImmediate(resolve));
                await this.#inputQueue;
            }
        });
        this.#inputDeliveryQueue = delivery.catch(() => undefined);
    }
    #terminalOwnsInput(): boolean {
        return this.#terminalController.ownsInput();
    }

    #enqueueInput(operation: () => Promise<void> | void): Promise<void> {
        const handled = this.#inputQueue.then(async () => await operation());
        this.#inputQueue = handled.catch(() => undefined);
        return handled;
    }

    #clearInputEscapeTimer(): void {
        if (this.#inputEscapeTimer !== undefined) {
            clearTimeout(this.#inputEscapeTimer);
            this.#inputEscapeTimer = undefined;
        }
    }

    #resolveSharedTerminalWorkspace(instance: string): string {
        const activeContexts = this.domains.context.state.contexts.filter(
            (context) => context.status === "active",
        );
        const selectedCtxId = this.#selectedContextId(instance);
        if (selectedCtxId !== undefined) {
            const selected = activeContexts.find(
                (context) => context.ctxId === selectedCtxId,
            );
            const workspace = selected?.environments.find(
                (env) => env.instance === instance,
            )?.workspace;
            if (workspace !== undefined && workspace.length > 0) {
                return workspace;
            }
        }
        const activeForInstance = activeContexts.filter((context) =>
            context.environments.some((env) => env.instance === instance),
        );
        if (activeForInstance.length === 1) {
            const workspace = activeForInstance[0]!.environments.find(
                (env) => env.instance === instance,
            )?.workspace;
            if (workspace !== undefined && workspace.length > 0) {
                return workspace;
            }
        }
        return this.#requireInstanceHome(instance);
    }

    #selectedContextId(instance: string): string | undefined {
        const state = this.store.getState();
        const cursor = state.interaction.sidebarCursor;
        if (
            cursor?.kind === "context" &&
            this.domains.context.state.contexts.some(
                (context) =>
                    context.ctxId === cursor.id &&
                    context.status === "active" &&
                    context.environments.some((env) => env.instance === instance),
            )
        ) {
            return cursor.id;
        }
        const auditRoute =
            state.ui.routeStacks[tuiRouteContextKey("audit", instance)]?.at(-1);
        if (
            auditRoute?.page === "audit" &&
            auditRoute.view !== "contexts" &&
            auditRoute.scope === "context"
        ) {
            return auditRoute.ctxId;
        }
        const messagesRoute =
            state.ui.routeStacks[
                tuiRouteContextKey("messages", undefined)
            ]?.at(-1);
        if (
            messagesRoute?.page === "messages" &&
            messagesRoute.view === "thread" &&
            messagesRoute.instance === instance
        ) {
            return messagesRoute.ctxId;
        }
        return undefined;
    }

    #requireInstanceHome(instance: string): string {
        const home = this.domains.instances.state.instances.find(
            (entry) => entry.name === instance,
        )?.homeDirectory;
        if (home !== undefined && home.length > 0) return home;
        throw new Error(
            `Worker home directory is unavailable for ${instance}.`,
        );
    }

    #copyText(text: string): void {
        if (text.length === 0) {
            return;
        }
        const encoded = Buffer.from(text, "utf8").toString("base64");
        this.#stdout.write(`\u001B]52;c;${encoded}\u0007`);
    }

    async #handleMouse(event: {
        button: number;
        kind: "press" | "release";
        x: number;
        y: number;
    }): Promise<void> {
        const regions = buildTuiHitRegions(this.store.getState(), this.reader, {
            columns: this.columns,
            rows: this.rows,
        });
        if ((event.button & 64) !== 0) {
            if (event.kind !== "press") return;
            const delta = (event.button & 1) === 0 ? -3 : 3;
            const state = this.store.getState();
            const overlay = topTuiOverlay(state.interaction.overlays);
            this.selection.clearSelection();
            this.#screenMouseGesture = undefined;
            if (overlay?.kind === "text-detail") {
                await this.commandDispatcher.dispatch({
                    delta,
                    type: "textDetail.scroll",
                });
                return;
            }
            if (overlay?.kind === "reverse-invites" && overlay.form === undefined) {
                await this.commandDispatcher.dispatch({
                    delta: delta < 0 ? -1 : 1,
                    type: "reverseInvites.move",
                });
                return;
            }
            if (overlay?.kind === "reverse-migration" && overlay.form === undefined) {
                await this.commandDispatcher.dispatch({
                    delta,
                    type: "reverseMigration.scroll",
                });
                return;
            }
            const sidebarSection = tuiSidebarSectionAt(
                { columns: this.columns, rows: this.rows },
                event.x,
                event.y,
            );
            if (sidebarSection !== undefined) {
                await this.commandDispatcher.dispatch({
                    delta,
                    section: sidebarSection,
                    type: "sidebar.scroll",
                });
                return;
            }
            const scrollRegion = regions.find(
                (region) =>
                    (region.target.kind === "scrollViewport" ||
                        region.target.kind === "messagesViewport") &&
                    event.x >= region.x &&
                    event.x < region.x + region.width &&
                    event.y >= region.y &&
                    event.y < region.y + region.height,
            );
            if (scrollRegion === undefined) return;
            if (state.ui.selectedPage === "terminal") {
                this.#terminalController.scrollViewport(delta);
                return;
            }
            await this.commandDispatcher.dispatch({
                delta,
                type: "screen.scroll",
            });
            return;
        }

        const motion = (event.button & 32) !== 0;
        const leftButton = (event.button & 3) === 0;
        if (event.kind === "press" && leftButton && !motion) {
            this.selection.clearSelection();
            this.#screenMouseGesture = {
                anchor: { x: event.x, y: event.y },
                selecting: false,
                target: hitTargetAt(regions, event.x, event.y),
            };
            return;
        }

        const gesture = this.#screenMouseGesture;
        if (gesture === undefined) {
            return;
        }
        const moved =
            event.x !== gesture.anchor.x || event.y !== gesture.anchor.y;
        if ((motion || event.kind === "release") && moved) {
            if (!gesture.selecting) {
                await this.selection.beginSelection(
                    gesture.anchor.x,
                    gesture.anchor.y,
                    tuiScreenSelectionColumnBounds(
                        this.store.getState(),
                        { columns: this.columns, rows: this.rows },
                        gesture.anchor.x,
                        gesture.anchor.y,
                    ),
                );
                gesture.selecting = true;
            }
            this.selection.updateSelection(event.x, event.y);
        }
        if (event.kind !== "release") {
            return;
        }

        this.#screenMouseGesture = undefined;
        if (gesture.selecting || moved) {
            this.#copyText(this.selection.getSelectionText());
            return;
        }

        const target = hitTargetAt(regions, event.x, event.y);
        if (target !== undefined && sameTuiHitTarget(gesture.target, target)) {
            await this.#handleHitTarget(target);
        }
    }

    async #handleHitTarget(target: TuiHitTarget): Promise<void> {
        if (target.kind === "messagesViewport") {
            await this.commandDispatcher.dispatch({
                type: "contextMessage.edit",
            });
            return;
        }
        if (target.kind === "context") {
            this.focusManager.setFocus({ id: target.id, kind: "context" });
            await this.commandDispatcher.dispatch({ type: "focus.activate" });
            return;
        }
        if (target.kind === "instance") {
            this.store.setSelectedInstance(target.id);
            this.focusManager.setFocus({ id: target.id, kind: "instance" });
            return;
        }
        if (target.kind === "overviewInstance") {
            this.focusManager.setFocus({
                id: `overview-instance:${target.instance}`,
                kind: "box",
            });
            return;
        }
        if (target.kind === "terminalTab") {
            this.selectTerminalTab(target.tab);
            return;
        }
        if (target.kind === "overlayAction") {
            if (target.overlay === "confirmation") {
                await this.commandDispatcher.dispatch({
                    button: target.action,
                    type: "confirm.focus",
                });
                await this.commandDispatcher.dispatch({
                    type: "confirm.accept",
                });
                return;
            }
            if (
                this.focusManager.setFocus({
                    id: target.action,
                    kind: "approvalAction",
                })
            ) {
                await this.commandDispatcher.dispatch({
                    type: "focus.activate",
                });
            }
            return;
        }
        if (target.kind === "scrollViewport") {
            const state = this.store.getState();
            const scope = state.interaction.focusScope;
            if (
                scope === "mainBoxes" ||
                scope === "boxDetail" ||
                scope === "sidebarContext" ||
                scope === "sidebarInstances"
            ) {
                this.focusManager.syncPanel(state.ui.selectedPage, "mainBoxes");
            }
            return;
        }

        const state = this.store.getState();
        const box = this.projection
            .selectMainScreenModel(state)
            .boxes.find((candidate) => candidate.id === target.boxId);
        if (box === undefined) {
            return;
        }
        if (target.kind === "boxTitle") {
            this.focusManager.focusMainBox(box.id);
            await this.commandDispatcher.dispatch({ type: "screen.toggle" });
            return;
        }
        if (!box.expanded) {
            this.focusManager.focusMainBox(box.id);
            return;
        }
        if (target.lineId === undefined) {
            this.focusManager.focusMainBox(box.id);
            return;
        }
        if (
            !this.focusManager.setFocus({
                boxId: box.id,
                id: target.lineId,
                kind: "line",
            })
        ) {
            this.focusManager.focusMainBox(box.id);
            return;
        }
        await this.commandDispatcher.dispatch({ type: "focus.activate" });
    }
}

function sameTuiHitTarget(
    left: TuiHitTarget | undefined,
    right: TuiHitTarget | undefined,
): boolean {
    if (left === undefined || right === undefined || left.kind !== right.kind) {
        return false;
    }
    switch (left.kind) {
        case "context":
        case "instance":
            return right.kind === left.kind && right.id === left.id;
        case "overviewInstance":
            return (
                right.kind === "overviewInstance" &&
                right.instance === left.instance
            );
        case "messagesViewport":
            return right.kind === "messagesViewport";
        case "terminalTab":
            return right.kind === "terminalTab" && right.tab === left.tab;
        case "overlayAction":
            return (
                right.kind === "overlayAction" &&
                right.overlay === left.overlay &&
                right.action === left.action
            );
        case "boxTitle":
            return right.kind === "boxTitle" && right.boxId === left.boxId;
        case "boxBody":
            return (
                right.kind === "boxBody" &&
                right.boxId === left.boxId &&
                right.lineId === left.lineId
            );
        case "scrollViewport":
            return right.kind === "scrollViewport";
    }
}

function readErrorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function createInkStdin(stdin: ReadStream): ReadStream {
    const proxy = new PassThrough() as PassThrough & {
        isTTY?: boolean;
        ref?(): PassThrough;
        setRawMode?(enabled: boolean): PassThrough;
        unref?(): PassThrough;
    };
    proxy.isTTY = stdin.isTTY;
    proxy.ref = () => {
        stdin.ref();
        return proxy;
    };
    proxy.setRawMode = (enabled) => {
        stdin.setRawMode?.(enabled);
        return proxy;
    };
    proxy.unref = () => {
        stdin.unref();
        return proxy;
    };
    return proxy as unknown as ReadStream;
}

class AlternateScreen {
    readonly #stdout: WriteStream;
    #active = false;

    constructor(stdout: WriteStream) {
        this.#stdout = stdout;
    }

    enter(): void {
        if (this.#active) {
            return;
        }
        this.#active = true;
        this.#stdout.write(
            "\u001B[?1049h\u001B[?25l\u001B[?1000h\u001B[?1002h\u001B[?1006h\u001B[?2004h",
        );
    }

    exit(): void {
        if (!this.#active) {
            return;
        }
        this.#active = false;
        this.#stdout.write(
            "\u001B[?2004l\u001B[?1006l\u001B[?1002l\u001B[?1000l\u001B[?1l\u001B>\u001B[?25h\u001B[?1049l",
        );
    }
}
