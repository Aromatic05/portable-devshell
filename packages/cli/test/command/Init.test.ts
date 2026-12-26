import assert from "node:assert/strict";
import { Readable } from "node:stream";
import test from "node:test";

import type { ConfigMcpPatch, ConfigView } from "@portable-devshell/shared";

import type { CliDispatchContext } from "../../src/command/Dispatch.js";
import { executeInit } from "../../src/command/Init.js";
import { buildClientSnippet } from "../../src/command/init/ClientSnippet.js";
import { parseInitCommand } from "../../src/command/init/Parse.js";
import { readySnapshot } from "../support/CliTestSupport.js";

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
                            oauth2: { requiredScopes: ["mcp"], resourceName: "local-pc" },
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

function makeInitContext(options: {
    getView: () => Promise<ConfigView> | ConfigView;
    update?: (request: { mcp?: ConfigMcpPatch }) => Promise<unknown> | unknown;
    create?: (draft: Record<string, unknown>) => Promise<unknown> | unknown;
    start?: (instance: string) => Promise<unknown> | unknown;
    cli?: Record<string, unknown>;
    reconnect?: () => Promise<void>;
    controlNegotiated?: boolean;
    lifecycle?: () => Promise<unknown>;
    negotiate?: () => Promise<void>;
    ttyInput?: string;
    onValue?: (value: unknown, text: string) => void;
    onStdout?: (chunk: string) => void;
    onStderr?: (chunk: string) => void;
}): CliDispatchContext {
    const stdin = Readable.from(
        options.ttyInput === undefined ? [] : [options.ttyInput],
    ) as Readable & {
        isTTY?: boolean;
    };
    if (options.ttyInput !== undefined) stdin.isTTY = true;
    return {
        clients: {
            ...(options.cli === undefined ? {} : { cli: options.cli }),
            ...(options.reconnect === undefined ? {} : { reconnect: options.reconnect }),
            config: {
                get: async () => await options.getView(),
                ...(options.update === undefined ? {} : { update: options.update }),
            },
            ...(options.create === undefined ? {} : { instance: { create: options.create } }),
            runtime: (instance: string) => ({
                start: async () =>
                    options.start ? await options.start(instance) : readySnapshot(instance),
            }),
        },
        controlNegotiated: options.controlNegotiated ?? true,
        ...(options.lifecycle === undefined ? {} : { lifecycle: options.lifecycle }),
        ...(options.negotiate === undefined ? {} : { negotiate: options.negotiate }),
        outputFormat: "text",
        stdin,
        stderr: { write: (chunk: string) => options.onStderr?.(chunk) },
        stdout: { write: (chunk: string) => options.onStdout?.(chunk) },
        writeJson() {},
        writeValue: (value: unknown, text: string) => options.onValue?.(value, text),
    } as unknown as CliDispatchContext;
}

const expectedDefaultDraft = {
    mcp: {
        auth: "oauth2",
        oauth2: { requiredScopes: ["mcp"], resourceName: "local-pc" },
    },
    name: "local-pc",
    provider: "local",
};

