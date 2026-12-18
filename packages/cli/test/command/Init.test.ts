import assert from "node:assert/strict";
import { Readable } from "node:stream";
import test from "node:test";

import type { ConfigMcpPatch, ConfigView } from "@portable-devshell/shared";

import type { CliDispatchContext } from "../../src/command/Dispatch.js";
import { executeInit } from "../../src/command/Init.js";
import { buildClientSnippet } from "../../src/command/init/ClientSnippet.js";
import { parseInitCommand } from "../../src/command/init/Parse.js";

test("init starts stopped Control before reconciling first-run state through RPC", async () => {
    const calls: string[] = [];
    let view = configView({ enabled: false, instances: [], token: undefined });
    let renderedText = "";
    const context = {
        clients: {
            config: {
                async get() {
                    return view;
                },
                async update(request: { mcp?: ConfigMcpPatch }) {
                    calls.push("config.update");
                    assert.equal(request.mcp?.enabled, true);
                    assert.equal(request.mcp?.oauth2?.approval, "token");
                    assert.match(request.mcp?.oauth2?.token ?? "", /^ds_[A-Za-z0-9_-]{40,}$/u);
                    view = configView({
                        enabled: true,
                        instances: view.instances,
                        token: "********",
                    });
                    return {};
                },
            },
            async reconnect() {
                calls.push("reconnect");
            },
            instance: {
                async createInstance(draft: unknown) {
                    calls.push("instance.create");
                    assert.deepEqual(draft, {
                        mcp: {
                            auth: "oauth2",
                            oauth2: {
                                requiredScopes: ["mcp"],
                                resourceName: "local-pc",
                            },
                        },
                        name: "local-pc",
                        provider: "local",
                    });
                    view = configView({ token: "********" });
                    return { enabled: true, name: "local-pc" };
                },
            },
            runtime(instance: string) {
                return {
                    async start() {
                        calls.push(`start:${instance}`);
                        return readySnapshot(instance);
                    },
                };
            },
        },
        controlNegotiated: false,
        async lifecycle() {
            return {
                async start() {
                    calls.push("control.start");
                    return { instanceCount: 0, pid: 1, running: true };
                },
            };
        },
        async negotiate() {
            calls.push("negotiate");
        },
        stdin: Readable.from([]),
        stderr: { write() {} },
        writeValue(_value: unknown, text: string) {
            renderedText = text;
        },
    } as unknown as CliDispatchContext;

    assert.equal(await executeInit({ kind: "init" }, context), true);
    assert.deepEqual(calls, [
        "control.start",
        "reconnect",
        "negotiate",
        "config.update",
        "instance.create",
        "start:local-pc",
    ]);
    assert.match(renderedText, /Instance: local-pc \(ready\)/u);
    assert.match(renderedText, /http:\/\/127\.0\.0\.1:17890\/local-pc\/mcp/u);
    assert.match(renderedText, /ds_[A-Za-z0-9_-]{40,}/u);
});

