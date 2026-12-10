import assert from "node:assert/strict";
import {
    lstat,
    mkdir,
    mkdtemp,
    readFile,
    rm,
    symlink,
    writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
    assertNoNativeBinaries,
    assertNoSymbolicLinks,
    assertThinAgentExtensionTree,
    sanitizeDeployTree,
    shapeThinAgentExtensionTree,
    stagePiWebStandalone,
} from "./package-agent.mjs";

const repoRoot = new URL("../", import.meta.url);

test("Agent Extension source package owns provider adapters without separate Agent workspace packages", async () => {
    const agentExtension = JSON.parse(
        await readFile(
            new URL("extensions/agent/package.json", repoRoot),
            "utf8",
        ),
    );
    assert.equal(agentExtension.private, true);
    assert.equal(agentExtension.publishConfig, undefined);
    assert.equal(agentExtension.devDependencies.diff, "9.0.0");
    assert.equal(agentExtension.dependencies, undefined);
    await assert.rejects(
        readFile(new URL("packages/agentd/package.json", repoRoot), "utf8"),
    );
    await assert.rejects(
        readFile(
            new URL("packages/agent-provider-pi/package.json", repoRoot),
            "utf8",
        ),
    );
    await assert.rejects(
        readFile(
            new URL("packages/pi-extension/package.json", repoRoot),
            "utf8",
        ),
    );
});

test("thin Agent Extension payload guard rejects private node_modules and bundled Provider artifacts", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "devshell-agent-thin-"));
    t.after(async () => await rm(root, { force: true, recursive: true }));
    await mkdir(join(root, "node_modules", "@portable-devshell", "extension"), {
        recursive: true,
    });
    await assert.rejects(
        () => assertThinAgentExtensionTree(root),
        /must not contain private node_modules/u,
    );
    await rm(join(root, "node_modules"), { force: true, recursive: true });
    await mkdir(join(root, "bundled-providers"), { recursive: true });
    await writeFile(
        join(root, "bundled-providers", "legacy-provider.bundle"),
        "legacy\n",
        "utf8",
    );
    await assert.rejects(
        () => assertThinAgentExtensionTree(root),
        /must not contain bundled Provider artifacts/u,
    );
    await rm(join(root, "bundled-providers"), { force: true, recursive: true });
    await mkdir(join(root, "test"), { recursive: true });
    await assert.rejects(
        () => assertThinAgentExtensionTree(root),
        /must not contain source or test trees/u,
    );
});

test("thin Agent Extension shaping keeps provider adapter code and removes deployment dependencies", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "devshell-agent-shape-"));
    t.after(async () => await rm(root, { force: true, recursive: true }));
    await mkdir(join(root, "dist", "provider", "pi"), { recursive: true });
    await writeFile(
        join(root, "dist", "provider", "pi", "index.js"),
        "export {};\n",
        "utf8",
    );
    await writeFile(
        join(root, "devshell-extension.json"),
        JSON.stringify({
            apiVersion: 2,
            capabilities: ["command"],
            entry: "dist/builtin/index.js",
            id: "agent",
            name: "portable-devshell Agent",
            schemaVersion: 1,
            version: "0.2.0",
        }),
        "utf8",
    );
    await mkdir(join(root, "node_modules", "@portable-devshell", "extension"), {
        recursive: true,
    });
    await mkdir(
        join(root, "node_modules", "@earendil-works", "pi-coding-agent"),
        { recursive: true },
    );
    await writeFile(
        join(root, "package.json"),
        JSON.stringify({ name: "source", type: "module", version: "9.9.9" }),
        "utf8",
    );

    await shapeThinAgentExtensionTree(root);
    await assertThinAgentExtensionTree(root);
    await assert.rejects(() => lstat(join(root, "node_modules")), /ENOENT/u);
    assert.equal(
        await readFile(join(root, "dist", "provider", "pi", "index.js"), "utf8"),
        "export {};\n",
    );
    const manifest = JSON.parse(
        await readFile(join(root, "package.json"), "utf8"),
    );
    assert.equal(manifest.name, "@portable-devshell/agent-extension");
    assert.deepEqual(Object.keys(manifest.dependencies).sort(), []);
    const extensionManifest = JSON.parse(
        await readFile(join(root, "devshell-extension.json"), "utf8"),
    );
    assert.equal(extensionManifest.entry, "dist/builtin/index.js");
});

