import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs, {
    access,
    mkdir,
    readFile,
    readdir,
    rm,
    stat,
    utimes,
    writeFile,
} from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import test from "node:test";

import {
    EXTENSION_API_VERSION,
    EXTENSION_MANIFEST_SCHEMA_VERSION,
} from "@portable-devshell/extension";
import {
    Type,
    compileCapabilityObjectDescriptor,
    objects as capabilityObjects,
} from "@portable-devshell/extension/capability";
import type { CodeObjectBinding } from "@portable-devshell/extension/code";
import { controlErrorCodes, type InstanceRuntimeTransport } from "@portable-devshell/shared";
import { direnvExtensionDirectory } from "../../../../../../../extensions/direnv/src/index.ts";

import { createArtifactDirectoryArchive } from "../../../../../src/artifact/Archive.ts";
import { CliExtensionCommandService } from "../../../../../src/extension/api/point/cli/command/Service.ts";
import { resolveExecutionDrivers } from "../../../../../src/extension/api/point/execution/index.ts";
import { ExtensionLoader } from "../../../../../src/extension/discovery/Loader.ts";
import { ExtensionHost } from "../../../../../src/extension/host/index.ts";
import { ExtensionInstallService } from "../../../../../src/extension/install/index.ts";
import { installOfficialExtensionInControl } from "../../../../../src/extension/manager/CatalogInstall.ts";
import { ExtensionControlService } from "../../../../../src/extension/manager/index.ts";
import { createControlExtensionPointRegistry } from "../../../../../src/extension/registration/Points.ts";
import { ExtensionPathLayout } from "../../../../../src/extension/state/Layout.ts";
import { createExtensionRegistryPort } from "../../../../../src/extension/state/Model.ts";
import { ObjectRegistry } from "../../../../../src/object/Public.ts";
import { InstanceRegistry } from "../../../../../src/instance/Registry.ts";
import { createTestTempDirectory } from "../../../../../../../test/TestTempDirectory.ts";
import { capCtx, deferred, waitFor, writeExtensionGen } from "../host/SandboxHarness.ts";

const POINT = capabilityObjects.id;
const unusedInstanceRuntime = (): InstanceRuntimeTransport => {
    const unused = (): never => {
        throw new Error("Instance runtime is not configured for this fixture.");
    };
    return {
        acquireReference: async () => unused(),
        appendEvent: async () => unused(),
        readEvents: async () => unused(),
        releaseReference: async () => unused(),
        subscribeEvents: async () => unused(),
    };
};

const exists = (path: string) =>
    access(path).then(
        () => true,
        () => false,
    );

function makeHost(
    paths: ExtensionPathLayout,
    extraLoader: Record<string, unknown> = {},
    extraRegistry?: {
        objectRegistry?: ObjectRegistry;
        registry?: ReturnType<typeof createExtensionRegistryPort>;
    },
) {
    const objectRegistry =
        extraRegistry?.objectRegistry ??
        new ObjectRegistry(join(dirname(paths.stateRoot), "control.sqlite3"));
    return new ExtensionHost({
        objectRegistry,
        loader: new ExtensionLoader({
            instanceRuntime: unusedInstanceRuntime,
            instances: { list: () => [] } as never,
            paths,
            points: createControlExtensionPointRegistry(),
            readToolCalls: async () => [],
            ...extraLoader,
        }),
        registry: extraRegistry?.registry ?? createExtensionRegistryPort(objectRegistry),
    });
}

async function restartHost(
    t: test.TestContext,
    paths: ExtensionPathLayout,
): Promise<ExtensionHost> {
    const restarted = makeHost(paths);
    t.after(async () => await restarted.stop().catch(() => undefined));
    await restarted.start();
    return restarted;
}

