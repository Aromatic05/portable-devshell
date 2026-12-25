import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, resolve } from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
    parseExtensionManifest,
    type ExtensionContext,
    type ExtensionPoint,
    type ExtensionPointDeclaration,
} from "@portable-devshell/extension";
import type { WebApplicationBinding, WebPageBinding } from "@portable-devshell/extension/web";

import {
    DAEMON_ENTRY_ENV,
    GATEWAY_TOKEN_ENV,
    HarnessDaemonSupervisor,
    WEB_DIST_ENV,
    type HarnessManagedProcess,
    type HarnessProcessCapability,
    type HarnessProcessExit,
} from "../src/DaemonSupervisor.js";
import { activate, deactivate } from "../src/index.js";

type ProcessStartInput = Parameters<HarnessProcessCapability["start"]>[0];

interface FakeProcessRecord {
    readonly input: ProcessStartInput;
    readonly signals: string[];
    readonly boundPort?: number;
    emitStderr(chunk: string): void;
    forceClose(exit: HarnessProcessExit): void;
}

interface FakeProcessFactoryOptions {
    readonly ignoreSigterm?: boolean;
    readonly mode?: "healthy" | "early-exit" | "hang";
    readonly earlyExitCode?: number;
    readonly earlyExitStderr?: readonly string[];
    readonly healthDelayMs?: number;
}

class FakeProcessHarness {
    readonly records: FakeProcessRecord[] = [];
    readonly #servers = new Set<Server>();
    #options: FakeProcessFactoryOptions;

    constructor(options: FakeProcessFactoryOptions = {}) {
        this.#options = options;
    }

    setOptions(options: FakeProcessFactoryOptions): void {
        this.#options = options;
    }

