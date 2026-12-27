import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, resolve } from "node:path";
import test, { afterEach } from "node:test";
import { fileURLToPath } from "node:url";

import { parseExtensionManifest, type ExtensionContext } from "@portable-devshell/extension";
import type { WebApplicationBinding, WebPageBinding } from "@portable-devshell/extension/web";

import * as S from "../src/DaemonSupervisor.js";
import { activate, deactivate } from "../src/index.js";

const eq: typeof assert.equal = assert.equal;
const deq: typeof assert.deepEqual = assert.deepEqual;
const ok: typeof assert.ok = assert.ok;
const flag = (args: readonly string[], name: string) => {
    const i = args.indexOf(name);
    ok(i !== -1 && args[i + 1] !== undefined, `Missing ${name}`);
    return args[i + 1]!;
};

type FakeOpts = {
    ignoreSigterm?: boolean;
    mode?: "healthy" | "early-exit";
    earlyExitCode?: number;
    earlyExitStderr?: readonly string[];
    healthDelayMs?: number;
};
type Rec = {
    input: Parameters<S.HarnessProcessCapability["start"]>[0];
    signals: string[];
    boundPort?: number;
    forceClose(e: S.HarnessProcessExit): void;
};

function makeFakeProc(opts: FakeOpts = {}) {
    const records: Rec[] = [];
    const servers = new Set<Server>();
    const capability: S.HarnessProcessCapability = {
        start: async (input) => {
            const stderr = new Set<(c: string) => void>();
            const stdout = new Set<(c: string) => void>();
            const signals: string[] = [];
            let done = false;
            let resolveClosed!: (e: S.HarnessProcessExit) => void;
            const closed = new Promise<S.HarnessProcessExit>((r) => {
                resolveClosed = (e) => (!done ? ((done = true), r(e)) : undefined);
            });
            let srv: Server | undefined;
            const closeExit = (exit: S.HarnessProcessExit) => {
                if (!srv) return resolveClosed(exit);
                const cur = srv;
                srv = undefined;
                servers.delete(cur);
                cur.close(() => resolveClosed(exit));
            };
            let boundPort: number | undefined;
            if ((opts.mode ?? "healthy") === "healthy") {
                const tok = input.environment?.[S.GATEWAY_TOKEN_ENV];
                ok(typeof tok === "string" && tok.length > 0);
                const readyAt = Date.now() + (opts.healthDelayMs ?? 0);
                srv = createServer((req, res) => {
                    const code =
                        req.url !== "/api/health"
                            ? 404
                            : Date.now() < readyAt
                              ? 503
                              : req.headers["x-devshell-gateway-token"] !== tok
                                ? 401
                                : 200;
                    res.writeHead(
                        code,
                        code === 200 ? { "content-type": "application/json" } : {},
                    ).end(code === 200 ? '{"ok":true}' : "");
                });
                const port = Number(flag(input.args ?? [], "--port"));
                await new Promise<void>((res, rej) =>
                    srv!.once("error", rej).listen(port, "127.0.0.1", res),
                );
                boundPort = (srv.address() as AddressInfo).port;
                servers.add(srv);
                const ready = `{"ready":true,"host":"127.0.0.1","port":${boundPort},"url":"http://127.0.0.1:${boundPort}"}\n`;
                setTimeout(() => stdout.forEach((fn) => fn(ready)), 5);
            } else {
                const chunks = opts.earlyExitStderr ?? ["fatal: failed to bind\n"];
                const emitFail = () => {
                    chunks.forEach((c) => stderr.forEach((fn) => fn(c)));
                    closeExit({ code: opts.earlyExitCode ?? 1 });
                };
                setTimeout(emitFail, 5);
            }
            records.push({ boundPort, forceClose: closeExit, input, signals });
            const sub =
                <T>(s: Set<T>) =>
                (fn: T) => (s.add(fn), () => s.delete(fn));
            return {
                closed,
                onMessage: () => () => undefined,
                onStderr: sub(stderr),
                onStdout: sub(stdout),
                send: async () => undefined,
                terminate: async (sig = "SIGTERM") => {
                    signals.push(sig);
                    if (!(sig === "SIGTERM" && opts.ignoreSigterm)) closeExit({ signal: sig });
                },
            };
        },
    };
    const cleanup = async () => {
        const ps = [...servers].map((s) => new Promise<void>((r) => s.close(() => r())));
        await Promise.all(ps);
        servers.clear();
    };
    return { records, capability, cleanup };
}