async function harness(t: test.TestContext, limits = {}) {
    const root = await createTestTempDirectory("extension-install");
    const paths = new ExtensionPathLayout({
        dataHome: join(root, "data"),
        homeDirectory: join(root, "home"),
        runtimeRoot: join(root, "runtime"),
    });
    const host = makeHost(paths);
    await host.start();
    t.after(async () => {
        await host.stop().catch(() => undefined);
        await rm(root, { force: true, recursive: true });
    });
    return {
        host,
        paths,
        root,
        service: new ExtensionInstallService({ host, limits, paths }),
        async source(
            name: string,
            options: {
                activation?: "eager" | "lazy";
                body?: string;
                commandId?: string;
                hostDependencies?: Readonly<Record<string, string>>;
                id?: string;
                version?: string;
            } = {},
        ) {
            const id = options.id ?? "example",
                commandId = options.commandId ?? id;
            const decl = compileCapabilityObjectDescriptor({
                cli: { fallbackMethod: "run", title: commandId },
                id: commandId,
                methods: [
                    {
                        cli: { passthroughArgs: true },
                        input: Type.Object({ args: Type.Optional(Type.Array(Type.String())) }),
                        name: "run",
                        summary: `Run ${commandId}.`,
                    },
                ],
                scopeLevel: "control",
                summary: `${commandId} capability.`,
            });
            return writeExtensionGen(
                join(root, name),
                {
                    activation: options.activation ?? "lazy",
                    apiVersion: EXTENSION_API_VERSION,
                    capabilities: [],
                    entry: "extension.mjs",
                    extensions: { [POINT]: [decl] },
                    ...(options.hostDependencies
                        ? { hostDependencies: options.hostDependencies }
                        : {}),
                    id,
                    name: id === "skill" ? "Skill" : "Example",
                    schemaVersion: EXTENSION_MANIFEST_SCHEMA_VERSION,
                    version: options.version ?? "1.0.0",
                },
                options.body ??
                    `export function activate(context) {\n  context.register({ id: "${POINT}" }, ${JSON.stringify(commandId)}, { invoke: async () => ({ version: "1.0.0" }) });\n}\n`,
            );
        },
    };
}

async function invokeCapReg(host: ExtensionHost, id: string, requestId: string): Promise<unknown> {
    const { lease, registration } = await host.acquireRegistration(POINT, id);
    try {
        return await (registration.binding as CodeObjectBinding).invoke(
            "run",
            {},
            capCtx({ localOwner: false, requestId }),
        );
    } finally {
        lease.release();
    }
}

test("bundled Direnv installs through the real Control builtin lifecycle", async (t) => {
    const h = await harness(t);
    const source = direnvExtensionDirectory();
    await assert.rejects(h.service.install(source), /reserved for a builtin Extension/u);
    const installed = await h.service.installBuiltin("direnv", source);
    assert.equal(installed.id, "direnv");
    assert.equal(installed.enabled, true);
    assert.ok(installed.selectedGeneration);
    const { lease, registration } = await h.host.acquireRegistration(
        "execution.environment",
        "direnv",
    );
    try {
        assert.deepEqual(registration.binding, {
            args: ["export", "json"],
            executable: "direnv",
            name: "direnv",
            version: 1,
        });
    } finally {
        lease.release();
    }
    assert.deepEqual((await resolveExecutionDrivers(h.host)).environment, [
        {
            content: {},
            driver: { args: ["export", "json"], executable: "direnv", name: "direnv", version: 1 },
            name: "direnv",
            order: 1,
            phase: "process",
        },
    ]);
    await h.host.disable("direnv");
    assert.deepEqual(await resolveExecutionDrivers(h.host), {});
});

test("Extension install materializes lazy and eager generations cleanly without staging leftovers", async (t) => {
    const h1 = await harness(t);
    const lazy = await h1.service.install(await h1.source("source-v1"));
    assert.equal(lazy.id, "example");
    assert.equal(lazy.state, "installed");
    assert.equal(lazy.activeGeneration, undefined);
    assert.match(lazy.selectedGeneration ?? "", /^v1\.0\.0-[0-9a-f]{64}$/u);
    assert.equal(lazy.lastKnownGoodGeneration, lazy.selectedGeneration);
    assert.deepEqual(await invokeCapReg(h1.host, "example", "ping-1"), { version: "1.0.0" });
    assert.equal((await h1.host.list())[0]?.activeGeneration, lazy.selectedGeneration);
    assert.equal(
        (
            await stat(
                join(
                    h1.paths.generationDirectory("example", lazy.selectedGeneration!),
                    "extension.mjs",
                ),
            )
        ).isFile(),
        true,
    );
    assert.equal(
        (await readdir(h1.paths.codeRoot)).some((n) => n.startsWith(".staging-")),
        false,
    );

    const h2 = await harness(t);
    const eager = await h2.service.install(
        await h2.source("source-eager", { activation: "eager" }),
    );
    assert.equal(eager.state, "active");
    assert.equal(eager.activeGeneration, eager.selectedGeneration);
    assert.deepEqual(await invokeCapReg(h2.host, "example", "eager"), { version: "1.0.0" });
    assert.equal((await h2.host.list())[0]?.activeGeneration, eager.selectedGeneration);
    assert.equal(
        (
            await stat(h2.paths.generationDirectory("example", eager.selectedGeneration!))
        ).isDirectory(),
        true,
    );
});

