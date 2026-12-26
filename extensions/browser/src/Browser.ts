import { join, posix } from "node:path";
import type { ExtensionContext, ExtensionJsonValue } from "@portable-devshell/extension";
import {
    closeCachedSession,
    ensureCachedSession,
    ensureExtensionRuntime,
    projectExtensionRuntime,
    requireExtensionCapability,
    runKeyedTransition,
} from "@portable-devshell/shared";
import { BrowserCredentials } from "./Credentials.js";
import { BrowserSession } from "./Session.js";
import { BrowserStore, type BrowserTarget } from "./Store.js";
import type { BrowserSource } from "./Source.js";
import { assertSafeBrowserUrl } from "./UrlGuard.js";

export function identity(target: BrowserTarget): string {
    if (!/^[A-Za-z0-9_-]+$/.test(target.profile)) throw new Error("Invalid browser profile name.");
    return JSON.stringify([target.instance, target.profile]);
}

function requireCapability<T>(capability: T | undefined, name: string): T {
    return requireExtensionCapability(capability, "Browser", name);
}

export class BrowserRuntime {
    readonly #sessions = new Map<string, Promise<BrowserSession>>();
    readonly #transitions = new Map<string, Promise<unknown>>();

    readonly credentials: BrowserCredentials;

    constructor(
        private readonly context: ExtensionContext,
        readonly store: BrowserStore,
    ) {
        this.credentials = new BrowserCredentials(join(context.paths.dataDirectory, "credentials"));
    }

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
        checkActiveSessions: boolean,
    ): Promise<ExtensionJsonValue> {
        return await projectExtensionRuntime({
            allowedExecutables: ["bin/node", "bin/node.exe"],
            assets: this.context.capabilities.assets,
            ...(checkActiveSessions
                ? {
                      beforeProject: async () => {
                          const active = [...this.#sessions.entries()].filter(
                              ([key]) => (JSON.parse(key) as string[])[0] === instance,
                          );
                          for (const [, pending] of active) {
                              const session = await pending.catch(() => undefined);
                              if (session && !session.closed) {
                                  throw new Error(
                                      "Close the instance's browser sessions before repairing its runtime.",
                                  );
                              }
                          }
                      },
                  }
                : {}),
            generation,
            instance,
            label: "Browser",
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
                instance,
                executable: { collection: "runtime", key: generation, path: executable },
                args: [{ collection: "runtime", key: generation, path: "helper.mjs" }, "--probe"],
            },
            signal,
        );
        const probe = new BrowserSession(
            process,
            async () => {},
            () => {},
        );
        try {
            await probe.request("probe", null, { signal });
        } finally {
            await probe.close();
        }
    }

    #transition<T>(target: BrowserTarget, operation: () => Promise<T>): Promise<T> {
        return runKeyedTransition(this.#transitions, identity(target), operation);
    }

    session(target: BrowserTarget, signal?: AbortSignal): Promise<BrowserSession> {
        return this.#transition(target, () =>
            ensureCachedSession(
                this.#sessions,
                identity(target),
                () => this.#start(target, signal),
                signal,
            ),
        );
    }

    async existing(target: BrowserTarget): Promise<BrowserSession | undefined> {
        const pending = this.#sessions.get(identity(target));
        if (!pending) return undefined;
        const session = await pending;
        return session.closed ? undefined : session;
    }

    #ensureRuntime(
        instance: string,
        signal?: AbortSignal,
    ): Promise<{ executable: string; generation: string }> {
        return ensureExtensionRuntime({
            assets: this.context.capabilities.assets,
            getRuntime: (inst) => this.store.runtime(inst),
            instance,
            missingMessage:
                'Install a Browser runtime for this instance first. Run "devshell browser runtime prepare" to download Playwright + Chromium on demand, or "devshell browser runtime install <dir-or-tar.gz>".',
            projectRuntime: (inst, gen, sig) => this.#projectRuntime(inst, gen, sig, false),
            ...(signal === undefined ? {} : { signal }),
        });
    }

    async #helper(target: BrowserTarget, signal?: AbortSignal): Promise<BrowserSession> {
        signal?.throwIfAborted();
        const runtime = await this.#ensureRuntime(target.instance, signal);
        const root = { collection: "runtime", key: runtime.generation };
        const workerProcesses = requireCapability(
            this.context.capabilities.workerProcesses,
            "workerProcesses",
        );
        const process = await workerProcesses.start(
            {
                instance: target.instance,
                executable: { ...root, path: runtime.executable },
                args: [
                    { ...root, path: "helper.mjs" },
                    { collection: "profiles", key: target.profile },
                ],
            },
            signal,
        );
        return new BrowserSession(
            process,
            (event) => this.store.request(target, event),
            (error) => this.context.logger.error("Browser process failed: " + String(error)),
        );
    }

    async allowPrivateHosts(): Promise<string[]> {
        const configured = await this.context.config
            ?.get("allowPrivateHosts")
            .catch(() => undefined);
        if (!Array.isArray(configured)) return [];
        return configured.filter((entry): entry is string => typeof entry === "string");
    }

    async #start(target: BrowserTarget, signal?: AbortSignal): Promise<BrowserSession> {
        signal?.throwIfAborted();
        await this.store.ensureProfile(target);
        const source = await this.store.profileSource(target);
        const allowPrivateHosts = await this.allowPrivateHosts();
        const session = await this.#helper(target, signal);
        try {
            if (source.kind === "extension") {
                const capabilities = await session
                    .request("capabilities", null, { signal })
                    .catch(() => {
                        signal?.throwIfAborted();
                        return null;
                    });
                if (!Array.isArray(capabilities) || !capabilities.includes("extension"))
                    throw new Error("Install a Browser runtime that supports attached browsers.");
            }
            await session.request(
                "open",
                { allowPrivateHosts, source, credentials: await this.credentials.read(target) },
                { signal },
            );
            return session;
        } catch (error) {
            await session.close().catch(() => undefined);
            throw error;
        }
    }

    async configureSource(target: BrowserTarget, source: BrowserSource): Promise<BrowserSource> {
        return this.#transition(target, async () => {
            if (await this.existing(target))
                throw new Error(
                    "Close or disconnect the browser session before changing its source.",
                );
            await this.store.setProfileSource(target, source);
            return source;
        });
    }

    async command(
        target: BrowserTarget,
        argv: readonly string[],
        workspace?: string,
        signal?: AbortSignal,
    ): Promise<ExtensionJsonValue> {
        identity(target);
        signal?.throwIfAborted();
        if (argv[0] === "files") {
            if (argv.length === 1 || argv[1] === "list")
                return (await this.files(target, signal)).entries;
            if (argv[1] === "export" && argv.length === 4 && workspace)
                return this.exportFile(target, argv[2]!, workspace, argv[3]!, signal);
            throw new Error(
                "Usage: files list | files export <file> <workspace destination> (model command)",
            );
        }
        const command = argv[0];
        if (command === undefined || command === "help")
            return "Use open [url], close, snapshot, click, fill, goto, screenshot or other Playwright CLI commands.";
        if (command === "close") {
            await this.close(target, signal);
            await this.store.action(target, command, true);
            return (await this.store.profileSource(target)).kind === "extension"
                ? "Browser disconnected."
                : "Browser closed.";
        }
        if (command === "profile" && argv[1] === "list")
            return this.store.profiles(target.instance);
        if (command === "profile" && argv[1] === "source") {
            if (argv.length !== 2)
                throw new Error("Changing a browser profile source requires the user.");
            return this.store.profileSource(target);
        }
        if (command === "profile" && argv[1] === "create" && argv[2] !== undefined) {
            const created = { ...target, profile: argv[2] };
            identity(created);
            await this.store.ensureProfile(created);
            return created.profile;
        }
        const allowPrivateHosts = await this.allowPrivateHosts();
        if (command === "open" && argv[1] !== undefined) {
            assertSafeBrowserUrl(argv[1], allowPrivateHosts);
        } else if (command === "goto") {
            if (argv[1] === undefined) throw new Error("goto requires an http(s) URL.");
            assertSafeBrowserUrl(argv[1], allowPrivateHosts);
        } else if (command === "tab-new") {
            const urlArg = argv.slice(1).find((token) => !token.startsWith("-"));
            if (urlArg !== undefined) assertSafeBrowserUrl(urlArg, allowPrivateHosts);
        }
        try {
            const session =
                command === "open"
                    ? await this.session(target, signal)
                    : await this.existing(target);
            if (session === undefined) throw new Error("Open the browser first.");
            const reqOptions = signal === undefined ? undefined : { signal };
            const result =
                command === "open"
                    ? argv[1] === undefined
                        ? await session.request("state", null, reqOptions)
                        : await session.request("cli", ["goto", argv[1]], reqOptions)
                    : await session.request("cli", [...argv], reqOptions);
            await this.store.action(target, command, true);
            return result;
        } catch (error) {
            await this.store.action(target, command, false);
            throw error;
        }
    }

    async renderExtract(
        target: BrowserTarget,
        input: {
            allowPrivateHosts?: readonly string[];
            timeoutMs?: number;
            url: string;
            waitMs?: number;
        },
        signal?: AbortSignal,
    ): Promise<ExtensionJsonValue> {
        identity(target);
        signal?.throwIfAborted();
        const allowPrivateHosts =
            input.allowPrivateHosts !== undefined
                ? [...input.allowPrivateHosts]
                : await this.allowPrivateHosts();
        assertSafeBrowserUrl(input.url, allowPrivateHosts);
        const session = await this.session(target, signal);
        const reqOptions = signal === undefined ? undefined : { signal };
        try {
            const result = await session.request(
                "render-extract",
                {
                    allowPrivateHosts,
                    ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
                    url: input.url,
                    ...(input.waitMs === undefined ? {} : { waitMs: input.waitMs }),
                },
                reqOptions,
            );
            await this.store.action(target, "service:render-extract", true);
            return result;
        } catch (error) {
            await this.store.action(target, "service:render-extract", false);
            throw error;
        }
    }

    async input(
        target: BrowserTarget,
        args: ExtensionJsonValue | undefined,
        signal?: AbortSignal,
    ): Promise<ExtensionJsonValue> {
        signal?.throwIfAborted();
        const session = await this.existing(target);
        if (!session) throw new Error("Open the browser first.");
        if (
            !args ||
            typeof args !== "object" ||
            Array.isArray(args) ||
            typeof args.type !== "string"
        )
            throw new Error("Invalid browser input.");
        const action = "viewer:" + args.type;
        const log = args.type !== "move" && args.type !== "resize";
        try {
            const result = await session.request(
                "input",
                args,
                signal === undefined ? undefined : { signal },
            );
            if (log) await this.store.action(target, action, true);
            return result;
        } catch (error) {
            if (log) await this.store.action(target, action, false);
            throw error;
        }
    }

    close(target: BrowserTarget, signal?: AbortSignal): Promise<void> {
        return this.#transition(target, () => {
            signal?.throwIfAborted();
            return this.#close(target);
        });
    }

    #close(target: BrowserTarget): Promise<void> {
        return closeCachedSession(this.#sessions, identity(target));
    }

    async removeProfile(target: BrowserTarget): Promise<void> {
        await this.#transition(target, async () => {
            await this.#close(target);
            const helper = await this.#helper(target);
            try {
                await helper.request("profile-delete");
            } finally {
                await helper.close();
            }
            await this.credentials.clear(target);
            await this.store.removeProfile(target);
        });
    }

    async files(
        target: BrowserTarget,
        signal?: AbortSignal,
    ): Promise<{ directory: string; entries: { path: string; bytes: number }[] }> {
        return this.#transition(target, async () => {
            signal?.throwIfAborted();
            const current = await this.existing(target);
            const helper = current ?? (await this.#helper(target, signal));
            try {
                return (await helper.request("files", null, { signal })) as {
                    directory: string;
                    entries: { path: string; bytes: number }[];
                };
            } finally {
                if (!current) await helper.close();
            }
        });
    }

    async #source(target: BrowserTarget, name: string, signal?: AbortSignal) {
        const files = await this.files(target, signal);
        if (!files.entries.some((file) => file.path === name))
            throw new Error("Browser output file not found.");
        return { instance: target.instance, workspace: files.directory, path: "./" + name };
    }

    async exportFile(
        target: BrowserTarget,
        name: string,
        workspace: string,
        destination: string,
        signal?: AbortSignal,
    ): Promise<ExtensionJsonValue> {
        if (
            !destination ||
            destination.startsWith("/") ||
            destination.includes("\\") ||
            destination.split("/").some((part) => part === "..") ||
            posix.isAbsolute(destination)
        )
            throw new Error("Destination must be a relative path in the model workspace.");
        const artifacts = requireCapability(this.context.capabilities.artifacts, "artifacts");
        const source = await this.#source(target, name, signal);
        signal?.throwIfAborted();
        const transfer = await artifacts.startTransfer({
            authorityInstance: target.instance,
            source,
            target: {
                instance: target.instance,
                workspace,
                path: "./" + destination.replace(/^\.\//, ""),
            },
        });
        const completed = await artifacts.waitForTransfer(transfer.transfer.transferId);
        if (completed.status !== "completed")
            throw new Error(completed.failure?.message ?? "Browser file export failed.");
        return { path: destination, bytes: completed.transferredBytes };
    }

    async shareFile(
        target: BrowserTarget,
        name: string,
        signal?: AbortSignal,
    ): Promise<ExtensionJsonValue> {
        const artifacts = requireCapability(this.context.capabilities.artifacts, "artifacts");
        const share = await artifacts.createShare({
            authorityInstance: target.instance,
            source: await this.#source(target, name, signal),
            expiresInSeconds: 300,
        });
        return { url: share.url, name: share.downloadName };
    }

    async retire(instance?: string): Promise<void> {
        const keys = new Set<string>([...this.#sessions.keys(), ...this.#transitions.keys()]);
        const targets: BrowserTarget[] = [];
        for (const key of keys) {
            const [sessionInstance, profile] = JSON.parse(key) as [string, string];
            if (instance === undefined || sessionInstance === instance) {
                targets.push({ instance: sessionInstance, profile });
            }
        }
        await Promise.allSettled(
            targets.map((target) => this.#transition(target, () => this.#close(target))),
        );
    }
}