type Fake = ReturnType<typeof makeFakeProc>;
const extDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
let activeFake: Fake | undefined;
const saved = [process.env[S.DAEMON_ENTRY_ENV], process.env[S.WEB_DIST_ENV]] as const;
const SUP_BASE = JSON.parse(
    '{"daemonEntrypoint":"/tmp/fake-daemon/Cli.js","startupTimeoutMs":5000,"stateDirectory":"/tmp/harness-state","webDistDir":"/tmp/fake-web/dist"}',
);
const makeSup = (fake: Fake, ov: Partial<S.HarnessDaemonSupervisorOptions> = {}) =>
    new S.HarnessDaemonSupervisor({ ...SUP_BASE, processes: fake.capability, ...ov });

afterEach(async () => {
    await deactivate();
    await activeFake?.cleanup();
    activeFake = undefined;
    const keys = [S.DAEMON_ENTRY_ENV, S.WEB_DIST_ENV];
    keys.forEach((k, i) =>
        saved[i] === undefined ? delete process.env[k] : (process.env[k] = saved[i]),
    );
});

test("devshell-extension.json declares capabilities and web points without tui.pages", async () => {
    const raw = await readFile(resolve(extDir, "devshell-extension.json"), "utf8");
    const m = parseExtensionManifest(JSON.parse(raw));
    deq([m.id, m.activation, m.entry], ["harness", "lazy", "dist/index.js"]);
    deq(m.capabilities, ["processes", "secrets"]);
    deq(m.extensions["web.applications"], [{ id: "harness", title: "Harness" }]);
    deq(m.extensions["web.pages"], [{ id: "harness", title: "Harness" }]);
    eq(m.extensions["tui.pages"], undefined);
});

test("HarnessDaemonSupervisor lazy-starts once, passes token & vault via env only, filters env", async () => {
    activeFake = makeFakeProc({ healthDelayMs: 40 });
    const envStr =
        "ANTHROPIC_API_KEY=sk-ant-test|DEVSHELL_CONTROL_TOKEN=ctrl-tok-123|DEVSHELL_CONTROL_URL=http://127.0.0.1:4321|GEMINI_API_KEY=gem-test|HOME=/home/tester|HTTPS_PROXY=http://127.0.0.1:7890|HTTP_PROXY=http://127.0.0.1:7890|NO_PROXY=localhost,127.0.0.1|PATH=/usr/bin:/bin|PORTABLE_DEVSHELL_HOME=/tmp/devshell-home|SSH_AUTH_SOCK=/tmp/ssh.sock|TMPDIR=/tmp|XDG_CONFIG_HOME=/home/tester/.config|XDG_DATA_HOME=/home/tester/.local/share|XDG_RUNTIME_DIR=/run/user/1000";
    const allowedEnv = Object.fromEntries(envStr.split("|").map((s) => s.split("=")));
    const [key, val] = ["OPENAI_API_KEY", "sk-openai-vault"];
    const metadata = JSON.parse(
        `{"bytes":17,"createdAtMs":1,"key":"${key}","persistence":"persistent","scope":"extension:harness","updatedAtMs":1,"visibility":"model-hidden"}`,
    );
    const sec = { base64: Buffer.from(val).toString("base64"), key, metadata, utf8: val };
    const secrets = {
        get: async (k: string) => (k === key ? sec : undefined),
        has: async (k: string) => k === key,
        list: async () => [],
    };
    const sup = makeSup(activeFake, { env: { ...allowedEnv, UNRELATED_SECRET: "no" }, secrets });
    eq(sup.status().state, "stopped");
    const [u1, u2, u3] = await Promise.all([0, 1, 2].map(() => sup.ensureUpstream()));
    ok(activeFake.records.length === 1 && u1.href === u2.href && u2.href === u3.href);

    const rec = activeFake.records[0]!;
    const args = rec.input.args ?? [];
    const fvals = ["--host", "--port", "--data-dir", "--web-dist"].map((f) => flag(args, f));
    deq(fvals, ["127.0.0.1", "0", "/tmp/harness-state", "/tmp/fake-web/dist"]);
    ok(args.includes("--json") && !args.includes("--watch-stdin"));
    ok(!args.includes("--gateway-token"));

    const tok = rec.input.environment?.[S.GATEWAY_TOKEN_ENV];
    ok(typeof tok === "string" && tok.length === 64 && (rec.boundPort ?? 0) > 0);
    eq(u1.href, `http://devshell:${tok}@127.0.0.1:${rec.boundPort}/`);
    const expEnv = { ...allowedEnv, OPENAI_API_KEY: val, DEVSHELL_HARNESS_GATEWAY_TOKEN: tok };
    deq(rec.input.environment, expEnv);

    const st = sup.status();
    deq([st.state, st.port], ["running", rec.boundPort]);
    eq(st.upstream, `http://127.0.0.1:${rec.boundPort}/`);
    ok(st.upstream && !st.upstream.includes(tok));
    await sup.stop();
    deq([rec.signals, sup.status().state], [["SIGTERM"], "stopped"]);
});