test("builtin Extension identity cannot be replaced by ordinary install and enforces builtin protection", async (t) => {
    const h = await harness(t);
    const skillSrc = await h.source("builtin-skill", { id: "skill" });
    for (const [dir, id] of [
        [skillSrc, "skill"],
        [await h.source("builtin-secret", { id: "secret" }), "secret"],
        [await h.source("builtin-storage", { id: "storage" }), "storage"],
    ] as const) {
        await assert.rejects(h.service.install(dir), /reserved for a builtin Extension/u, id);
    }
    const commentSrc = await h.source("builtin-comment", { id: "comment" });
    await assert.rejects(h.service.install(commentSrc), /reserved for a builtin Extension/u);
    assert.equal((await h.service.installBuiltin("comment", commentSrc)).id, "comment");

    const control = new ExtensionControlService({ host: h.host, installer: h.service });
    const denied = (e: unknown) =>
        (e as { code?: string }).code === controlErrorCodes.extensionAccessDenied;
    await assert.rejects(control.disable("comment"), denied);
    await assert.rejects(control.remove("comment", false), denied);

    const installed = await h.service.installBuiltin("skill", skillSrc);
    assert.equal(installed.id, "skill");
    assert.equal(installed.state, "installed");
    assert.equal(installed.activeGeneration, undefined);
    await assert.rejects(control.remove("skill", false), denied);
    await assert.rejects(
        h.service.installBuiltin("skill", await h.source("wrong-builtin", { id: "example" })),
        /declares id example, expected skill/u,
    );
    await assert.rejects(
        h.service.installBuiltin("unknown", skillSrc),
        /is not a registered builtin/u,
    );
});

test("Extension identity is independent from capability.objects ids and may overlay built-in CLI command ids", async (t) => {
    const h1 = await harness(t);
    const ext1 = await h1.service.install(
        await h1.source("status-ext", { commandId: "custom-command", id: "status" }),
    );
    assert.equal(ext1.id, "status");
    assert.deepEqual(await invokeCapReg(h1.host, "custom-command", "status-ext"), {
        version: "1.0.0",
    });

    const h2 = await harness(t);
    const ext2 = await h2.service.install(
        await h2.source("status-overlay", { commandId: "status", id: "ordinary-extension" }),
    );
    assert.equal(ext2.id, "ordinary-extension");
    assert.deepEqual(await invokeCapReg(h2.host, "status", "status-overlay"), { version: "1.0.0" });
});

test("reinstalling builtins preserves lazy/disabled state across restarts and heals required Comment", async (t) => {
    const h1 = await harness(t);
    const skillLazy = await h1.source("builtin-skill-lazy", { id: "skill" });
    const first = await h1.service.installBuiltin("skill", skillLazy);
    assert.equal(first.state, "installed");
    await h1.host.stop();
    const restarted1 = await restartHost(t, h1.paths);
    assert.equal((await restarted1.list())[0]?.state, "installed");
    const repeated = await new ExtensionInstallService({
        host: restarted1,
        paths: h1.paths,
    }).installBuiltin("skill", skillLazy);
    assert.equal(repeated.state, "installed");
    assert.equal(repeated.selectedGeneration, first.selectedGeneration);
    assert.deepEqual(await invokeCapReg(restarted1, "skill", "lazy-builtin"), { version: "1.0.0" });
    assert.equal((await restarted1.list())[0]?.state, "active");

    const h2 = await harness(t);
    const skillDis = await h2.source("builtin-skill-disabled", { id: "skill" });
    const first2 = await h2.service.installBuiltin("skill", skillDis);
    await h2.host.disable("skill");
    await h2.host.stop();
    const restarted2 = await restartHost(t, h2.paths);
    assert.equal((await restarted2.list())[0]?.state, "disabled");
    const rep2 = await new ExtensionInstallService({
        host: restarted2,
        paths: h2.paths,
    }).installBuiltin("skill", skillDis);
    assert.equal(rep2.enabled, false);
    assert.equal(rep2.state, "disabled");
    assert.equal(rep2.selectedGeneration, first2.selectedGeneration);
    await assert.rejects(
        restarted2.acquireRegistration(POINT, "skill"),
        /No Extension registration/u,
    );

    const h3 = await harness(t);
    const v1 = await h3.service.install(
        await h3.source("dis-v1", { id: "example", version: "1.0.0" }),
    );
    await h3.host.disable("example");
    const v2 = await h3.service.install(
        await h3.source("dis-v2", { id: "example", version: "2.0.0" }),
    );
    assert.equal(v2.enabled, false);
    assert.equal(v2.state, "disabled");
    assert.notEqual(v2.selectedGeneration, v1.selectedGeneration);
    await assert.rejects(
        h3.host.acquireRegistration(POINT, "example"),
        /No Extension registration/u,
    );

    const h4 = await harness(t);
    const commentSrc = await h4.source("builtin-comment-req", { id: "comment" });
    await h4.service.installBuiltin("comment", commentSrc);
    await h4.host.disable("comment");
    assert.equal((await h4.host.list())[0]?.state, "disabled");
    const healed = await h4.service.installBuiltin("comment", commentSrc);
    assert.equal(healed.enabled, true);
    assert.equal(healed.state, "installed");
});