test("init reconciles a running fresh-like Control through RPC without restarting it", async () => {
    const calls: string[] = [];
    let view = configView({ enabled: false, instances: [], token: undefined });
    let renderedText = "";
    const context = {
        clients: {
            config: {
                async get() {
                    return view;
                },
                async update(request: { mcp?: ConfigMcpPatch }) {
                    calls.push("config.update");
                    assert.equal(request.mcp?.enabled, true);
                    assert.equal(request.mcp?.oauth2?.approval, "token");
                    assert.match(request.mcp?.oauth2?.token ?? "", /^ds_[A-Za-z0-9_-]{40,}$/u);
                    view = configView({
                        enabled: true,
                        instances: view.instances,
                        token: "********",
                    });
                    return {};
                },
            },
            instance: {
                async createInstance(draft: unknown) {
                    calls.push("instance.create");
                    assert.deepEqual(draft, {
                        mcp: {
                            auth: "oauth2",
                            oauth2: {
                                requiredScopes: ["mcp"],
                                resourceName: "local-pc",
                            },
                        },
                        name: "local-pc",
                        provider: "local",
                    });
                    view = configView({ token: "********" });
                    return { enabled: true, name: "local-pc" };
                },
            },
            runtime(instance: string) {
                return {
                    async start() {
                        calls.push(`start:${instance}`);
                        return readySnapshot(instance);
                    },
                };
            },
        },
        controlNegotiated: true,
        async lifecycle() {
            throw new Error("running init must not restart Control");
        },
        async negotiate() {
            throw new Error("running init is already negotiated");
        },
        stdin: Readable.from([]),
        stderr: { write() {} },
        writeValue(_value: unknown, text: string) {
            renderedText = text;
        },
    } as unknown as CliDispatchContext;

    assert.equal(await executeInit({ kind: "init" }, context), true);
    assert.deepEqual(calls, ["config.update", "instance.create", "start:local-pc"]);
    assert.match(renderedText, /DevShell is initialized/u);
    assert.match(renderedText, /Stateless: http:\/\/127\.0\.0\.1:17890\/local-pc\/mcp\/stateless/u);
    assert.match(renderedText, /ds_[A-Za-z0-9_-]{40,}/u);
});

test("init preserves TUI approval and reuses an existing local instance", async () => {
    const calls: string[] = [];
    const view = configView({ token: "********" });
    view.mcp.oauth2 = { approval: "tui" };
    view.instances = [
        {
            ...view.instances[0]!,
            mcp: {
                ...view.instances[0]!.mcp,
                path: "/work-station/mcp",
            },
            name: "work-station",
        },
    ];
    let renderedText = "";
    const context = {
        clients: {
            config: {
                async get() {
                    return view;
                },
                async update() {
                    throw new Error("existing TUI approval must be preserved");
                },
            },
            instance: {
                async createInstance() {
                    throw new Error("existing local instance must be reused");
                },
            },
            runtime(instance: string) {
                return {
                    async start() {
                        calls.push(`start:${instance}`);
                        return readySnapshot(instance);
                    },
                };
            },
        },
        controlNegotiated: true,
        stdin: Readable.from([]),
        stderr: { write() {} },
        writeValue(_value: unknown, text: string) {
            renderedText = text;
        },
    } as unknown as CliDispatchContext;

    assert.equal(await executeInit({ kind: "init" }, context), true);
    assert.deepEqual(calls, ["start:work-station"]);
    assert.match(renderedText, /TUI approval \(existing configuration preserved\)/u);
    assert.doesNotMatch(renderedText, /ds_[A-Za-z0-9_-]{40,}/u);
});

test("fresh interactive init offers Access choices through the optional Access command", async () => {
    const calls: string[] = [];
    let view = configView({ enabled: false, instances: [], token: undefined });
    let output = "";
    const stdin = Readable.from(["2\n"]) as Readable & { isTTY: boolean };
    stdin.isTTY = true;
    const context = {
        clients: {
            cli: {
                async commands() {
                    return [{ id: "access" }];
                },
                async command(commandId: string, args: readonly string[], options: unknown) {
                    calls.push(`cli:${commandId}:${args.join(" ")}`);
                    assert.equal(commandId, "access");
                    assert.deepEqual(args, ["cloudflare"]);
                    assert.notEqual(options, undefined);
                    return {
                        kind: "text",
                        text: "Cloudflare tunnel configured.\n",
                    };
                },
            },
            config: {
                async get() {
                    return view;
                },
                async update() {
                    view = configView({
                        enabled: true,
                        instances: view.instances,
                        token: "********",
                    });
                    return {};
                },
            },
            instance: {
                async createInstance() {
                    view = configView({ token: "********" });
                    return { enabled: true, name: "local-pc" };
                },
            },
            runtime(instance: string) {
                return {
                    async start() {
                        return readySnapshot(instance);
                    },
                };
            },
        },
        controlNegotiated: true,
        outputFormat: "text",
        stdin,
        stderr: { write() {} },
        stdout: {
            write(chunk: string) {
                output += chunk;
            },
        },
        writeJson() {},
        writeValue(_value: unknown, text: string) {
            output += text;
        },
    } as unknown as CliDispatchContext;

    assert.equal(await executeInit({ kind: "init" }, context), true);
    assert.deepEqual(calls, ["cli:access:cloudflare"]);
    assert.match(output, /MCP access/u);
    assert.match(output, /1\. Already public/u);
    assert.match(output, /2\. Cloudflare Tunnel/u);
    assert.match(output, /3\. SSH reverse/u);
    assert.match(output, /Cloudflare tunnel configured\./u);
});