test("Agent artifact sanitizer removes pnpm deployment metadata and symlink guard remains strict", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "devshell-agent-sanitize-"));
    t.after(async () => await rm(root, { force: true, recursive: true }));
    await mkdir(join(root, "node_modules", ".bin"), { recursive: true });
    await mkdir(join(root, "node_modules", ".pnpm"), { recursive: true });
    await writeFile(join(root, "node_modules", ".modules.yaml"), "x", "utf8");
    await writeFile(join(root, "pnpm-lock.yaml"), "x", "utf8");
    await writeFile(join(root, "plain"), "x", "utf8");
    const nestedBin = join(
        root,
        "node_modules",
        "esbuild",
        "node_modules",
        ".bin",
    );
    await mkdir(nestedBin, { recursive: true });
    await symlink(join(root, "plain"), join(nestedBin, "esbuild"));
    await sanitizeDeployTree(root);
    await assert.rejects(readFile(join(root, "pnpm-lock.yaml"), "utf8"));
    await assert.rejects(() => lstat(nestedBin), /ENOENT/u);

    await symlink(join(root, "plain"), join(root, "link"));
    await assert.rejects(() => assertNoSymbolicLinks(root), /symbolic link/u);
});

test("Agent Extension package.json and devshell-extension.json share the same version", async () => {
    const pkg = JSON.parse(
        await readFile(
            new URL("extensions/agent/package.json", repoRoot),
            "utf8",
        ),
    );
    const manifest = JSON.parse(
        await readFile(
            new URL("extensions/agent/devshell-extension.json", repoRoot),
            "utf8",
        ),
    );
    assert.equal(pkg.version, manifest.version);
});

test("stagePiWebStandalone bundles web standalone runtime, dereferences links, and prunes native optional deps", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "devshell-agent-piweb-"));
    t.after(async () => await rm(root, { force: true, recursive: true }));

    const sourceWeb = join(root, "source-web");
    const standalone = join(sourceWeb, ".next", "standalone");
    const targetExt = join(root, "ext");

    await mkdir(join(standalone, ".next", "static", "chunks"), {
        recursive: true,
    });
    await mkdir(join(standalone, "public"), { recursive: true });
    await mkdir(join(standalone, "node_modules", "quickjs-wasi"), {
        recursive: true,
    });
    await mkdir(join(standalone, "node_modules", ".bin"), { recursive: true });
    await mkdir(join(standalone, "node_modules", "sharp", "dist"), {
        recursive: true,
    });
    await mkdir(
        join(standalone, "node_modules", "@img", "sharp-linux-x64", "lib"),
        { recursive: true },
    );
    await mkdir(
        join(standalone, "node_modules", "@img", "sharp-libvips-linux-x64", "lib"),
        { recursive: true },
    );
    await mkdir(join(standalone, "node_modules", "@next", "swc-linux-x64-gnu"), {
        recursive: true,
    });
    await mkdir(join(sourceWeb, "node_modules", "ignored"), {
        recursive: true,
    });

    await writeFile(
        join(sourceWeb, "package.json"),
        JSON.stringify({ name: "@portable-devshell/pi-web", version: "0.22.0" }),
        "utf8",
    );
    await writeFile(join(standalone, "server.js"), "console.log('ok');\n", "utf8");
    await writeFile(
        join(standalone, ".next", "static", "chunks", "app.js"),
        "export {};\n",
        "utf8",
    );
    await writeFile(
        join(standalone, "public", "offline.html"),
        "<html></html>\n",
        "utf8",
    );
    // Valid WASM header (\0asm) should be accepted as platform-neutral.
    await writeFile(
        join(standalone, "node_modules", "quickjs-wasi", "quickjs.wasm"),
        Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]),
    );
    await symlink(
        join(standalone, "server.js"),
        join(standalone, "node_modules", ".bin", "pi-web"),
    );
    await writeFile(
        join(standalone, "node_modules", "sharp", "dist", "index.cjs"),
        "module.exports = {};\n",
        "utf8",
    );
    await writeFile(
        join(
            standalone,
            "node_modules",
            "@img",
            "sharp-linux-x64",
            "lib",
            "sharp-linux-x64.node",
        ),
        Buffer.from([0x7f, 0x45, 0x4c, 0x46]),
    );
    await writeFile(
        join(
            standalone,
            "node_modules",
            "@img",
            "sharp-libvips-linux-x64",
            "lib",
            "libvips-cpp.so.8.18.8",
        ),
        Buffer.from([0x7f, 0x45, 0x4c, 0x46]),
    );
    await writeFile(
        join(
            standalone,
            "node_modules",
            "@next",
            "swc-linux-x64-gnu",
            "next-swc.linux-x64-gnu.node",
        ),
        Buffer.from([0x7f, 0x45, 0x4c, 0x46]),
    );
    await writeFile(
        join(standalone, "linked-target.txt"),
        "hello\n",
        "utf8",
    );
    await symlink(
        join(standalone, "linked-target.txt"),
        join(standalone, "linked.txt"),
    );

    await mkdir(join(targetExt, "dist"), { recursive: true });
    await stagePiWebStandalone(targetExt, sourceWeb);

    await assertNoSymbolicLinks(targetExt);
    await assertThinAgentExtensionTree(targetExt, { requirePiWeb: true });
    await assert.rejects(
        () => lstat(join(targetExt, "web", "node_modules")),
        /ENOENT/u,
    );
    await assert.rejects(
        () => lstat(join(targetExt, "web", ".next", "standalone", "node_modules", "sharp")),
        /ENOENT/u,
    );
    await assert.rejects(
        () => lstat(join(targetExt, "web", ".next", "standalone", "node_modules", "@img")),
        /ENOENT/u,
    );
    await assert.rejects(
        () => lstat(join(targetExt, "web", ".next", "standalone", "node_modules", "@next")),
        /ENOENT/u,
    );
    assert.equal(
        await readFile(
            join(targetExt, "web", ".next", "standalone", "linked.txt"),
            "utf8",
        ),
        "hello\n",
    );
});