test("builtin Extension generation resolves host runtime dependencies without copying node_modules", async (t) => {
    const h = await harness(t);
    const source = await h.source("builtin-mcp-host-dep", {
        body: `import { Client } from "@modelcontextprotocol/client";\nexport function activate(context) {\n  context.register({ id: "${POINT}" }, "mcp", { invoke: async () => ({ clientType: typeof Client }) });\n}\n`,
        hostDependencies: { "@modelcontextprotocol/client": "^2.0.0" },
        id: "mcp",
    });
    const installed = await h.service.installBuiltin("mcp", source);
    assert.equal(installed.state, "installed");
    assert.equal(installed.activeGeneration, undefined);
    assert.deepEqual(await invokeCapReg(h.host, "mcp", "host-dep"), { clientType: "function" });
    assert.equal((await h.host.list())[0]?.activeGeneration, installed.selectedGeneration);
    assert.equal(
        await exists(
            join(
                h.paths.generationDirectory("mcp", installed.selectedGeneration!),
                "node_modules",
                "@modelcontextprotocol",
                "client",
            ),
        ),
        false,
    );
});

test("catalog install returns the active generation after a lazy runtime command", async (t) => {
    const h = await harness(t);
    const bundle = join(h.root, "web.dsext");
    await createArtifactDirectoryArchive(await h.source("web", { id: "web" }), bundle);
    const assets = new Map([
        ["portable-devshell-web.dsext", await readFile(bundle)],
        ["portable-devshell-web-runtime-darwin-x64.tar.gz", Buffer.from("runtime")],
    ]);
    const port = new ExtensionControlService({ host: h.host, installer: h.service });
    const result = await installOfficialExtensionInControl({
        cliCommands: new CliExtensionCommandService(h.host, { surface: "native" }),
        extensionId: "web",
        fetchImpl: async (input) => {
            const name = String(input).split("/").pop()!;
            const bytes = assets.get(name.replace(/\.sha256$/u, ""));
            assert.ok(bytes, name);
            return new Response(
                name.endsWith(".sha256")
                    ? createHash("sha256").update(bytes).digest("hex")
                    : new Uint8Array(bytes),
            );
        },
        instances: new InstanceRegistry([
            {
                config: { enabled: true, name: "remote", provider: "ssh" },
                supervision: { handshake: { platform: { arch: "x86_64", os: "macos" } } },
            } as never,
        ]),
        port,
        version: "1.4.0",
    });
    assert.equal(result.runtimeInstall?.status, "installed", result.runtimeInstall?.reason);
    assert.equal(result.runtimeInstall?.instance, "remote");
    assert.equal(result.extension.state, "active");
    assert.deepEqual(result.extension, (await port.list())[0]);
});