for (const tc of [
    {
        name: "init starts stopped Control before reconciling first-run state through RPC",
        negotiated: false,
        expectedCalls: [
            "control.start",
            "reconnect",
            "negotiate",
            "config.update",
            "instance.create",
            "start:local-pc",
        ],
        expectedPatterns: [
            /Instance: local-pc \(ready\)/u,
            /http:\/\/127\.0\.0\.1:17890\/local-pc\/mcp/u,
            /ds_[A-Za-z0-9_-]{40,}/u,
        ],
    },
    {
        name: "init reconciles a running fresh-like Control through RPC without restarting it",
        negotiated: true,
        expectedCalls: ["config.update", "instance.create", "start:local-pc"],
        expectedPatterns: [
            /DevShell is initialized/u,
            /Stateless: http:\/\/127\.0\.0\.1:17890\/local-pc\/mcp\/stateless/u,
            /ds_[A-Za-z0-9_-]{40,}/u,
        ],
    },
]) {
    test(tc.name, async () => {
        const calls: string[] = [];
        let view = configView({ enabled: false, instances: [], token: undefined });
        let renderedText = "";
        const context = makeInitContext({
            controlNegotiated: tc.negotiated,
            getView: () => view,
            update: async (request) => {
                calls.push("config.update");
                assert.equal(request.mcp?.enabled, true);
                assert.equal(request.mcp?.oauth2?.approval, "token");
                assert.match(request.mcp?.oauth2?.token ?? "", /^ds_[A-Za-z0-9_-]{40,}$/u);
                view = configView({ enabled: true, instances: view.instances, token: "********" });
                return {};
            },
            create: async (draft) => {
                calls.push("instance.create");
                assert.deepEqual(draft, expectedDefaultDraft);
                view = configView({ token: "********" });
                return { enabled: true, name: "local-pc" };
            },
            start: async (instance) => {
                calls.push(`start:${instance}`);
                return readySnapshot(instance);
            },
            reconnect: tc.negotiated
                ? undefined
                : async () => {
                      calls.push("reconnect");
                  },
            lifecycle: tc.negotiated
                ? async () => {
                      throw new Error("running init must not restart Control");
                  }
                : async () => ({
                      async start() {
                          calls.push("control.start");
                          return { instanceCount: 0, pid: 1, running: true };
                      },
                  }),
            negotiate: tc.negotiated
                ? async () => {
                      throw new Error("running init is already negotiated");
                  }
                : async () => {
                      calls.push("negotiate");
                  },
            onValue: (_value, text) => {
                renderedText = text;
            },
        });

        assert.equal(await executeInit({ kind: "init" }, context), true);
        assert.deepEqual(calls, tc.expectedCalls);
        for (const pattern of tc.expectedPatterns) assert.match(renderedText, pattern);
    });
}

test("init preserves TUI approval and reuses an existing local instance", async () => {
    const calls: string[] = [];
    const view = configView({ token: "********" });
    view.mcp.oauth2 = { approval: "tui" };
    view.instances = [
        {
            ...view.instances[0]!,
            mcp: { ...view.instances[0]!.mcp, path: "/work-station/mcp" },
            name: "work-station",
        },
    ];
    let renderedText = "";
    const context = makeInitContext({
        getView: () => view,
        update: async () => {
            throw new Error("existing TUI approval must be preserved");
        },
        create: async () => {
            throw new Error("existing local instance must be reused");
        },
        start: async (instance) => {
            calls.push(`start:${instance}`);
            return readySnapshot(instance);
        },
        onValue: (_value, text) => {
            renderedText = text;
        },
    });

    assert.equal(await executeInit({ kind: "init" }, context), true);
    assert.deepEqual(calls, ["start:work-station"]);
    assert.match(renderedText, /TUI approval \(existing configuration preserved\)/u);
    assert.doesNotMatch(renderedText, /ds_[A-Za-z0-9_-]{40,}/u);
});

test("fresh interactive init offers Access choices through the optional Access command", async () => {
    const calls: string[] = [];
    let view = configView({ enabled: false, instances: [], token: undefined });
    let output = "";
    const context = makeInitContext({
        ttyInput: "2\n",
        getView: () => view,
        cli: {
            async commands() {
                return [{ id: "access" }];
            },
            async command(commandId: string, args: readonly string[], options: unknown) {
                calls.push(`cli:${commandId}:${args.join(" ")}`);
                assert.equal(commandId, "access");
                assert.deepEqual(args, ["cloudflare"]);
                assert.notEqual(options, undefined);
                return { kind: "text", text: "Cloudflare tunnel configured.\n" };
            },
        },
        update: async () => {
            view = configView({ enabled: true, instances: view.instances, token: "********" });
            return {};
        },
        create: async () => {
            view = configView({ token: "********" });
            return { enabled: true, name: "local-pc" };
        },
        onStdout: (chunk) => {
            output += chunk;
        },
        onValue: (_value, text) => {
            output += text;
        },
    });

    assert.equal(await executeInit({ kind: "init" }, context), true);
    assert.deepEqual(calls, ["cli:access:cloudflare"]);
    for (const pattern of [
        /MCP access/u,
        /1\. Already public/u,
        /2\. Cloudflare Tunnel/u,
        /3\. SSH reverse/u,
        /Cloudflare tunnel configured\./u,
    ]) {
        assert.match(output, pattern);
    }
});