test("fresh interactive init silently skips Access when the Access command is absent", async () => {
    let view = configView({ enabled: false, instances: [], token: undefined });
    let output = "";
    const stdin = Readable.from([]) as Readable & { isTTY: boolean };
    stdin.isTTY = true;
    const context = {
        clients: {
            cli: {
                async commands() {
                    return [];
                },
                async command() {
                    throw new Error("Access must not be invoked");
                },
            },
            config: {
                async get() {
                    return view;
                },
                async update() {
                    view = configView({
                        enabled: true,
                        instances: view.instances,
                        token: "********",
                    });
                    return {};
                },
            },
            instance: {
                async createInstance() {
                    view = configView({ token: "********" });
                    return { enabled: true, name: "local-pc" };
                },
            },
            runtime(instance: string) {
                return {
                    async start() {
                        return readySnapshot(instance);
                    },
                };
            },
        },
        controlNegotiated: true,
        outputFormat: "text",
        stdin,
        stderr: { write() {} },
        stdout: {
            write(chunk: string) {
                output += chunk;
            },
        },
        writeValue(_value: unknown, text: string) {
            output += text;
        },
    } as unknown as CliDispatchContext;

    assert.equal(await executeInit({ kind: "init" }, context), true);
    assert.doesNotMatch(output, /MCP access/u);
});

for (const failure of ["read", "collision", "create", "start"] as const) {
    test(`init delivers the persisted approval token before a subsequent ${failure} failure`, async () => {
        const view = configView({ token: undefined });
        view.instances = failure === "start" ? view.instances : [];
        if (failure === "collision") {
            view.instances = [
                { ...configView().instances[0]!, provider: "ssh" },
            ] as unknown as ConfigView["instances"];
        }
        let savedToken: string | undefined;
        let output = "";
        let reads = 0;
        const context = {
            clients: {
                config: {
                    async get() {
                        reads += 1;
                        if (failure === "read" && reads === 2)
                            throw new Error("config read failed");
                        return view;
                    },
                    async update(request: { mcp: ConfigMcpPatch }) {
                        savedToken = request.mcp.oauth2?.token;
                    },
                },
                instance: {
                    async createInstance() {
                        throw new Error("instance create failed");
                    },
                },
                runtime() {
                    return {
                        async start() {
                            throw new Error("instance start failed");
                        },
                    };
                },
            },
            controlNegotiated: true,
            stderr: {
                write(chunk: string) {
                    output += chunk;
                },
            },
            writeValue() {
                assert.fail("failed init must not report success");
            },
        } as unknown as CliDispatchContext;

        const errors = {
            read: /config read failed/u,
            collision: /already exists with provider ssh/u,
            create: /instance create failed/u,
            start: /instance start failed/u,
        };
        await assert.rejects(executeInit({ kind: "init" }, context), errors[failure]);
        assert.match(savedToken ?? "", /^ds_[A-Za-z0-9_-]{40,}$/u);
        assert.equal(output, `OAuth2 approval\n  ${savedToken}\n`);
    });
}