test("Extension .dsext archives ignore mtime, round-trip multi-chunk bytes, and enforce budgets and policies", async (t) => {
    const h1 = await harness(t);
    const src1 = await h1.source("archive-source");
    const b1 = join(h1.root, "example.dsext");
    await createArtifactDirectoryArchive(src1, b1);
    const first = await h1.service.install(b1);
    const now = new Date(Date.now() + 60_000);
    await utimes(join(src1, "extension.mjs"), now, now);
    const b2 = join(h1.root, "example-new-mtime.dsext");
    await createArtifactDirectoryArchive(src1, b2);
    const second = await h1.service.install(b2);
    assert.equal(second.selectedGeneration, first.selectedGeneration);
    assert.equal(second.activeGeneration, undefined);
    assert.deepEqual(await readdir(join(h1.paths.codeRoot, "example")), [first.selectedGeneration]);

    const h2 = await harness(t);
    const src2 = await h2.source("archive-multichunk");
    const chunk = 64 * 1024,
        payload = Buffer.alloc(chunk * 3 + 123);
    payload.fill(0x11, 0, chunk);
    payload.fill(0x22, chunk, chunk * 2);
    payload.fill(0x33, chunk * 2, chunk * 3);
    payload.fill(0x44, chunk * 3);
    await writeFile(join(src2, "payload.bin"), payload);
    const multiBundle = join(h2.root, "multichunk.dsext");
    await createArtifactDirectoryArchive(src2, multiBundle);
    const inst2 = await h2.service.install(multiBundle);
    assert.deepEqual(
        await readFile(
            join(h2.paths.generationDirectory("example", inst2.selectedGeneration!), "payload.bin"),
        ),
        payload,
    );

    const h3 = await harness(t, { maxFileBytes: 32 });
    await assert.rejects(
        h3.service.install(
            await h3.source("oversized", { body: "export function activate() {}\n" }),
        ),
        /file exceeds the byte limit/u,
    );
    assert.deepEqual(await h3.host.list(), []);
    assert.equal(
        (await readdir(h3.paths.codeRoot)).some((n) => n.startsWith(".staging-")),
        false,
    );

    const h4 = await harness(t);
    const nmSrc = await h4.source("private-nm");
    await mkdir(join(nmSrc, "node_modules", "example-dep"), { recursive: true });
    await writeFile(
        join(nmSrc, "node_modules", "example-dep", "index.js"),
        "export default 1;\n",
        "utf8",
    );
    await assert.rejects(
        h4.service.install(nmSrc),
        /shared host dependencies instead of private node_modules/u,
    );
    assert.deepEqual(await h4.host.list(), []);

    const h5 = await harness(t);
    const bigSrc = await h5.source("archive-oversized", {
        body: `${"// payload padding\n".repeat(16)}export function activate() {}\n`,
    });
    const bigBundle = join(h5.root, "oversized.dsext");
    await createArtifactDirectoryArchive(bigSrc, bigBundle);
    await assert.rejects(
        new ExtensionInstallService({
            host: h5.host,
            limits: { maxFileBytes: 96 },
            paths: h5.paths,
        }).install(bigBundle),
        /file limit/u,
    );
    assert.deepEqual(await h5.host.list(), []);
    assert.equal(
        (await readdir(h5.paths.codeRoot)).some((n) => n.startsWith(".staging-")),
        false,
    );
});

test("Extension candidate activation failure removes only the new generation and preserves the active one", async (t) => {
    const h = await harness(t);
    const good = await h.service.install(await h.source("good", { version: "1.0.0" }));
    assert.deepEqual(await invokeCapReg(h.host, "example", "activate-good"), { version: "1.0.0" });
    const badSrc = await h.source("bad", {
        body: "export async function activate() { throw new Error('bad activation'); }\n",
        version: "2.0.0",
    });
    await assert.rejects(h.service.install(badSrc), /bad activation/u);
    const records = await h.host.list();
    assert.equal(records[0]?.activeGeneration, good.selectedGeneration);
    assert.equal(records[0]?.selectedGeneration, good.selectedGeneration);
    assert.deepEqual(await invokeCapReg(h.host, "example", "ping-after-failure"), {
        version: "1.0.0",
    });
    assert.deepEqual(await readdir(join(h.paths.codeRoot, "example")), [good.selectedGeneration]);
});

