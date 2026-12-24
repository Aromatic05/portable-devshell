import { posix } from "node:path";
import type { ExtensionContext, ExtensionJsonValue } from "@portable-devshell/extension";
import {
    closeCachedSession,
    ensureCachedSession,
    ensureExtensionRuntime,
    projectExtensionRuntime,
    requireExtensionCapability,
    runKeyedTransition,
} from "@portable-devshell/shared";
import { ComputerSession } from "./Session.js";
import { ComputerStore, type ComputerControlMode } from "./Store.js";

const WRITE_OPERATIONS = new Set(["act", "click", "drag", "focus", "key", "scroll", "type"]);

function isWriteOperation(op: string, args: Record<string, ExtensionJsonValue>): boolean {
    if (WRITE_OPERATIONS.has(op)) return true;
    if (op === "clipboard" && args.op === "set") return true;
    return false;
}

function requireCapability<T>(capability: T | undefined, name: string): T {
    return requireExtensionCapability(capability, "Computer", name);
}

function asRecord(value: ExtensionJsonValue | undefined): Record<string, ExtensionJsonValue> {
    if (value === undefined || value === null) return {};
    if (typeof value !== "object" || Array.isArray(value)) {
        throw new TypeError("Computer operation input must be an object.");
    }
    return value as Record<string, ExtensionJsonValue>;
}

function normalizeRelativeExportPath(destination: string): string {
    const normalized = posix.normalize(destination.replaceAll("\\", "/"));
    if (
        normalized.length === 0 ||
        normalized === "." ||
        normalized.startsWith("/") ||
        normalized.startsWith("../") ||
        normalized === ".."
    ) {
        throw new Error("Screenshot export path must be a safe workspace-relative path.");
    }
    return normalized;
}

export class ComputerRuntime {
    readonly #sessions = new Map<string, Promise<ComputerSession>>();
    readonly #transitions = new Map<string, Promise<unknown>>();
    readonly #writeQueues = new Map<string, Promise<unknown>>();

    constructor(
        private readonly context: ExtensionContext,
        readonly store: ComputerStore,
    ) {}

    async install(
        instance: string,
        directory: string,
        signal: AbortSignal,
    ): Promise<ExtensionJsonValue> {
        const assets = requireCapability(this.context.capabilities.assets, "assets");
        const bundle = await assets.installDirectory(directory);
        return this.useRuntime(instance, bundle.generation, signal);
    }

    async useRuntime(
        instance: string,
        generation: string,
        signal: AbortSignal,
    ): Promise<ExtensionJsonValue> {
        return await this.#projectRuntime(instance, generation, signal, true);
    }