test("fresh interactive init silently skips Access when the Access command is absent", async () => {
    let view = configView({ enabled: false, instances: [], token: undefined });
    let output = "";
    const context = makeInitContext({
        ttyInput: "",
        getView: () => view,
        cli: {
            async commands() {
                return [];
            },
            async command() {
                throw new Error("Access must not be invoked");
            },
        },
        update: async () => {
            view = configView({ enabled: true, instances: view.instances, token: "********" });
            return {};
        },
        create: async () => {
            view = configView({ token: "********" });
            return { enabled: true, name: "local-pc" };
        },
        onStdout: (chunk) => {
            output += chunk;
        },
        onValue: (_value, text) => {
            output += text;
        },
    });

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
        const context = makeInitContext({
            getView: async () => {
                reads += 1;
                if (failure === "read" && reads === 2) throw new Error("config read failed");
                return view;
            },
            update: async (request) => {
                savedToken = request.mcp?.oauth2?.token;
            },
            create: async () => {
                throw new Error("instance create failed");
            },
            start: async () => {
                throw new Error("instance start failed");
            },
            onStderr: (chunk) => {
                output += chunk;
            },
            onValue: () => {
                assert.fail("failed init must not report success");
            },
        });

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
    const context = makeInitContext({
        getView: () => configView(),
        update: async () => {
            throw new Error("config write failed");
        },
        onStderr: (chunk) => {
            output += chunk;
        },
    });

    await assert.rejects(executeInit({ kind: "init" }, context), /config write failed/u);
    assert.equal(output, "");
});