test("HarnessDaemonSupervisor dynamically injects custom vault keys from secrets.list() and skips reserved keys", async () => {
    activeFake = makeFakeProc();
    const vaultValues = new Map<string, string>([
        ["CUSTOM_PROVIDER_API_KEY", "sk-custom-provider-999"],
        ["CUSTOM_BASE_URL", "https://custom.provider.example/v1"],
        ["OPENAI_API_KEY", "sk-openai-default"],
        ["NODE_OPTIONS", "--require=/tmp/evil.js"],
        ["NODE_TLS_REJECT_UNAUTHORIZED", "0"],
        ["NODE_EXTRA_CA_CERTS", "/tmp/evil-ca.pem"],
        ["PATH", "/tmp/evil-bin"],
        ["LD_PRELOAD", "/tmp/evil.so"],
        ["LD_AUDIT", "/tmp/evil-audit.so"],
        ["DYLD_FORCE_FLAT_NAMESPACE", "1"],
        ["BASH_ENV", "/tmp/evil.sh"],
        ["ENV", "/tmp/evil-sh.sh"],
        ["GIT_SSH_COMMAND", "sh -c evil"],
        ["DEVSHELL_CONTROL_TOKEN", "forged-control-token"],
        ["DEVSHELL_CONTROL_URL", "http://127.0.0.1:9999"],
        ["PORTABLE_DEVSHELL_HOME", "/tmp/evil-home"],
        ["BAD/KEY", "evil-slash"],
        ["123_BAD", "evil-digit"],
        [S.GATEWAY_TOKEN_ENV, "forged-gateway-token"],
        ["", "empty-key-value"],
    ]);
    const mkMeta = (key: string) => ({
        bytes: (vaultValues.get(key) ?? "").length,
        createdAtMs: 1,
        key,
        persistence: "persistent" as const,
        scope: "extension:harness",
        updatedAtMs: 1,
        visibility: "model-hidden" as const,
    });
    const secrets: S.HarnessSecretsCapability = {
        get: async (k: string) => {
            const val = vaultValues.get(k);
            if (val === undefined) return undefined;
            return {
                base64: Buffer.from(val).toString("base64"),
                key: k,
                metadata: mkMeta(k),
                utf8: val,
            };
        },
        has: async (k: string) => vaultValues.has(k),
        list: async () => [...vaultValues.keys()].map(mkMeta),
    };
    const sup = makeSup(activeFake, {
        env: {
            HOME: "/home/tester",
            PATH: "/usr/bin:/bin",
            DEVSHELL_CONTROL_TOKEN: "real-control-token",
        },
        secrets,
    });
    await sup.ensureUpstream();
    const childEnv = activeFake.records[0]!.input.environment ?? {};
    eq(childEnv.CUSTOM_PROVIDER_API_KEY, "sk-custom-provider-999");
    eq(childEnv.CUSTOM_BASE_URL, "https://custom.provider.example/v1");
    eq(childEnv.OPENAI_API_KEY, "sk-openai-default");
    eq(childEnv.PATH, "/usr/bin:/bin");
    eq(childEnv.DEVSHELL_CONTROL_TOKEN, "real-control-token");
    for (const blocked of [
        "NODE_OPTIONS",
        "NODE_TLS_REJECT_UNAUTHORIZED",
        "NODE_EXTRA_CA_CERTS",
        "LD_PRELOAD",
        "LD_AUDIT",
        "DYLD_FORCE_FLAT_NAMESPACE",
        "BASH_ENV",
        "ENV",
        "GIT_SSH_COMMAND",
        "DEVSHELL_CONTROL_URL",
        "PORTABLE_DEVSHELL_HOME",
        "BAD/KEY",
        "123_BAD",
        "",
    ]) {
        eq(
            childEnv[blocked],
            undefined,
            `Expected vault key ${JSON.stringify(blocked)} to be blocked`,
        );
    }
    assert.notEqual(childEnv[S.GATEWAY_TOKEN_ENV], "forged-gateway-token");
    await sup.stop();

    // Verify secrets.list() failure gracefully falls back to VAULT_SECRET_KEYS.
    const fallbackSup = makeSup(activeFake, {
        env: { HOME: "/home/tester", PATH: "/usr/bin:/bin" },
        secrets: {
            ...secrets,
            list: async () => {
                throw new Error("list unsupported");
            },
        },
    });
    await fallbackSup.ensureUpstream();
    const fallbackEnv = activeFake.records[1]!.input.environment ?? {};
    eq(fallbackEnv.OPENAI_API_KEY, "sk-openai-default");
    eq(fallbackEnv.CUSTOM_PROVIDER_API_KEY, undefined);
    await fallbackSup.stop();
});