    async #projectRuntime(
        instance: string,
        generation: string,
        signal: AbortSignal,
        checkExistingSession: boolean,
    ): Promise<ExtensionJsonValue> {
        return await projectExtensionRuntime({
            allowedExecutables: [
                "bin/devshell-computer-helper",
                "bin/devshell-computer-helper.exe",
            ],
            assets: this.context.capabilities.assets,
            ...(checkExistingSession
                ? {
                      beforeProject: async () => {
                          if ((await this.existing(instance)) !== undefined) {
                              throw new Error(
                                  "Close the instance's computer session before repairing its runtime.",
                              );
                          }
                      },
                  }
                : {}),
            generation,
            instance,
            label: "Computer",
            probe: (inst, gen, exe, sig) => this.#probe(inst, gen, exe, sig),
            setRuntime: (binding) => this.store.setRuntime(binding),
            signal,
        });
    }

    async #probe(
        instance: string,
        generation: string,
        executable: string,
        signal: AbortSignal,
    ): Promise<void> {
        const workerProcesses = requireCapability(
            this.context.capabilities.workerProcesses,
            "workerProcesses",
        );
        const process = await workerProcesses.start(
            {
                args: ["--probe"],
                executable: { collection: "runtime", key: generation, path: executable },
                instance,
            },
            signal,
        );
        const probe = new ComputerSession(process, () => {});
        try {
            await probe.request("probe", null, { signal });
        } finally {
            await probe.close();
        }
    }

    #transition<T>(instance: string, operation: () => Promise<T>): Promise<T> {
        return runKeyedTransition(this.#transitions, instance, operation);
    }

    #serializeWrite<T>(instance: string, operation: () => Promise<T>): Promise<T> {
        return runKeyedTransition(this.#writeQueues, instance, operation);
    }

    session(instance: string, signal?: AbortSignal): Promise<ComputerSession> {
        return this.#transition(instance, () =>
            ensureCachedSession(
                this.#sessions,
                instance,
                () => this.#start(instance, signal),
                signal,
            ),
        );
    }

    async existing(instance: string): Promise<ComputerSession | undefined> {
        const pending = this.#sessions.get(instance);
        if (pending === undefined) return undefined;
        const session = await pending.catch(() => undefined);
        return session && !session.closed ? session : undefined;
    }

    #ensureRuntime(
        instance: string,
        signal?: AbortSignal,
    ): Promise<{ executable: string; generation: string }> {
        return ensureExtensionRuntime({
            assets: this.context.capabilities.assets,
            getRuntime: (inst) => this.store.runtime(inst),
            instance,
            missingMessage: "Install a Computer runtime for this instance first.",
            projectRuntime: (inst, gen, sig) => this.#projectRuntime(inst, gen, sig, false),
            ...(signal === undefined ? {} : { signal }),
        });
    }

    async #start(instance: string, signal?: AbortSignal): Promise<ComputerSession> {
        signal?.throwIfAborted();
        const runtime = await this.#ensureRuntime(instance, signal);
        const mode = await this.store.controlMode(instance);
        const workerProcesses = requireCapability(
            this.context.capabilities.workerProcesses,
            "workerProcesses",
        );
        const process = await workerProcesses.start(
            {
                args: ["--stdio-wire"],
                executable: {
                    collection: "runtime",
                    key: runtime.generation,
                    path: runtime.executable,
                },
                instance,
            },
            signal,
        );
        return new ComputerSession(
            process,
            (error) => this.context.logger.error(`Computer process failed: ${String(error)}`),
            { initialControlMode: mode },
        );
    }

    async setControlMode(
        instance: string,
        mode: ComputerControlMode,
        actor: "human" | "cli",
    ): Promise<ExtensionJsonValue> {
        return await this.#serializeWrite(instance, async () => {
            const previous = await this.existing(instance);
            previous?.assertWritesSettled();
            if (previous && mode === "agent" && previous.controlMode !== "agent") {
                await previous
                    .request("input", { type: "releaseAll" }, { write: true })
                    .catch((error: unknown) => {
                        // Older independent runtimes used stateless clicks and key
                        // presses and therefore have no held input to release.
                        if (
                            !(error instanceof Error) ||
                            error.message !== "unsupported viewer input type: releaseAll"
                        )
                            throw error;
                    });
            }
            await this.store.setControlMode(instance, mode);
            const session = await this.existing(instance);
            const revision = session ? session.setControlMode(mode) : 1;
            await this.store.recordAction({
                action: `control:${mode}`,
                actor,
                instance,
                ok: true,
                revision,
            });
            return session ? session.status() : { controlMode: mode, revision, viewers: 0 };
        });
    }

    async status(instance: string): Promise<ExtensionJsonValue> {
        const session = await this.existing(instance);
        if (session !== undefined) return session.status();
        const mode = await this.store.controlMode(instance);
        return { controlMode: mode, revision: 0, viewers: 0 };
    }

    async invoke(
        instance: string,
        op: string,
        rawArgs: ExtensionJsonValue | undefined,
        options: {
            actor: "model" | "human" | "cli";
            signal?: AbortSignal;
            workspace?: string;
        },
    ): Promise<ExtensionJsonValue> {
        if (op === "status") {
            return await this.status(instance);
        }
        options.signal?.throwIfAborted();
        const args = asRecord(rawArgs);
        const isWrite = isWriteOperation(op, args);
        const execute = async (): Promise<ExtensionJsonValue> => {
            const session = await this.session(instance, options.signal);
            const expectedRevision =
                typeof args.expectedRevision === "number" ? args.expectedRevision : undefined;

            if (isWrite) {
                session.assertWriteAllowed({
                    actor: options.actor,
                    ...(expectedRevision === undefined ? {} : { expectedRevision }),
                });
            }

            try {
                const result = await session.request(op, args, {
                    write: isWrite,
                    ...(options.signal === undefined ? {} : { signal: options.signal }),
                });
                const revision = isWrite ? session.bumpRevision() : session.revision;

                // Attach authoritative Control revision to observe / screenshot / write responses.
                const enriched: ExtensionJsonValue =
                    result !== null && typeof result === "object" && !Array.isArray(result)
                        ? { ...result, revision }
                        : result;

                // Optional Artifact export for screenshot({ out })
                if (
                    op === "screenshot" &&
                    typeof args.out === "string" &&
                    args.out.length > 0 &&
                    enriched !== null &&
                    typeof enriched === "object" &&
                    !Array.isArray(enriched)
                ) {
                    const rec = enriched as Record<string, ExtensionJsonValue>;
                    if (typeof rec.artifactDir === "string" && typeof rec.file === "string") {
                        if (
                            typeof options.workspace !== "string" ||
                            options.workspace.length === 0
                        ) {
                            throw new Error(
                                "computer.screenshot({ out }) requires a bound workspace.",
                            );
                        }
                        const relDest = normalizeRelativeExportPath(args.out);
                        const artifacts = requireCapability(
                            this.context.capabilities.artifacts,
                            "artifacts",
                        );
                        const transfer = await artifacts.startTransfer({
                            authorityInstance: instance,
                            source: {
                                instance,
                                path: "./" + rec.file,
                                workspace: rec.artifactDir,
                            },
                            target: {
                                instance,
                                path: "./" + relDest.replace(/^\.\//, ""),
                                workspace: options.workspace,
                            },
                        });
                        const completed = await artifacts.waitForTransfer(
                            transfer.transfer.transferId,
                        );
                        if (completed.status !== "completed") {
                            throw new Error(
                                completed.failure?.message ?? "Computer screenshot export failed.",
                            );
                        }
                        rec.path = relDest;
                    }
                }

                await this.store.recordAction({
                    action: op,
                    actor: options.actor,
                    instance,
                    ok: true,
                    revision,
                });
                return enriched;
            } catch (error) {
                await this.store.recordAction({
                    action: op,
                    actor: options.actor,
                    instance,
                    ok: false,
                    revision: session.revision,
                });
                throw error;
            }
        };
        return isWrite ? await this.#serializeWrite(instance, execute) : await execute();
    }

    async input(
        instance: string,
        args: ExtensionJsonValue | undefined,
        signal?: AbortSignal,
    ): Promise<ExtensionJsonValue> {
        const record = asRecord(args);
        if (typeof record.type !== "string" || record.type.length === 0) {
            throw new Error("Invalid computer viewer input.");
        }
        signal?.throwIfAborted();
        const execute = async (): Promise<ExtensionJsonValue> => {
            const session = await this.session(instance, signal);
            session.assertWriteAllowed({ actor: "human" });
            const log = record.type !== "move";
            try {
                const result = await session.request("input", record, {
                    write: true,
                    ...(signal === undefined ? {} : { signal }),
                });
                const revision = session.bumpRevision();
                if (log) {
                    await this.store.recordAction({
                        action: `viewer:${record.type}`,
                        actor: "human",
                        instance,
                        ok: true,
                        revision,
                    });
                }
                return result;
            } catch (error) {
                if (log) {
                    await this.store.recordAction({
                        action: `viewer:${record.type}`,
                        actor: "human",
                        instance,
                        ok: false,
                        revision: session.revision,
                    });
                }
                throw error;
            }
        };
        return await this.#serializeWrite(instance, execute);
    }

    async webrtcOffer(
        instance: string,
        args: {
            advertiseIps?: string[];
            sdp: string;
            stunServers?: string[];
            viewerId: string;
        },
        signal?: AbortSignal,
    ): Promise<ExtensionJsonValue> {
        const session = await this.session(instance, signal);
        let reply: ExtensionJsonValue;
        try {
            reply = await session.request(
                "webrtcOffer",
                {
                    ...(args.advertiseIps === undefined ? {} : { advertiseIps: args.advertiseIps }),
                    sdp: args.sdp,
                    ...(args.stunServers === undefined ? {} : { stunServers: args.stunServers }),
                    viewerId: args.viewerId,
                },
                signal === undefined ? {} : { signal },
            );
        } catch (error) {
            if (signal?.aborted && !session.closed) {
                void session
                    .request("webrtcClose", { viewerId: args.viewerId })
                    .catch(() => undefined);
            }
            throw error;
        }
        if (signal?.aborted) {
            if (!session.closed) {
                void session
                    .request("webrtcClose", { viewerId: args.viewerId })
                    .catch(() => undefined);
            }
            signal.throwIfAborted();
        }
        const sessionId =
            typeof reply === "object" &&
            reply !== null &&
            !Array.isArray(reply) &&
            typeof (reply as { sessionId?: unknown }).sessionId === "number"
                ? (reply as { sessionId: number }).sessionId
                : undefined;
        session.addWebRtcViewer(args.viewerId, sessionId);
        return reply;
    }

    async webrtcClose(
        instance: string,
        viewerId: string,
        signal?: AbortSignal,
    ): Promise<ExtensionJsonValue> {
        const pending = this.#sessions.get(instance);
        if (pending === undefined) return { closed: true };
        const session = await pending.catch(() => undefined);
        if (session === undefined) return { closed: true };
        session.removeWebRtcViewer(viewerId);
        if (session.closed) return { closed: true };
        return await session.request(
            "webrtcClose",
            { viewerId },
            signal === undefined ? {} : { signal },
        );
    }

    close(instance: string): Promise<void> {
        return this.#serializeWrite(instance, () =>
            this.#transition(instance, () => this.#close(instance)),
        );
    }

    #close(instance: string): Promise<void> {
        return closeCachedSession(this.#sessions, instance, true);
    }

    async retire(instance?: string): Promise<void> {
        const keys = [...new Set([...this.#sessions.keys(), ...this.#transitions.keys()])];
        const instances = instance === undefined ? keys : keys.filter((key) => key === instance);
        await Promise.allSettled(
            instances.map((name) => this.#transition(name, () => this.#close(name))),
        );
    }
}