test("init does not deliver an approval token when its write fails", async () => {
    let output = "";
    const context = {
        clients: {
            config: {
                async get() {
                    return configView();
                },
                async update() {
                    throw new Error("config write failed");
                },
            },
        },
        controlNegotiated: true,
        stderr: {
            write(chunk: string) {
                output += chunk;
            },
        },
    } as unknown as CliDispatchContext;

    await assert.rejects(executeInit({ kind: "init" }, context), /config write failed/u);
    assert.equal(output, "");
});

for (const enabled of [true, false]) {
    test(`init renders MCP enabled=${enabled} without a public URL accurately`, async () => {
        const view = configView({ enabled, token: "********" });
        delete view.mcp.publicBaseUrl;
        let output = "";
        let result: unknown;
        const context = {
            clients: {
                config: {
                    async get() {
                        return view;
                    },
                },
                runtime(instance: string) {
                    return {
                        async start() {
                            return readySnapshot(instance);
                        },
                    };
                },
            },
            controlNegotiated: true,
            writeValue(value: unknown, text: string) {
                result = value;
                output = text;
            },
        } as unknown as CliDispatchContext;

        assert.equal(await executeInit({ kind: "init" }, context), true);
        assert.equal((result as { mcpEnabled: boolean }).mcpEnabled, enabled);
        assert.match(
            output,
            enabled
                ? /enabled \(public URL not configured\)/u
                : /disabled \(existing configuration preserved\)/u,
        );
    });
}

test("init does not advertise MCP endpoints for a disabled instance", async () => {
    const view = configView({ token: "********" });
    view.instances[0]!.mcp.enabled = false;
    let output = "";
    let result: unknown;
    const context = {
        clients: {
            config: {
                async get() {
                    return view;
                },
            },
            runtime(instance: string) {
                return {
                    async start() {
                        return readySnapshot(instance);
                    },
                };
            },
        },
        controlNegotiated: true,
        writeValue(value: unknown, text: string) {
            result = value;
            output = text;
        },
    } as unknown as CliDispatchContext;
    assert.equal(await executeInit({ kind: "init" }, context), true);
    assert.equal((result as { mcpEnabled: boolean }).mcpEnabled, false);
    assert.doesNotMatch(output, /\/local-pc\/mcp/u);
});

test("parseInitCommand parses preset, sandbox, client, --yes, --no-doctor and rejects invalid options", () => {
    assert.deepEqual(parseInitCommand([]), { kind: "init" });
    assert.deepEqual(
        parseInitCommand([
            "--preset",
            "local-coding",
            "--sandbox=auto",
            "--client",
            "claude",
            "-y",
            "--no-doctor",
        ]),
        {
            client: "claude",
            kind: "init",
            noDoctor: true,
            preset: "local-coding",
            sandbox: "auto",
            yes: true,
        },
    );
    assert.throws(() => parseInitCommand(["--preset", "unknown"]), /Unknown init preset/u);
    assert.throws(() => parseInitCommand(["--client", "vscode"]), /Unknown init client/u);
    assert.throws(() => parseInitCommand(["--sandbox", "strict"]), /Unknown init sandbox option/u);
});

test("init renders copy-paste client setup snippets for claude, cursor, codex, gemini, and openai", async () => {
    const snippet = buildClientSnippet("cursor", "http://127.0.0.1:17890/local-pc/mcp", "local-pc");
    assert.equal(snippet.endpoint, "http://127.0.0.1:17890/local-pc/mcp/stateless");
    assert.match(snippet.snippet, /"mcpServers"/u);

    const view = configView({ token: "********" });
    let output = "";
    let result: unknown;
    const context = {
        clients: {
            config: {
                async get() {
                    return view;
                },
            },
            runtime(instance: string) {
                return {
                    async start() {
                        return readySnapshot(instance);
                    },
                };
            },
        },
        controlNegotiated: true,
        writeValue(value: unknown, text: string) {
            result = value;
            output = text;
        },
    } as unknown as CliDispatchContext;

    assert.equal(
        await executeInit(
            { client: "claude", kind: "init", noDoctor: true, preset: "minimal", yes: true },
            context,
        ),
        true,
    );
    assert.equal(
        (result as { clientSnippet?: { client: string } }).clientSnippet?.client,
        "claude",
    );
    assert.match(
        output,
        /claude mcp add --transport http devshell-local-pc http:\/\/127\.0\.0\.1:17890\/local-pc\/mcp\/stateless/u,
    );
});