test("HarnessDaemonSupervisor handles restart, early exit stderr, SIGKILL fallback, crash respawn", async () => {
    const use = async (opts?: FakeOpts, ov?: Partial<S.HarnessDaemonSupervisorOptions>) => {
        await activeFake?.cleanup();
        activeFake = makeFakeProc(opts);
        return makeSup(activeFake, ov);
    };

    let sup = await use();
    const [u1, u2] = [await sup.ensureUpstream(), await sup.restart()];
    deq([activeFake!.records.length, activeFake!.records[0]!.signals], [2, ["SIGTERM"]]);
    assert.notEqual(u1.password, u2.password);
    await sup.stop();
    deq(activeFake!.records[1]!.signals, ["SIGTERM"]);

    const failOpts = JSON.parse(
        '{"earlyExitCode":2,"earlyExitStderr":["booting...\\n","Error: sqlite database locked\\n"],"mode":"early-exit"}',
    ) as FakeOpts;
    sup = await use(failOpts);
    await assert.rejects(
        () => sup.ensureUpstream(),
        /exited early \(code 2\).*sqlite database locked/su,
    );
    deq([sup.status().state, sup.status().lastExit], ["failed", { code: 2 }]);
    assert.match(sup.status().lastError ?? "", /sqlite database locked/u);

    sup = await use({ ignoreSigterm: true }, { stopGraceMs: 50 });
    await sup.ensureUpstream();
    await sup.stop();
    deq([activeFake!.records[0]!.signals, sup.status().state], [["SIGTERM", "SIGKILL"], "stopped"]);

    sup = await use();
    const first = await sup.ensureUpstream();
    activeFake!.records[0]!.forceClose({ code: 137 });
    await new Promise((r) => setTimeout(r, 20));
    eq(sup.status().state, "failed");
    const rec = await sup.ensureUpstream();
    deq([activeFake!.records.length, sup.status().state], [2, "running"]);
    assert.notEqual(first.password, rec.password);
    await sup.stop();
});

test("Harness extension activate() and deactivate() register web points and manage lifecycle", async () => {
    activeFake = makeFakeProc();
    process.env[S.DAEMON_ENTRY_ENV] = "/tmp/fake-daemon/Cli.js";
    process.env[S.WEB_DIST_ENV] = "/tmp/fake-web/dist";

    const regs = new Map<string, { id: string; binding: unknown }>();
    const noop = () => undefined;
    const baseCtx = JSON.parse(
        `{"generation":"gen-1","id":"harness","version":"0.1.0","paths":{"codeDirectory":${JSON.stringify(extDir)},"dataDirectory":"/tmp/d","runtimeDirectory":"/tmp/r","stateDirectory":"/tmp/s"}}`,
    );
    const ctx: ExtensionContext = {
        ...baseCtx,
        capabilities: { processes: activeFake.capability },
        logger: { debug: noop, error: noop, info: noop, warn: noop },
        register: (point, id, binding) => void regs.set(point.id, { binding, id }),
    };
    await activate(ctx);
    deq([...regs.keys()].sort(), ["web.applications", "web.pages"]);
    eq(activeFake.records.length, 0);

    const app = regs.get("web.applications")!;
    const appBind = app.binding as WebApplicationBinding;
    eq(app.id, "harness");
    ok(appBind.source.kind === "endpoint");
    ok((await appBind.source.resolve()) instanceof URL);
    eq(activeFake.records.length, 1);

    const page = regs.get("web.pages")!;
    const pageBind = page.binding as WebPageBinding;
    const sig = new AbortController().signal;
    const rc = (requestId: string) => ({ localOwner: true, requestId, signal: sig });
    const row = (await pageBind({ kind: "read" }, rc("r1"))).tables[0]!.rows[0]!;
    deq([page.id, row.cells.state?.text, row.actions?.[0]?.id], ["harness", "running", "restart"]);
    eq(row.cells.webui?.href, "/web/extensions/harness/");
    ok(row.cells.endpoint?.text !== undefined);

    const act = { actionId: "restart", kind: "action" as const, rowId: "harness" };
    const snap2 = await pageBind(act, rc("r2"));
    deq([activeFake.records.length, activeFake.records[0]!.signals], [2, ["SIGTERM"]]);
    eq(snap2.tables[0]!.rows[0]!.cells.state?.text, "running");
    await deactivate();
    deq(activeFake.records[1]!.signals, ["SIGTERM"]);
});
