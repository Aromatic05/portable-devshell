import {
    type Endpoint,
    type PeerLinkManager,
    type TerminalSessionDescriptor,
    type TerminalTransport,
    Errors,
    TerminalStreamController,
} from "@portable-devshell/shared";

import type {
    TuiTerminalDisposable,
    TuiTerminalPty,
    TuiTerminalPtyFactory,
    TuiTerminalPtyOptions,
} from "../emulation/Model.js";
import { TuiDirectTerminalClient, type TuiDirectLinkMode } from "./Direct.js";
import {
    createPeerRoutedTerminalDialer,
    createTuiWebRtcDialer,
    type PeerRoutedTerminalScope,
} from "./WebRtcDialer.js";

const OPERATION_ACK_TIMEOUT_MS = 30_000;

export type TuiControlTerminalClient = Pick<TerminalTransport, "attach" | "kill" | "open"> &
    Partial<Pick<TerminalTransport, "list" | "directOffer">>;

export interface TuiControlTerminalDirectOptions {
    readonly connectTimeoutMs?: number;
    readonly enabled?: boolean;
    readonly endpoint?: Endpoint;
    readonly onDirectError?: (instance: string, error: Error) => void;
    readonly onLinkModeChange?: (instance: string, mode: TuiDirectLinkMode) => void;
    readonly peerManager?: PeerLinkManager;
    readonly resolveTerminalScope?: (
        input: {
            readonly targetHost: string;
            readonly terminalId: string;
            readonly generation: number;
            readonly takeover?: boolean;
        },
        signal?: AbortSignal,
    ) => Promise<PeerRoutedTerminalScope>;
    readonly stunServers?: readonly string[] | (() => readonly string[]);
    readonly targetHostForInstance?: (instance: string) => string;
    readonly workerExecutable?: string;
}

interface StoredTerminalIdentity extends TerminalSessionDescriptor {}

export class TuiControlTerminalPtyFactory {
    readonly #client: (instance: string) => TuiControlTerminalClient;
    readonly #direct?: TuiControlTerminalDirectOptions;
    readonly #directEnabled: boolean;
    readonly #linkModeListeners = new Set<() => void>();
    readonly #linkModes = new Map<string, TuiDirectLinkMode>();
    readonly #operationAckTimeoutMs: number;
    readonly #workspaceForInstance: (instance: string) => string;
    readonly #sessions = new Map<string, StoredTerminalIdentity>();
    readonly #activePtys = new Map<string, TuiControlTerminalPty>();