test("init --preset local-coding --client claude falls back to local listener URL when publicBaseUrl is unset", async () => {
    const view = configView({ token: "********" });
    delete view.mcp.publicBaseUrl;
    let output = "";
    let result: unknown;
    const context = {
        clients: {
            config: {
                async get() {
                    return view;
                },
            },
            runtime(instance: string) {
                return {
                    async start() {
                        return readySnapshot(instance);
                    },
                };
            },
        },
        controlNegotiated: true,
        writeValue(value: unknown, text: string) {
            result = value;
            output = text;
        },
    } as unknown as CliDispatchContext;

    assert.equal(
        await executeInit(
            { client: "claude", kind: "init", noDoctor: true, preset: "local-coding", yes: true },
            context,
        ),
        true,
    );
    assert.equal(
        (result as { clientSnippet?: { endpoint: string } }).clientSnippet?.endpoint,
        "http://127.0.0.1:17890/local-pc/mcp/stateless",
    );
    assert.match(output, /Using local MCP listener/u);
    assert.match(
        output,
        /claude mcp add --transport http devshell-local-pc http:\/\/127\.0\.0\.1:17890\/local-pc\/mcp\/stateless/u,
    );
});

test("init --preset remote-mcp --client gemini prints updated client snippet after configuring publicBaseUrl", async () => {
    let view = configView({ token: "********" });
    delete view.mcp.publicBaseUrl;
    let output = "";
    const stdin = Readable.from(["1\nhttps://devshell.example\n"]) as Readable & { isTTY: boolean };
    stdin.isTTY = true;
    const context = {
        clients: {
            cli: {
                async commands() {
                    return [{ id: "access" }];
                },
            },
            config: {
                async get() {
                    return view;
                },
                async update(patch: { mcp?: ConfigMcpPatch }) {
                    if (typeof patch.mcp?.publicBaseUrl === "string") {
                        view = {
                            ...view,
                            mcp: { ...view.mcp, publicBaseUrl: patch.mcp.publicBaseUrl },
                        };
                    }
                    return {};
                },
            },
            runtime(instance: string) {
                return {
                    async start() {
                        return readySnapshot(instance);
                    },
                };
            },
        },
        controlNegotiated: true,
        outputFormat: "text",
        stdin,
        stderr: { write() {} },
        stdout: {
            write(chunk: string) {
                output += chunk;
            },
        },
        writeValue(_value: unknown, text: string) {
            output += text;
        },
    } as unknown as CliDispatchContext;

    assert.equal(
        await executeInit(
            { client: "gemini", kind: "init", noDoctor: true, preset: "remote-mcp" },
            context,
        ),
        true,
    );
    assert.match(output, /Client setup \(Gemini Web\)/u);
    assert.match(output, /https:\/\/devshell\.example\/local-pc\/mcp\/stateless/u);
});

test("init --preset local-coding keeps OS sandbox disabled by default unless --sandbox auto is passed", async () => {
    let view = configView({ enabled: false, instances: [], token: undefined });
    let createdDraft: Record<string, unknown> | undefined;
    const context = {
        clients: {
            config: {
                async get() {
                    return view;
                },
                async update() {
                    view = configView({
                        enabled: true,
                        instances: view.instances,
                        token: "********",
                    });
                    return {};
                },
            },
            instance: {
                async createInstance(draft: Record<string, unknown>) {
                    createdDraft = draft;
                    view = configView({ token: "********" });
                    return { enabled: true, name: "local-pc" };
                },
            },
            runtime(instance: string) {
                return {
                    async start() {
                        return readySnapshot(instance);
                    },
                };
            },
        },
        controlNegotiated: true,
        stderr: { write() {} },
        writeValue() {},
    } as unknown as CliDispatchContext;

    assert.equal(
        await executeInit({ kind: "init", noDoctor: true, preset: "local-coding" }, context),
        true,
    );
    assert.equal(createdDraft?.execution, undefined);
});