test("Extension remove drains active leases, surfaces dispose failures, and supports --purge", async (t) => {
    const h1 = await harness(t);
    const drainSrc = await h1.source("drain", {
        body: `import { writeFileSync } from "node:fs";\nimport { join } from "node:path";\nlet disposedFile;\nexport function activate(context) {\n  disposedFile = join(context.paths.stateDirectory, "disposed.txt");\n  context.register({ id: "${POINT}" }, "example", { invoke: async () => "released" });\n}\nexport function deactivate() { writeFileSync(disposedFile, "disposed\\n"); }\n`,
    });
    const installed = await h1.service.install(drainSrc);
    assert.equal(await invokeCapReg(h1.host, "example", "before-remove"), "released");
    await waitFor(async () => (await h1.host.list())[0]?.state === "active");
    const disposedPath = join(h1.paths.stateDirectory("example"), "disposed.txt");
    await rm(disposedPath, { force: true });
    const { lease } = await h1.host.acquireRegistration(POINT, "example");
    let removed = false;
    let removal: ReturnType<typeof h1.service.remove> | undefined;
    try {
        assert.equal(lease.retirementSignal.aborted, false);
        await writeFile(join(h1.paths.stateDirectory("example"), "state.txt"), "keep\n", "utf8");
        removal = h1.service.remove("example").then((v) => {
            removed = true;
            return v;
        });
        await waitFor(async () => (await h1.host.list())[0]?.state === "disabled");
        assert.equal(removed, false);
        assert.equal(lease.retirementSignal.aborted, true);
        assert.equal(
            await exists(h1.paths.generationDirectory("example", installed.selectedGeneration!)),
            true,
        );
        await assert.rejects(
            invokeCapReg(h1.host, "example", "new-hold"),
            /No Extension registration/u,
        );
        assert.equal(await exists(disposedPath), false);
    } finally {
        lease.release();
    }
    assert.deepEqual(await removal, { id: "example", purged: false, removed: true });
    assert.equal(await readFile(disposedPath, "utf8"), "disposed\n");
    assert.equal(await exists(join(h1.paths.codeRoot, "example")), false);
    assert.equal(await exists(join(h1.paths.stateDirectory("example"), "state.txt")), true);
    assert.deepEqual(await h1.host.list(), []);

    const h2 = await harness(t);
    const failSrc = await h2.source("dispose-fail", {
        body: `import { existsSync } from "node:fs";\nimport { join } from "node:path";\nlet stateDir;\nexport function activate(context) {\n  stateDir = context.paths.stateDirectory;\n  context.register({ id: "${POINT}" }, "example", { invoke: async () => "ok" });\n}\nexport function deactivate() { if (existsSync(join(stateDir, "fail-dispose"))) throw new Error("dispose failed during remove"); }\n`,
    });
    const inst2 = await h2.service.install(failSrc);
    const genDir2 = h2.paths.generationDirectory("example", inst2.selectedGeneration!);
    await writeFile(join(h2.paths.stateDirectory("example"), "fail-dispose"), "fail\n", "utf8");
    assert.equal(await invokeCapReg(h2.host, "example", "activate-dispose-fail"), "ok");
    await assert.rejects(
        h2.service.remove("example"),
        (e: unknown) =>
            e instanceof AggregateError &&
            e.errors.some(
                (c) => c instanceof Error && /dispose failed during remove/u.test(c.message),
            ),
    );
    assert.equal(await exists(genDir2), true);
    assert.equal((await h2.host.list())[0]?.state, "disabled");

    const h3 = await harness(t);
    await h3.service.install(await h3.source("purge"));
    await writeFile(join(h3.paths.stateDirectory("example"), "state.txt"), "purge\n", "utf8");
    await mkdir(h3.paths.dataDirectory("example"), { recursive: true });
    await writeFile(join(h3.paths.dataDirectory("example"), "data.txt"), "purge data\n", "utf8");
    assert.deepEqual(await h3.service.remove("example", true), {
        id: "example",
        purged: true,
        removed: true,
    });
    assert.equal(await exists(h3.paths.stateDirectory("example")), false);
    assert.equal(await exists(h3.paths.dataDirectory("example")), false);
});