    constructor(options: {
        client(instance: string): TuiControlTerminalClient;
        direct?: TuiControlTerminalDirectOptions;
        operationAckTimeoutMs?: number;
        workspaceForInstance(instance: string): string;
    }) {
        this.#client = options.client;
        this.#workspaceForInstance = options.workspaceForInstance;
        this.#direct = options.direct;
        this.#directEnabled = options.direct?.enabled ?? process.env.DEVSHELL_TUI_DIRECT !== "0";
        this.#operationAckTimeoutMs = options.operationAckTimeoutMs ?? OPERATION_ACK_TIMEOUT_MS;
        if (!Number.isSafeInteger(this.#operationAckTimeoutMs) || this.#operationAckTimeoutMs < 1) {
            throw new TypeError("Terminal operationAckTimeoutMs must be a positive safe integer.");
        }
    }

    create(instance?: string): TuiTerminalPtyFactory {
        return (command, args, options) => {
            const targetInstance = instance ?? command;
            const terminalId = args[0];
            const takeover = args[1] !== "observe";
            const key =
                terminalId === undefined ? targetInstance : `${targetInstance}:${terminalId}`;
            const baseClient = this.#client(targetInstance);
            const direct = this.#direct;
            const resolvedStunServers =
                typeof direct?.stunServers === "function"
                    ? direct.stunServers()
                    : direct?.stunServers;
            const unifiedDialer =
                this.#directEnabled &&
                direct?.endpoint !== undefined &&
                direct.peerManager !== undefined
                    ? createPeerRoutedTerminalDialer({
                          endpoint: direct.endpoint,
                          instance: targetInstance,
                          peerManager: direct.peerManager,
                          ...(direct.resolveTerminalScope === undefined
                              ? {}
                              : { resolveTerminalScope: direct.resolveTerminalScope }),
                          ...(resolvedStunServers === undefined
                              ? {}
                              : { stunServers: resolvedStunServers }),
                          ...(direct.targetHostForInstance === undefined
                              ? {}
                              : { targetHost: direct.targetHostForInstance(targetInstance) }),
                      })
                    : undefined;
            const legacyDialer =
                this.#directEnabled && baseClient.directOffer !== undefined
                    ? createTuiWebRtcDialer({
                          instance: targetInstance,
                          signalOffer: async (offerInput) =>
                              await baseClient.directOffer!({
                                  fromSeq: offerInput.fromSeq,
                                  generation: offerInput.generation,
                                  sdp: offerInput.sdp,
                                  ...(resolvedStunServers === undefined
                                      ? {}
                                      : { stunServers: resolvedStunServers }),
                                  ...(offerInput.takeover === undefined
                                      ? {}
                                      : { takeover: offerInput.takeover }),
                                  terminalId: offerInput.terminalId,
                              }),
                          ...(resolvedStunServers === undefined
                              ? {}
                              : { stunServers: resolvedStunServers }),
                          ...(direct?.workerExecutable === undefined
                              ? {}
                              : { workerExecutable: direct.workerExecutable }),
                      })
                    : undefined;
            const effectiveClient =
                unifiedDialer !== undefined || legacyDialer !== undefined
                    ? new TuiDirectTerminalClient({
                          ...(direct?.connectTimeoutMs === undefined
                              ? {}
                              : { connectTimeoutMs: direct.connectTimeoutMs }),
                          dialDirect: async (dialInput) => {
                              if (unifiedDialer !== undefined) {
                                  try {
                                      return await unifiedDialer(dialInput);
                                  } catch (unifiedError) {
                                      if (legacyDialer === undefined || dialInput.signal.aborted) {
                                          throw unifiedError;
                                      }
                                  }
                              }
                              return await legacyDialer!(dialInput);
                          },
                          onLinkModeChange: (mode) => this.#setLinkMode(targetInstance, mode),
                          ...(direct?.onDirectError === undefined
                              ? {}
                              : {
                                    onDirectError: (error) =>
                                        direct.onDirectError?.(targetInstance, error),
                                }),
                          relay: baseClient,
                      })
                    : baseClient;
            const pty = new TuiControlTerminalPty({
                client: effectiveClient,
                onDispose: () => {
                    if (this.#activePtys.get(key) === pty) this.#activePtys.delete(key);
                    const hasRemaining = [...this.#activePtys.keys()].some(
                        (activeKey) =>
                            activeKey === targetInstance ||
                            activeKey.startsWith(`${targetInstance}:`),
                    );
                    if (!hasRemaining && this.#linkModes.delete(targetInstance)) {
                        for (const listener of this.#linkModeListeners) listener();
                    }
                },
                operationAckTimeoutMs: this.#operationAckTimeoutMs,
                options,
                readIdentity: () => this.#sessions.get(key),
                takeover,
                terminalId,
                workspace: this.#workspaceForInstance(targetInstance),
                writeIdentity: (identity) => this.#sessions.set(key, identity),
            });
            this.#activePtys.set(key, pty);
            return pty;
        };
    }

    linkMode(instance: string): TuiDirectLinkMode | undefined {
        return this.#linkModes.get(instance);
    }

    subscribeLinkMode(listener: () => void): () => void {
        this.#linkModeListeners.add(listener);
        return () => {
            this.#linkModeListeners.delete(listener);
        };
    }

    #setLinkMode(instance: string, mode: TuiDirectLinkMode): void {
        if (this.#linkModes.get(instance) === mode) return;
        this.#linkModes.set(instance, mode);
        this.#direct?.onLinkModeChange?.(instance, mode);
        for (const listener of this.#linkModeListeners) listener();
    }

    async setControl(instance: string, terminalId: string, takeover: boolean): Promise<void> {
        const pty = this.#activePtys.get(`${instance}:${terminalId}`);
        if (pty === undefined) throw new Error("Selected terminal is not attached.");
        await pty.setControl(takeover);
    }

    async kill(instance: string): Promise<TerminalSessionDescriptor | undefined> {
        const identity = this.#sessions.get(instance);
        if (identity === undefined || identity.state !== "running") return undefined;
        const killed = await this.#client(instance).kill({
            generation: identity.generation,
            terminalId: identity.terminalId,
            version: identity.version,
        });
        const current = this.#sessions.get(instance);
        if (
            current?.terminalId === identity.terminalId &&
            current.generation === identity.generation &&
            killed.version >= current.version
        ) {
            this.#sessions.set(instance, { ...killed });
        }
        return killed;
    }

    snapshot(instance: string): TerminalSessionDescriptor | undefined {
        const identity = this.#sessions.get(instance);
        return identity === undefined ? undefined : { ...identity };
    }
}

class TuiControlTerminalPty implements TuiTerminalPty {
    readonly #client: TuiControlTerminalClient;
    readonly #controller: TerminalStreamController;
    readonly #dataListeners = new Set<(data: string) => void>();
    readonly #exitListeners = new Set<(event: { exitCode: number; signal?: number }) => void>();
    readonly #onDispose?: () => void;
    readonly #options: TuiTerminalPtyOptions;
    readonly #workspace: string;
    readonly #readIdentity: () => StoredTerminalIdentity | undefined;
    readonly #writeIdentity: (identity: StoredTerminalIdentity) => void;
    readonly #ready: Promise<void>;
    readonly #terminalId?: string;
    #closed = false;
    #exited = false;
    #takeover: boolean;

    constructor(options: {
        client: TuiControlTerminalClient;
        onDispose?(): void;
        operationAckTimeoutMs: number;
        options: TuiTerminalPtyOptions;
        readIdentity(): StoredTerminalIdentity | undefined;
        takeover: boolean;
        terminalId?: string;
        workspace: string;
        writeIdentity(identity: StoredTerminalIdentity): void;
    }) {
        this.#client = options.client;
        this.#onDispose = options.onDispose;
        this.#options = options.options;
        this.#workspace = options.workspace;
        this.#readIdentity = options.readIdentity;
        this.#takeover = options.takeover;
        this.#terminalId = options.terminalId;
        this.#writeIdentity = options.writeIdentity;
        this.#controller = new TerminalStreamController({
            attach: (input) => this.#client.attach(input),
            isClosed: () => this.#closed,
            onControlChanged: (_session, event) => {
                if (event.snapshot !== undefined) this.#emitData(event.snapshot.data);
            },
            onExit: (_session, event) => this.#emitExit(event),
            onFailure: (error, resultUnknown) => this.#fail(error, resultUnknown),
            onOutput: (_session, data) => this.#emitData(data),
            onSeed: (_session, snapshot) => {
                if (snapshot !== undefined) {
                    for (const listener of this.#dataListeners) listener(snapshot.data);
                }
            },
            operationAckTimeoutMs: options.operationAckTimeoutMs,
            operationTimeoutMessage: (operation) =>
                `Terminal ${operation} result is unknown because no acknowledgement was received.`,
            readSession: () => this.#readIdentity(),
            shouldTakeover: () => this.#takeover,
            writeSession: (session) => this.#writeIdentity(session),
        });
        this.#ready = this.#connect().catch((error: unknown) => {
            this.#fail(Errors.toError(error), false);
            throw error;
        });
        void this.#ready.catch(() => undefined);
    }

    kill(): void {
        if (this.#closed) return;
        this.#closed = true;
        this.#controller.close();
        this.#onDispose?.();
    }

    onData(listener: (data: string) => void): TuiTerminalDisposable {
        this.#dataListeners.add(listener);
        return { dispose: () => this.#dataListeners.delete(listener) };
    }

    onExit(
        listener: (event: { exitCode: number; signal?: number }) => void,
    ): TuiTerminalDisposable {
        this.#exitListeners.add(listener);
        return { dispose: () => this.#exitListeners.delete(listener) };
    }

    resize(columns: number, rows: number): void {
        if (!this.#takeover) return;
        this.#enqueue("resize", { cols: columns, rows });
    }

    write(data: string): void {
        if (!this.#takeover) return;
        this.#enqueue("input", { data });
    }

    async setControl(takeover: boolean): Promise<void> {
        await this.#ready;
        if (this.#closed) throw new Error("Terminal attachment is closed.");
        if (this.#takeover === takeover) return;
        await this.#controller.sendControl(takeover);
        this.#takeover = takeover;
    }

    async #connect(): Promise<void> {
        let identity = this.#readIdentity();
        if (this.#terminalId !== undefined) {
            identity = (await this.#client.list?.())?.find(
                (session) => session.terminalId === this.#terminalId && session.state === "running",
            );
            if (identity === undefined) throw new Error("Selected terminal is not running.");
            this.#writeIdentity(identity);
        }
        if (identity === undefined || identity.state !== "running") {
            identity = await this.#client.open({
                cols: this.#options.columns,
                rows: this.#options.rows,
                workspace: this.#workspace,
            });
            this.#writeIdentity({ ...identity });
        }
        // Every TUI attachment creates a fresh local terminal buffer; replay from seq 0.
        await this.#controller.attachStream(identity, false);
    }

    #enqueue(
        operation: "input" | "resize",
        payload: { data: string } | { cols: number; rows: number },
    ): void {
        this.#controller.enqueueOperation(operation, payload, {
            beforeSend: async () => {
                await this.#ready;
                if (this.#closed) throw new Error("Terminal attachment is closed.");
                if (this.#controller.stream === undefined || this.#readIdentity() === undefined) {
                    throw new Error("Terminal attachment is not ready.");
                }
                return true;
            },
        });
    }

    #fail(error: Error, resultUnknown: boolean): void {
        if (this.#exited || this.#closed) return;
        this.#closed = true;
        this.#controller.close(error);
        this.#emitData(
            `\r\nTerminal connection failed${resultUnknown ? "; an in-flight operation result is unknown" : ""}: ${error.message}\r\n`,
        );
        this.#emitExit({ exitCode: 1 });
    }

    #emitData(data: string): void {
        for (const listener of [...this.#dataListeners]) listener(data);
    }

    #emitExit(exit: { exitCode: number; signal?: number }): void {
        if (this.#exited) return;
        this.#exited = true;
        for (const listener of [...this.#exitListeners]) listener(exit);
    }
}