function configView(input?: {
    enabled?: boolean;
    instances?: ConfigView["instances"];
    token?: string;
}): ConfigView {
    return {
        control: { artifactDirectTransfer: false, logLevel: "info" },
        instances:
            input?.instances ??
            ([
                {
                    enabled: true,
                    mcp: {
                        auth: {
                            mode: "oauth2",
                            oauth2: {
                                requiredScopes: ["mcp"],
                                resourceName: "local-pc",
                            },
                        },
                        enabled: true,
                        path: "/local-pc/mcp",
                    },
                    name: "local-pc",
                    provider: "local",
                    security: { effectiveMode: "disabled", mode: "disabled" },
                },
            ] as unknown as ConfigView["instances"]),
        mcp: {
            enabled: input?.enabled ?? true,
            listenHost: "127.0.0.1",
            listenPort: 17890,
            oauth2: {
                approval: "token",
                ...(input?.token === undefined ? {} : { token: input.token }),
            },
            publicBaseUrl: "http://127.0.0.1:17890",
        },
        restartControlRequired: false,
        web: {
            auth: "none",
            enabled: false,
            listenHost: "127.0.0.1",
            listenPort: 17891,
            publicBaseUrl: "http://127.0.0.1:17891",
        },
    };
}

function readySnapshot(name: string) {
    return {
        connectionState: "connected" as const,
        daemonState: "running" as const,
        lastSeq: 1,
        name,
        ready: true,
        status: "ready" as const,
    };
}

test("interactive init validates a public base URL and displays the complete endpoint", async () => {
    let view = configView({ instances: [], token: undefined });
    const saved: ConfigMcpPatch[] = [];
    let output = "";
    const stdin = Readable.from([
        "1\nnot-a-url\nftp://example.test\nhttps://user:pass@example.test\nhttps://example.test/?token=bad\nhttps://example.test/local-pc/mcp\nhttps://example.test/local-pc/mcp/stateless\nhttps://example.test/proxy/?\n",
    ]) as Readable & { isTTY: boolean };
    stdin.isTTY = true;
    await executeInit({ kind: "init" }, {
        controlNegotiated: true,
        outputFormat: "text",
        stdin,
        stdout: {
            write(text: string) {
                output += text;
            },
        },
        stderr: { write() {} },
        writeValue() {},
        clients: {
            config: {
                async get() {
                    return view;
                },
                async update(patch: { mcp: ConfigMcpPatch }) {
                    saved.push(patch.mcp);
                    return {};
                },
            },
            instance: {
                async createInstance() {
                    view = configView({ token: "masked" });
                },
            },
            runtime() {
                return {
                    async start() {
                        return readySnapshot("local-pc");
                    },
                };
            },
            cli: {
                async commands() {
                    return [{ id: "access" }];
                },
            },
        },
    } as unknown as CliDispatchContext);
    assert.deepEqual(saved.at(-1), { publicBaseUrl: "https://example.test/proxy" });
    assert.equal(saved.filter((patch) => patch.publicBaseUrl !== undefined).length, 1);
    assert.match(output, /Public base URL/u);
    assert.match(output, /without the Instance endpoint/u);
    for (const suffix of ["", "/explicit", "/agy-session", "/stateless"]) {
        assert.ok(output.includes("https://example.test/proxy/local-pc/mcp" + suffix));
    }
    assert.doesNotMatch(output, /mcp\/local-pc\/mcp/u);
});