test("post-commit and pre-commit registry persistence failures preserve durability invariants across restart", async (t) => {
    const root1 = await createTestTempDirectory("extension-install-dur1");
    t.after(async () => await rm(root1, { force: true, recursive: true }));
    const paths1 = new ExtensionPathLayout({
        dataHome: join(root1, "data"),
        homeDirectory: join(root1, "home"),
        runtimeRoot: join(root1, "runtime"),
    });
    const regObj1 = new ObjectRegistry(join(dirname(paths1.stateRoot), "control.sqlite3"));
    t.after(() => regObj1.dispose());
    const basePort1 = createExtensionRegistryPort(regObj1);
    let failAfterWrite = false;
    const host1 = makeHost(
        paths1,
        {},
        {
            objectRegistry: regObj1,
            registry: {
                read: () => basePort1.read(),
                write: async (snap) => {
                    await basePort1.write(snap);
                    if (failAfterWrite) {
                        failAfterWrite = false;
                        throw new Error("post-commit durability error");
                    }
                },
            },
        },
    );
    t.after(async () => await host1.stop().catch(() => undefined));
    await host1.start();
    const service1 = new ExtensionInstallService({ host: host1, paths: paths1 });
    const mkSrc = async (root: string, name: string, version = "1.0.0") => {
        const decl = compileCapabilityObjectDescriptor({
            cli: { fallbackMethod: "run", title: "example" },
            id: "example",
            methods: [
                {
                    cli: { passthroughArgs: true },
                    input: Type.Object({ args: Type.Optional(Type.Array(Type.String())) }),
                    name: "run",
                    summary: "Run example.",
                },
            ],
            scopeLevel: "control",
            summary: "example capability.",
        });
        return writeExtensionGen(
            join(root, name),
            {
                activation: "lazy",
                apiVersion: EXTENSION_API_VERSION,
                capabilities: [],
                entry: "extension.mjs",
                extensions: { [POINT]: [decl] },
                id: "example",
                name: "Example",
                schemaVersion: EXTENSION_MANIFEST_SCHEMA_VERSION,
                version,
            },
            `export function activate(c){c.register({id:${JSON.stringify(POINT)}},"example",{invoke:async()=>"ok"});}`,
        );
    };
    const first1 = await service1.install(await mkSrc(root1, "dur-v1"));
    failAfterWrite = true;
    await assert.rejects(
        service1.install(await mkSrc(root1, "dur-v2", "2.0.0")),
        /post-commit durability error/u,
    );
    const persisted = await basePort1.read();
    const selected = persisted.extensions.example!.selectedGeneration!;
    assert.notEqual(selected, first1.selectedGeneration);
    assert.equal(await exists(paths1.generationDirectory("example", selected)), true);
    await host1.stop();
    const restarted = await restartHost(t, paths1);
    assert.equal((await restarted.list())[0]?.selectedGeneration, selected);

    const root2 = await createTestTempDirectory("extension-install-dur2");
    t.after(async () => await rm(root2, { force: true, recursive: true }));
    const paths2 = new ExtensionPathLayout({
        dataHome: join(root2, "data"),
        homeDirectory: join(root2, "home"),
        runtimeRoot: join(root2, "runtime"),
    });
    const regObj2 = new ObjectRegistry(join(dirname(paths2.stateRoot), "control.sqlite3"));
    t.after(() => regObj2.dispose());
    const basePort2 = createExtensionRegistryPort(regObj2);
    let failBeforeWrite = false;
    const host2 = makeHost(
        paths2,
        {},
        {
            objectRegistry: regObj2,
            registry: {
                read: () => basePort2.read(),
                write: async (snap) => {
                    if (failBeforeWrite) {
                        failBeforeWrite = false;
                        throw new Error("pre-commit write error");
                    }
                    await basePort2.write(snap);
                },
            },
        },
    );
    t.after(async () => await host2.stop().catch(() => undefined));
    await host2.start();
    const service2 = new ExtensionInstallService({ host: host2, paths: paths2 });
    const first2 = await service2.install(await mkSrc(root2, "pre-v1"));
    failBeforeWrite = true;
    await assert.rejects(
        service2.install(await mkSrc(root2, "pre-v2", "2.0.0")),
        /pre-commit write error/u,
    );
    assert.deepEqual(await readdir(join(paths2.codeRoot, "example")), [first2.selectedGeneration]);
    assert.equal(
        (await basePort2.read()).extensions.example?.selectedGeneration,
        first2.selectedGeneration,
    );
});