    readonly capability: HarnessProcessCapability = {
        start: async (input: ProcessStartInput): Promise<HarnessManagedProcess> => {
            const stderrListeners = new Set<(chunk: string) => void>();
            const stdoutListeners = new Set<(chunk: string) => void>();
            const messageListeners = new Set<Parameters<HarnessManagedProcess["onMessage"]>[0]>();
            const signals: string[] = [];

            let resolveClosed!: (exit: HarnessProcessExit) => void;
            let closedResolved = false;
            const closed = new Promise<HarnessProcessExit>((resolvePromise) => {
                resolveClosed = (exit) => {
                    if (closedResolved) return;
                    closedResolved = true;
                    resolvePromise(exit);
                };
            });

            const emitStderr = (chunk: string) => {
                for (const listener of stderrListeners) listener(chunk);
            };
            const emitStdout = (chunk: string) => {
                for (const listener of stdoutListeners) listener(chunk);
            };

            let server: Server | undefined;
            const closeServerAndExit = (exit: HarnessProcessExit) => {
                if (server !== undefined) {
                    const current = server;
                    server = undefined;
                    this.#servers.delete(current);
                    current.close(() => resolveClosed(exit));
                } else {
                    resolveClosed(exit);
                }
            };

            const mode = this.#options.mode ?? "healthy";
            const ignoreSigterm = this.#options.ignoreSigterm ?? false;
            let boundPort: number | undefined;

            if (mode === "healthy") {
                const args = input.args ?? [];
                const requestedPort = Number(readFlag(args, "--port"));
                const token = input.environment?.[GATEWAY_TOKEN_ENV];
                assert.ok(
                    typeof token === "string" && token.length > 0,
                    `Expected ${GATEWAY_TOKEN_ENV} in child environment`,
                );
                const delayMs = this.#options.healthDelayMs ?? 0;
                const readyAt = Date.now() + delayMs;
                const httpServer = createServer((req, res) => {
                    if (req.url === "/api/health") {
                        if (Date.now() < readyAt) {
                            res.statusCode = 503;
                            res.end("booting");
                            return;
                        }
                        if (req.headers["x-devshell-gateway-token"] !== token) {
                            res.statusCode = 401;
                            res.end("unauthorized");
                            return;
                        }
                        res.statusCode = 200;
                        res.setHeader("content-type", "application/json");
                        res.end(JSON.stringify({ ok: true }));
                        return;
                    }
                    res.statusCode = 404;
                    res.end("not found");
                });
                await new Promise<void>((resolveListen, rejectListen) => {
                    httpServer.once("error", rejectListen);
                    httpServer.listen(requestedPort, "127.0.0.1", () => resolveListen());
                });
                boundPort = (httpServer.address() as AddressInfo).port;
                server = httpServer;
                this.#servers.add(httpServer);

                // Emit --json readiness line after listeners attach (omitting gatewayToken per B-3)
                const portToEmit = boundPort;
                setTimeout(() => {
                    emitStdout(
                        `${JSON.stringify({
                            ready: true,
                            host: "127.0.0.1",
                            port: portToEmit,
                            url: `http://127.0.0.1:${portToEmit}`,
                        })}\n`,
                    );
                }, 5);
            } else if (mode === "early-exit") {
                const chunks = this.#options.earlyExitStderr ?? ["fatal: failed to bind\n"];
                const code = this.#options.earlyExitCode ?? 1;
                setTimeout(() => {
                    for (const chunk of chunks) emitStderr(chunk);
                    closeServerAndExit({ code });
                }, 5);
            }

            const record: FakeProcessRecord = {
                boundPort,
                emitStderr,
                forceClose: closeServerAndExit,
                input,
                signals,
            };
            this.records.push(record);

            return {
                closed,
                onMessage: (listener) => {
                    messageListeners.add(listener);
                    return () => messageListeners.delete(listener);
                },
                onStderr: (listener) => {
                    stderrListeners.add(listener);
                    return () => stderrListeners.delete(listener);
                },
                onStdout: (listener) => {
                    stdoutListeners.add(listener);
                    return () => stdoutListeners.delete(listener);
                },
                send: async () => undefined,
                terminate: async (signal = "SIGTERM") => {
                    signals.push(signal);
                    if (signal === "SIGTERM" && ignoreSigterm) {
                        return;
                    }
                    closeServerAndExit({ signal });
                },
            };
        },
    };

    async cleanup(): Promise<void> {
        for (const server of this.#servers) {
            await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
        }
        this.#servers.clear();
    }
}

function readFlag(args: readonly string[], flag: string): string {
    const index = args.indexOf(flag);
    assert.notEqual(index, -1, `Expected CLI flag ${flag} in ${JSON.stringify(args)}`);
    const value = args[index + 1];
    assert.ok(value !== undefined, `Expected value after ${flag}`);
    return value;
}

const extensionDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");

describe("devshell-extension.json manifest", () => {
    it("declares processes and secrets capabilities and web points without tui.pages", async () => {
        const raw = JSON.parse(
            await readFile(resolve(extensionDir, "devshell-extension.json"), "utf8"),
        );
        const manifest = parseExtensionManifest(raw);
        assert.equal(manifest.id, "harness");
        assert.equal(manifest.activation, "lazy");
        assert.equal(manifest.entry, "dist/index.js");
        assert.deepEqual(manifest.capabilities, ["processes", "secrets"]);
        assert.deepEqual(manifest.extensions["web.applications"], [
            { id: "harness", title: "Harness" },
        ]);
        assert.deepEqual(manifest.extensions["web.pages"], [{ id: "harness", title: "Harness" }]);
        assert.equal(manifest.extensions["tui.pages"], undefined);
    });
});

describe("HarnessDaemonSupervisor", () => {
    let fake: FakeProcessHarness | undefined;

    afterEach(async () => {
        await fake?.cleanup();
        fake = undefined;
    });

    it("lazy-starts once with --port 0 --json, passes gatewayToken & vault secrets via env only, and inherits allowed env keys", async () => {
        fake = new FakeProcessHarness({ healthDelayMs: 40 });
        const supervisor = new HarnessDaemonSupervisor({
            daemonEntrypoint: "/tmp/fake-daemon/Cli.js",
            env: {
                ANTHROPIC_API_KEY: "sk-ant-test",
                DEVSHELL_CONTROL_TOKEN: "ctrl-tok-123",
                DEVSHELL_CONTROL_URL: "http://127.0.0.1:4321",
                GEMINI_API_KEY: "gem-test",
                HOME: "/home/tester",
                HTTPS_PROXY: "http://127.0.0.1:7890",
                HTTP_PROXY: "http://127.0.0.1:7890",
                NO_PROXY: "localhost,127.0.0.1",
                OPENAI_API_KEY: "sk-openai-test",
                PATH: "/usr/bin:/bin",
                PORTABLE_DEVSHELL_HOME: "/tmp/devshell-home",
                SSH_AUTH_SOCK: "/tmp/ssh.sock",
                TMPDIR: "/tmp",
                UNRELATED_SECRET: "must-not-leak",
                XDG_CONFIG_HOME: "/home/tester/.config",
                XDG_DATA_HOME: "/home/tester/.local/share",
                XDG_RUNTIME_DIR: "/run/user/1000",
            },
            processes: fake.capability,
            secrets: {
                get: async (key: string) =>
                    key === "AROMATIC_API_KEY"
                        ? {
                              base64: Buffer.from("sk-aromatic-vault").toString("base64"),
                              key,
                              metadata: {
                                  bytes: 17,
                                  createdAtMs: 1,
                                  key,
                                  persistence: "persistent" as const,
                                  scope: "extension:harness",
                                  updatedAtMs: 1,
                                  visibility: "model-hidden" as const,
                              },
                              utf8: "sk-aromatic-vault",
                          }
                        : undefined,
                has: async (key: string) => key === "AROMATIC_API_KEY",
                list: async () => [],
            },
            startupTimeoutMs: 5_000,
            stateDirectory: "/tmp/harness-state",
            webDistDir: "/tmp/fake-web/dist",
        });

        assert.equal(supervisor.status().state, "stopped");
        assert.equal(fake.records.length, 0);

        const [url1, url2, url3] = await Promise.all([
            supervisor.ensureUpstream(),
            supervisor.ensureUpstream(),
            supervisor.ensureUpstream(),
        ]);

        assert.equal(fake.records.length, 1);
        assert.equal(url1.toString(), url2.toString());
        assert.equal(url2.toString(), url3.toString());

        const record = fake.records[0]!;
        const args = record.input.args ?? [];
        assert.equal(readFlag(args, "--host"), "127.0.0.1");
        assert.equal(readFlag(args, "--port"), "0");
        assert.equal(readFlag(args, "--data-dir"), "/tmp/harness-state");
        assert.equal(readFlag(args, "--web-dist"), "/tmp/fake-web/dist");
        assert.ok(args.includes("--json"), "must pass --json");
        assert.ok(
            !args.includes("--watch-stdin"),
            "must NOT pass --watch-stdin because Control spawns processes with stdio[0]='ignore'",
        );
        assert.ok(
            !args.includes("--gateway-token"),
            "gatewayToken must NEVER be passed via process argv (B-3)",
        );

        const token = record.input.environment?.[GATEWAY_TOKEN_ENV];
        assert.ok(typeof token === "string" && token.length === 64);
        assert.ok(record.boundPort !== undefined && record.boundPort > 0);
        assert.equal(url1.toString(), `http://devshell:${token}@127.0.0.1:${record.boundPort}/`);

        assert.deepEqual(record.input.environment, {
            ANTHROPIC_API_KEY: "sk-ant-test",
            AROMATIC_API_KEY: "sk-aromatic-vault",
            DEVSHELL_CONTROL_TOKEN: "ctrl-tok-123",
            DEVSHELL_CONTROL_URL: "http://127.0.0.1:4321",
            DEVSHELL_HARNESS_GATEWAY_TOKEN: token,
            GEMINI_API_KEY: "gem-test",
            HOME: "/home/tester",
            HTTPS_PROXY: "http://127.0.0.1:7890",
            HTTP_PROXY: "http://127.0.0.1:7890",
            NO_PROXY: "localhost,127.0.0.1",
            OPENAI_API_KEY: "sk-openai-test",
            PATH: "/usr/bin:/bin",
            PORTABLE_DEVSHELL_HOME: "/tmp/devshell-home",
            SSH_AUTH_SOCK: "/tmp/ssh.sock",
            TMPDIR: "/tmp",
            XDG_CONFIG_HOME: "/home/tester/.config",
            XDG_DATA_HOME: "/home/tester/.local/share",
            XDG_RUNTIME_DIR: "/run/user/1000",
        });

        const status = supervisor.status();
        assert.equal(status.state, "running");
        assert.equal(status.port, record.boundPort);
        assert.equal(status.upstream, `http://127.0.0.1:${record.boundPort}/`);
        assert.ok(!status.upstream.includes(token), "status().upstream must not leak gatewayToken");

        await supervisor.stop();
        assert.deepEqual(record.signals, ["SIGTERM"]);
        assert.equal(supervisor.status().state, "stopped");
    });

    it("restarts daemon with a fresh token and terminates the previous process", async () => {
        fake = new FakeProcessHarness();
        const supervisor = new HarnessDaemonSupervisor({
            daemonEntrypoint: "/tmp/fake-daemon/Cli.js",
            processes: fake.capability,
            startupTimeoutMs: 5_000,
            stateDirectory: "/tmp/harness-state",
            webDistDir: "/tmp/fake-web/dist",
        });

        const firstUrl = await supervisor.ensureUpstream();
        const secondUrl = await supervisor.restart();

        assert.equal(fake.records.length, 2);
        assert.deepEqual(fake.records[0]!.signals, ["SIGTERM"]);
        assert.notEqual(firstUrl.password, secondUrl.password);
        assert.equal(supervisor.status().state, "running");

        await supervisor.stop();
        assert.deepEqual(fake.records[1]!.signals, ["SIGTERM"]);
    });

    it("captures stderr tail on early daemon exit and marks status failed", async () => {
        fake = new FakeProcessHarness({
            earlyExitCode: 2,
            earlyExitStderr: ["booting daemon...\n", "Error: sqlite database locked\n"],
            mode: "early-exit",
        });
        const supervisor = new HarnessDaemonSupervisor({
            daemonEntrypoint: "/tmp/fake-daemon/Cli.js",
            processes: fake.capability,
            startupTimeoutMs: 5_000,
            stateDirectory: "/tmp/harness-state",
            webDistDir: "/tmp/fake-web/dist",
        });

        await assert.rejects(
            async () => await supervisor.ensureUpstream(),
            (error: unknown) => {
                assert.ok(error instanceof Error);
                assert.match(error.message, /exited early \(code 2\)/u);
                assert.match(error.message, /sqlite database locked/u);
                return true;
            },
        );

        const status = supervisor.status();
        assert.equal(status.state, "failed");
        assert.deepEqual(status.lastExit, { code: 2 });
        assert.match(status.lastError ?? "", /sqlite database locked/u);
    });

    it("falls back to SIGKILL when SIGTERM is ignored during stop()", async () => {
        fake = new FakeProcessHarness({ ignoreSigterm: true });
        const supervisor = new HarnessDaemonSupervisor({
            daemonEntrypoint: "/tmp/fake-daemon/Cli.js",
            processes: fake.capability,
            startupTimeoutMs: 5_000,
            stateDirectory: "/tmp/harness-state",
            stopGraceMs: 50,
            webDistDir: "/tmp/fake-web/dist",
        });

        await supervisor.ensureUpstream();
        await supervisor.stop();

        assert.deepEqual(fake.records[0]!.signals, ["SIGTERM", "SIGKILL"]);
        assert.equal(supervisor.status().state, "stopped");
    });

    it("respawns cleanly on next ensureUpstream() after unexpected process crash", async () => {
        fake = new FakeProcessHarness();
        const supervisor = new HarnessDaemonSupervisor({
            daemonEntrypoint: "/tmp/fake-daemon/Cli.js",
            processes: fake.capability,
            startupTimeoutMs: 5_000,
            stateDirectory: "/tmp/harness-state",
            webDistDir: "/tmp/fake-web/dist",
        });

        const firstUrl = await supervisor.ensureUpstream();
        fake.records[0]!.forceClose({ code: 137 });
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 20));
        assert.equal(supervisor.status().state, "failed");

        const recoveredUrl = await supervisor.ensureUpstream();
        assert.equal(fake.records.length, 2);
        assert.notEqual(firstUrl.password, recoveredUrl.password);
        assert.equal(supervisor.status().state, "running");

        await supervisor.stop();
    });
});