for (const enabled of [true, false]) {
    test(`init renders MCP enabled=${enabled} without a public URL accurately`, async () => {
        const view = configView({ enabled, token: "********" });
        delete view.mcp.publicBaseUrl;
        let output = "";
        let result: unknown;
        const context = makeInitContext({
            getView: () => view,
            onValue: (value, text) => {
                result = value;
                output = text;
            },
        });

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
    const context = makeInitContext({
        getView: () => view,
        onValue: (value, text) => {
            result = value;
            output = text;
        },
    });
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

test("init renders copy-paste client setup snippets for claude, cursor, codex, gemini, openai, and agy", async () => {
    const snippet = buildClientSnippet("cursor", "http://127.0.0.1:17890/local-pc/mcp", "local-pc");
    assert.equal(snippet.endpoint, "http://127.0.0.1:17890/local-pc/mcp/stateless");
    assert.match(snippet.snippet, /"mcpServers"/u);

    const agySnippet = buildClientSnippet("agy", "http://127.0.0.1:17890/local-pc/mcp", "local-pc");
    assert.equal(agySnippet.endpoint, "http://127.0.0.1:17890/local-pc/mcp/agy-session");
    assert.equal(agySnippet.title, "Antigravity (agy)");
    assert.deepEqual(JSON.parse(agySnippet.snippet), {
        mcpServers: {
            "devshell-local-pc": {
                url: "http://127.0.0.1:17890/local-pc/mcp/agy-session",
            },
        },
    });
    assert.deepEqual(parseInitCommand(["--client", "agy", "--yes"]), {
        client: "agy",
        kind: "init",
        yes: true,
    });

    const view = configView({ token: "********" });
    let output = "";
    let result: unknown;
    const context = makeInitContext({
        getView: () => view,
        onValue: (value, text) => {
            result = value;
            output = text;
        },
    });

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

    assert.equal(
        await executeInit(
            { client: "agy", kind: "init", noDoctor: true, preset: "local-coding", yes: true },
            context,
        ),
        true,
    );
    assert.equal((result as { clientSnippet?: { client: string } }).clientSnippet?.client, "agy");
    assert.match(output, /Client setup \(Antigravity \(agy\)\)/u);
    assert.match(output, /http:\/\/127\.0\.0\.1:17890\/local-pc\/mcp\/agy-session/u);
});

test("init --preset local-coding --client claude falls back to local listener URL when publicBaseUrl is unset", async () => {
    const view = configView({ token: "********" });
    delete view.mcp.publicBaseUrl;
    let output = "";
    let result: unknown;
    const context = makeInitContext({
        getView: () => view,
        onValue: (value, text) => {
            result = value;
            output = text;
        },
    });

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
    const context = makeInitContext({
        ttyInput: "1\nhttps://devshell.example\n",
        getView: () => view,
        cli: {
            async commands() {
                return [{ id: "access" }];
            },
        },
        update: async (patch) => {
            if (typeof patch.mcp?.publicBaseUrl === "string") {
                view = {
                    ...view,
                    mcp: { ...view.mcp, publicBaseUrl: patch.mcp.publicBaseUrl },
                };
            }
            return {};
        },
        onStdout: (chunk) => {
            output += chunk;
        },
        onValue: (_value, text) => {
            output += text;
        },
    });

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
    const context = makeInitContext({
        getView: () => view,
        update: async () => {
            view = configView({ enabled: true, instances: view.instances, token: "********" });
            return {};
        },
        create: async (draft) => {
            createdDraft = draft;
            view = configView({ token: "********" });
            return { enabled: true, name: "local-pc" };
        },
    });

    assert.equal(
        await executeInit({ kind: "init", noDoctor: true, preset: "local-coding" }, context),
        true,
    );
    assert.equal(createdDraft?.execution, undefined);
});

test("interactive init validates a public base URL and displays the complete endpoint", async () => {
    let view = configView({ instances: [], token: undefined });
    const saved: ConfigMcpPatch[] = [];
    let output = "";
    const context = makeInitContext({
        ttyInput:
            "1\nnot-a-url\nftp://example.test\nhttps://user:pass@example.test\nhttps://example.test/?token=bad\nhttps://example.test/local-pc/mcp\nhttps://example.test/local-pc/mcp/stateless\nhttps://example.test/proxy/?\n",
        getView: () => view,
        cli: {
            async commands() {
                return [{ id: "access" }];
            },
        },
        update: async (patch) => {
            if (patch.mcp) saved.push(patch.mcp);
            return {};
        },
        create: async () => {
            view = configView({ token: "masked" });
        },
        onStdout: (chunk) => {
            output += chunk;
        },
    });
    await executeInit({ kind: "init" }, context);
    assert.deepEqual(saved.at(-1), { publicBaseUrl: "https://example.test/proxy" });
    assert.equal(saved.filter((patch) => patch.publicBaseUrl !== undefined).length, 1);
    assert.match(output, /Public base URL/u);
    assert.match(output, /without the Instance endpoint/u);
    for (const suffix of ["", "/explicit", "/agy-session", "/stateless"]) {
        assert.ok(output.includes("https://example.test/proxy/local-pc/mcp" + suffix));
    }
    assert.doesNotMatch(output, /mcp\/local-pc\/mcp/u);
});

test("init warns when --sandbox is passed with an existing local instance, prints Web UI URL when enabled, and supports --client agy", async () => {
    const view = configView({ token: "********" });
    view.web = {
        auth: "none",
        enabled: true,
        listenHost: "127.0.0.1",
        listenPort: 17891,
        publicBaseUrl: "https://web.example.test",
    };
    let output = "";
    let stderrText = "";
    let result: Record<string, unknown> | undefined;
    const context = makeInitContext({
        getView: () => view,
        onStderr: (chunk) => {
            stderrText += chunk;
        },
        onValue: (value, text) => {
            result = value as Record<string, unknown>;
            output = text;
        },
    });

    assert.deepEqual(parseInitCommand(["--client", "agy"]), { client: "agy", kind: "init" });
    assert.equal(
        await executeInit(
            { client: "agy", kind: "init", noDoctor: true, sandbox: "auto", yes: true },
            context,
        ),
        true,
    );
    assert.match(stderrText, /warning: ignored --sandbox auto/u);
    assert.match(output, /Sandbox: unchanged \(ignored --sandbox auto/u);
    assert.match(output, /Web UI\n {2}https:\/\/web\.example\.test/u);
    assert.equal(result?.webUrl, "https://web.example.test");
    assert.match(output, /Client setup \(Antigravity \(agy\)\)/u);
    assert.match(output, /\/local-pc\/mcp\/agy-session/u);
});