for (const purge of [false, true]) {
    test(`remove owns same-id reinstall through filesystem cleanup (purge=${purge})`, async (t) => {
        const h = await harness(t);
        await h.service.install(await h.source("race-old"));
        const source = await h.source("race-new", { version: "2.0.0" });
        const otherSource = await h.source("race-other", { id: "other" });
        const entered = deferred(),
            release = deferred();
        const originalRm = fs.rm;
        let blocked = false;
        const mocked = t.mock.method(fs, "rm", async (...args: Parameters<typeof fs.rm>) => {
            if (!blocked && args[0] === join(h.paths.codeRoot, "example")) {
                blocked = true;
                assert.deepEqual(await h.host.list(), []);
                entered.resolve();
                await release.promise;
            }
            return await originalRm(...args);
        });
        syncBuiltinESMExports();
        const removal = h.service.remove("example", purge);
        await entered.promise;
        const installer = new ExtensionInstallService({ host: h.host, paths: h.paths });
        let installed = false;
        const installation = installer.install(source).then(async (record) => {
            installed = true;
            for (const dir of [
                h.paths.runtimeDirectory("example", record.selectedGeneration!),
                h.paths.stateDirectory("example"),
                h.paths.dataDirectory("example"),
            ]) {
                await mkdir(dir, { recursive: true });
                await writeFile(join(dir, "new-data"), "new");
            }
            return record;
        });
        try {
            await installer.install(otherSource);
            await new Promise((r) => setTimeout(r, 100));
            assert.equal(installed, false, "same-id install waits while unrelated ID proceeds");
        } finally {
            release.resolve();
            await Promise.allSettled([removal, installation]);
            mocked.mock.restore();
            syncBuiltinESMExports();
        }
        assert.deepEqual(await removal, { id: "example", purged: purge, removed: true });
        const record = await installation;
        assert.equal(
            await exists(h.paths.generationDirectory("example", record.selectedGeneration!)),
            true,
        );
        for (const dir of [
            h.paths.runtimeDirectory("example", record.selectedGeneration!),
            h.paths.stateDirectory("example"),
            h.paths.dataDirectory("example"),
        ]) {
            assert.equal(await readFile(join(dir, "new-data"), "utf8"), "new");
        }
        await h.host.stop();
        const restarted = await restartHost(t, h.paths);
        assert.equal(
            (await restarted.list()).find((e) => e.id === "example")?.selectedGeneration,
            record.selectedGeneration,
        );
        await invokeCapReg(restarted, "example", "after-reinstall-restart");
        await new ExtensionInstallService({ host: restarted, paths: h.paths }).remove(
            "example",
            true,
        );
        assert.equal(await exists(h.paths.stateDirectory("example")), false);
    });
}

test("install retains failed candidate code until drain and rejects manifest id mismatch against expectedExtensionId", async (t) => {
    const root = await createTestTempDirectory("extension-install-failed-candidate");
    t.after(async () => await rm(root, { force: true, recursive: true }));
    const paths = new ExtensionPathLayout({
        dataHome: join(root, "data"),
        homeDirectory: join(root, "home"),
        runtimeRoot: join(root, "runtime"),
    });
    let healthy = false,
        activations = 0,
        disposals = 0;
    const host = makeHost(paths, {
        importer: async () => ({
            activate() {
                activations++;
            },
            deactivate() {
                disposals++;
                if (!healthy) throw new Error("candidate dispose failed");
            },
        }),
    });
    await host.start();
    t.after(async () => {
        healthy = true;
        await host.stop();
    });
    const installer = new ExtensionInstallService({ host, paths });
    const source = await writeExtensionGen(
        join(root, "source"),
        {
            activation: "lazy",
            apiVersion: EXTENSION_API_VERSION,
            capabilities: [],
            entry: "extension.mjs",
            extensions: {},
            id: "example",
            name: "Example",
            schemaVersion: EXTENSION_MANIFEST_SCHEMA_VERSION,
            version: "1.0.0",
        },
        "export function activate() {}\n",
    );
    await assert.rejects(installer.install(source), /retaining code until candidate drain/);
    const generations = await readdir(join(paths.codeRoot, "example"));
    assert.equal(generations.length, 1);
    await access(join(paths.codeRoot, "example", generations[0]!, "extension.mjs"));
    await assert.rejects(installer.install(source), /failed to drain/);
    assert.equal(activations, 1);
    await assert.rejects(installer.remove("example", false), /not installed/);
    healthy = true;
    await installer.install(source);
    assert.equal(activations, 2);
    assert.equal(disposals, 5);
    await installer.remove("example", false);
    await assert.rejects(access(join(paths.codeRoot, "example")), { code: "ENOENT" });

    const h2 = await harness(t);
    await assert.rejects(
        h2.service.install(await h2.source("browser-masquerade", { id: "browser" }), {
            expectedExtensionId: "agent",
        }),
        /manifest id "browser" does not match expected extension "agent"/u,
    );
    assert.deepEqual(await h2.host.list(), []);
    await assert.rejects(access(join(h2.paths.codeRoot, "browser")), { code: "ENOENT" });
    await assert.rejects(access(join(h2.paths.codeRoot, "agent")), { code: "ENOENT" });
});