describe("Harness extension activate() and deactivate()", () => {
    let fake: FakeProcessHarness | undefined;
    const savedDaemonEntry = process.env[DAEMON_ENTRY_ENV];
    const savedWebDist = process.env[WEB_DIST_ENV];

    afterEach(async () => {
        await deactivate();
        await fake?.cleanup();
        fake = undefined;
        if (savedDaemonEntry === undefined) delete process.env[DAEMON_ENTRY_ENV];
        else process.env[DAEMON_ENTRY_ENV] = savedDaemonEntry;
        if (savedWebDist === undefined) delete process.env[WEB_DIST_ENV];
        else process.env[WEB_DIST_ENV] = savedWebDist;
    });

    it("registers web.applications and web.pages without tui.pages, lazy-starts, restarts, and stops", async () => {
        fake = new FakeProcessHarness();
        process.env[DAEMON_ENTRY_ENV] = "/tmp/fake-daemon/Cli.js";
        process.env[WEB_DIST_ENV] = "/tmp/fake-web/dist";

        const registrations = new Map<string, { id: string; binding: unknown }>();
        const context: ExtensionContext = {
            capabilities: {
                processes: fake.capability,
            },
            generation: "gen-1",
            id: "harness",
            logger: {
                debug: () => undefined,
                error: () => undefined,
                info: () => undefined,
                warn: () => undefined,
            },
            paths: {
                codeDirectory: extensionDir,
                dataDirectory: "/tmp/harness-data",
                runtimeDirectory: "/tmp/harness-runtime",
                stateDirectory: "/tmp/harness-state",
            },
            register<Declaration extends ExtensionPointDeclaration, Binding>(
                point: ExtensionPoint<Declaration, Binding>,
                id: string,
                binding: NoInfer<Binding>,
            ) {
                registrations.set(point.id, { binding, id });
            },
            version: "0.1.0",
        };

        await activate(context);

        assert.deepEqual(Array.from(registrations.keys()).sort(), [
            "web.applications",
            "web.pages",
        ]);
        assert.equal(registrations.has("tui.pages"), false);
        assert.equal(fake.records.length, 0, "daemon must not spawn during activate()");

        const appReg = registrations.get("web.applications")!;
        assert.equal(appReg.id, "harness");
        const appBinding = appReg.binding as WebApplicationBinding;
        assert.equal(appBinding.source.kind, "endpoint");
        const upstream = await appBinding.source.resolve();
        assert.ok(upstream instanceof URL);
        assert.equal(fake.records.length, 1);

        const pageReg = registrations.get("web.pages")!;
        assert.equal(pageReg.id, "harness");
        const pageBinding = pageReg.binding as WebPageBinding;
        const controller = new AbortController();

        const readSnapshot = await pageBinding(
            { kind: "read" },
            { localOwner: true, requestId: "req-1", signal: controller.signal },
        );
        const daemonRow = readSnapshot.tables[0]!.rows[0]!;
        assert.equal(daemonRow.cells.state?.text, "running");
        assert.equal(daemonRow.cells.webui?.href, "/web/extensions/harness/");
        assert.equal(daemonRow.actions?.[0]?.id, "restart");
        const initialEndpoint = daemonRow.cells.endpoint?.text;

        const restartedSnapshot = await pageBinding(
            { actionId: "restart", kind: "action", rowId: "harness" },
            { localOwner: true, requestId: "req-2", signal: controller.signal },
        );
        assert.equal(fake.records.length, 2);
        assert.deepEqual(fake.records[0]!.signals, ["SIGTERM"]);
        assert.equal(restartedSnapshot.tables[0]!.rows[0]!.cells.state?.text, "running");
        assert.ok(initialEndpoint !== undefined);

        await deactivate();
        assert.deepEqual(fake.records[1]!.signals, ["SIGTERM"]);
    });
});