test("thin Agent Extension guard validates required web files and rejects unexpected web trees or native binaries", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "devshell-agent-web-guard-"));
    t.after(async () => await rm(root, { force: true, recursive: true }));

    await assert.rejects(
        () => assertThinAgentExtensionTree(root, { requirePiWeb: true }),
        /missing vendored Pi Web standalone bundle/u,
    );

    await mkdir(
        join(root, "web", ".next", "standalone", ".next", "static"),
        { recursive: true },
    );
    await mkdir(
        join(root, "web", ".next", "standalone", "node_modules", "quickjs-wasi"),
        { recursive: true },
    );
    await writeFile(join(root, "web", "package.json"), "{}\n", "utf8");
    await writeFile(
        join(root, "web", ".next", "standalone", "server.js"),
        "export {};\n",
        "utf8",
    );

    await assert.rejects(
        () => assertThinAgentExtensionTree(root, { requirePiWeb: true }),
        /missing required file: web\/\.next\/standalone\/node_modules\/quickjs-wasi\/quickjs\.wasm/u,
    );

    await writeFile(
        join(
            root,
            "web",
            ".next",
            "standalone",
            "node_modules",
            "quickjs-wasi",
            "quickjs.wasm",
        ),
        Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]),
    );
    await assertThinAgentExtensionTree(root, { requirePiWeb: true });

    // Plain text starting with "MZ" must not be misclassified as a PE binary.
    await writeFile(
        join(root, "web", ".next", "standalone", "mz-text.txt"),
        "MZ is just text here\n",
        "utf8",
    );
    await assertNoNativeBinaries(root);

    // Unexpected web/node_modules outside standalone is forbidden.
    await mkdir(join(root, "web", "node_modules", "foo"), { recursive: true });
    await assert.rejects(
        () => assertThinAgentExtensionTree(root, { requirePiWeb: true }),
        /unexpected web artifact: web\/node_modules/u,
    );
    await rm(join(root, "web", "node_modules"), { force: true, recursive: true });

    // Native .node file inside standalone is forbidden.
    const addonPath = join(
        root,
        "web",
        ".next",
        "standalone",
        "node_modules",
        "native.node",
    );
    await writeFile(addonPath, "stub", "utf8");
    await assert.rejects(
        () => assertThinAgentExtensionTree(root, { requirePiWeb: true }),
        /platform-specific native binary/u,
    );
    await rm(addonPath, { force: true });

    // ELF binary without a native extension is also rejected.
    const elfPath = join(
        root,
        "web",
        ".next",
        "standalone",
        "node_modules",
        "helper-bin",
    );
    await writeFile(elfPath, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01]));
    await assert.rejects(
        () => assertNoNativeBinaries(root),
        /platform-specific ELF binary/u,
    );
    await rm(elfPath, { force: true });
});
