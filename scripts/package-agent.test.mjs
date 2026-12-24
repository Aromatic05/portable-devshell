import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
    assertNoNativeBinaries,
    assertNoSymbolicLinks,
    assertThinAgentExtensionTree,
    createDeterministicTarGz,
    PI_WEB_ARCHIVE_FILENAME,
    sanitizeDeployTree,
    shapeThinAgentExtensionTree,
    stagePiWebStandalone,
} from "./package-agent.mjs";
import {
    ensureExtractedPiWebStandalone,
    extractTarGzArchive,
} from "../extensions/agent/src/provider/pi/render/PiWebArchive.ts";

const repoRoot = new URL("../", import.meta.url);
const testTsconfigPath = fileURLToPath(new URL("../tsconfig.test.json", import.meta.url));

async function loadExtensionValidators() {
    const { tsImport } = await import("tsx/esm/api");
    const [{ parseExtensionManifest }, { validateCanonicalCapabilityObjectDescriptor }] =
        await Promise.all([
            tsImport("../packages/extension/src/ExtensionManifest.ts", {
                parentURL: import.meta.url,
                tsconfig: testTsconfigPath,
            }),
            tsImport("../packages/extension/src/domain/capability.ts", {
                parentURL: import.meta.url,
                tsconfig: testTsconfigPath,
            }),
        ]);
    return { parseExtensionManifest, validateCanonicalCapabilityObjectDescriptor };
}

test("Agent Extension source package owns provider adapters without separate Agent workspace packages", async () => {
    const agentExtension = JSON.parse(
        await readFile(new URL("extensions/agent/package.json", repoRoot), "utf8"),
    );
    assert.equal(agentExtension.private, true);
    assert.equal(agentExtension.publishConfig, undefined);
    assert.equal(agentExtension.devDependencies.diff, "9.0.0");
    assert.equal(agentExtension.dependencies, undefined);
    assert.ok(agentExtension.files.includes("dist/devshell-extension.json"));
    await assert.rejects(readFile(new URL("packages/agentd/package.json", repoRoot), "utf8"));
    await assert.rejects(
        readFile(new URL("packages/agent-provider-pi/package.json", repoRoot), "utf8"),
    );
    await assert.rejects(readFile(new URL("packages/pi-extension/package.json", repoRoot), "utf8"));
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
    await writeFile(join(root, "bundled-providers", "legacy-provider.bundle"), "legacy\n", "utf8");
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
    await writeFile(join(root, "dist", "provider", "pi", "index.js"), "export {};\n", "utf8");
    const sourceManifest = JSON.parse(
        await readFile(new URL("extensions/agent/devshell-extension.json", repoRoot), "utf8"),
    );
    await writeFile(
        join(root, "devshell-extension.json"),
        `${JSON.stringify(sourceManifest, null, 2)}\n`,
        "utf8",
    );
    await writeFile(
        join(root, "dist", "devshell-extension.json"),
        `${JSON.stringify(
            {
                ...sourceManifest,
                entry: "builtin/index.js",
                extensions: {
                    ...sourceManifest.extensions,
                    "capability.objects": [
                        {
                            id: "agent",
                            irVersion: 1,
                            methods: [
                                {
                                    audiences: ["model", "native"],
                                    inputSchema: {
                                        additionalProperties: false,
                                        type: "object",
                                    },
                                    mutating: false,
                                    name: "list",
                                    summary: "List active Agents.",
                                    visibility: "caller",
                                },
                            ],
                            scopeLevel: "control",
                            summary: "Manage DevShell Agents.",
                        },
                    ],
                },
            },
            null,
            2,
        )}\n`,
        "utf8",
    );
    await mkdir(join(root, "node_modules", "@portable-devshell", "extension"), {
        recursive: true,
    });
    await mkdir(join(root, "node_modules", "@earendil-works", "pi-coding-agent"), {
        recursive: true,
    });
    await writeFile(
        join(root, "package.json"),
        JSON.stringify({ name: "source", type: "module", version: "9.9.9" }),
        "utf8",
    );

    await shapeThinAgentExtensionTree(root);
    await assertThinAgentExtensionTree(root);
    await assert.rejects(() => lstat(join(root, "node_modules")), /ENOENT/u);
    await assert.rejects(() => lstat(join(root, "dist", "devshell-extension.json")), /ENOENT/u);
    assert.equal(
        await readFile(join(root, "dist", "provider", "pi", "index.js"), "utf8"),
        "export {};\n",
    );
    const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
    assert.equal(manifest.name, "@portable-devshell/agent-extension");
    assert.deepEqual(Object.keys(manifest.dependencies).sort(), []);
    const rawExtensionManifest = await readFile(join(root, "devshell-extension.json"), "utf8");
    assert.ok(rawExtensionManifest.includes('\n  "'));
    const { parseExtensionManifest, validateCanonicalCapabilityObjectDescriptor } =
        await loadExtensionValidators();
    const extensionManifest = parseExtensionManifest(JSON.parse(rawExtensionManifest));
    assert.equal(extensionManifest.entry, "dist/builtin/index.js");
    const capabilityDescriptor = validateCanonicalCapabilityObjectDescriptor(
        extensionManifest.extensions["capability.objects"]?.[0],
    );
    assert.equal(capabilityDescriptor.irVersion, 1);
    assert.equal(capabilityDescriptor.id, "agent");
});

test("Agent artifact sanitizer removes pnpm deployment metadata and symlink guard remains strict", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "devshell-agent-sanitize-"));
    t.after(async () => await rm(root, { force: true, recursive: true }));
    await mkdir(join(root, "node_modules", ".bin"), { recursive: true });
    await mkdir(join(root, "node_modules", ".pnpm"), { recursive: true });
    await writeFile(join(root, "node_modules", ".modules.yaml"), "x", "utf8");
    await writeFile(join(root, "pnpm-lock.yaml"), "x", "utf8");
    await writeFile(join(root, "plain"), "x", "utf8");
    const nestedBin = join(root, "node_modules", "esbuild", "node_modules", ".bin");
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
        await readFile(new URL("extensions/agent/package.json", repoRoot), "utf8"),
    );
    const manifest = JSON.parse(
        await readFile(new URL("extensions/agent/devshell-extension.json", repoRoot), "utf8"),
    );
    assert.equal(pkg.version, manifest.version);
});

test("stagePiWebStandalone packs verified standalone runtime into tar.gz with ZERO node_modules in staged tree and round-trips cleanly", async (t) => {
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
    await mkdir(join(standalone, "node_modules", "@img", "sharp-linux-x64", "lib"), {
        recursive: true,
    });
    await mkdir(join(standalone, "node_modules", "@img", "sharp-libvips-linux-x64", "lib"), {
        recursive: true,
    });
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
    await writeFile(join(standalone, "public", "offline.html"), "<html></html>\n", "utf8");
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
        join(standalone, "node_modules", "@img", "sharp-linux-x64", "lib", "sharp-linux-x64.node"),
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
    await writeFile(join(standalone, "linked-target.txt"), "hello\n", "utf8");
    await symlink(join(standalone, "linked-target.txt"), join(standalone, "linked.txt"));

    await mkdir(join(targetExt, "dist"), { recursive: true });
    await stagePiWebStandalone(targetExt, sourceWeb);

    await assertNoSymbolicLinks(targetExt);
    await assertThinAgentExtensionTree(targetExt, { requirePiWeb: true });

    // Regression check matching packages/control/src/extension/install/index.ts:
    // ZERO path segments named "node_modules" anywhere in the staged extension tree.
    const stagedPaths = await listRelativePaths(targetExt);
    assert.deepEqual(
        stagedPaths.filter((p) => p.split("/").includes("node_modules")),
        [],
    );
    assert.deepEqual(stagedPaths.filter((p) => p.startsWith("web/")).sort(), [
        "web/package.json",
        `web/${PI_WEB_ARCHIVE_FILENAME}`,
    ]);

    // Round-trip unpack via PiWebArchive and confirm pruned optional native deps & dereferenced links.
    const cacheRoot = join(root, "cache");
    const extractedDir = await ensureExtractedPiWebStandalone({
        archivePath: join(targetExt, "web", PI_WEB_ARCHIVE_FILENAME),
        cacheRoot,
    });
    assert.equal(await readFile(join(extractedDir, "server.js"), "utf8"), "console.log('ok');\n");
    assert.equal(await readFile(join(extractedDir, "linked.txt"), "utf8"), "hello\n");
    assert.deepEqual(
        await readFile(join(extractedDir, "node_modules", "quickjs-wasi", "quickjs.wasm")),
        Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]),
    );
    await assert.rejects(() => lstat(join(extractedDir, "node_modules", "sharp")), /ENOENT/u);
    await assert.rejects(() => lstat(join(extractedDir, "node_modules", "@img")), /ENOENT/u);
    await assert.rejects(() => lstat(join(extractedDir, "node_modules", "@next")), /ENOENT/u);
});

test("stagePiWebStandalone rejects missing required standalone files and native binaries inside standalone", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "devshell-agent-stage-guard-"));
    t.after(async () => await rm(root, { force: true, recursive: true }));

    const sourceWeb = join(root, "source-web");
    const standalone = join(sourceWeb, ".next", "standalone");
    const targetExt = join(root, "ext");

    await mkdir(join(standalone, ".next", "static"), { recursive: true });
    await mkdir(join(standalone, "node_modules", "quickjs-wasi"), {
        recursive: true,
    });
    await writeFile(join(sourceWeb, "package.json"), "{}\n", "utf8");
    await writeFile(join(standalone, "server.js"), "export {};\n", "utf8");

    await assert.rejects(
        () => stagePiWebStandalone(targetExt, sourceWeb),
        /missing required file: node_modules\/quickjs-wasi\/quickjs\.wasm/u,
    );

    await writeFile(
        join(standalone, "node_modules", "quickjs-wasi", "quickjs.wasm"),
        Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]),
    );

    // Native .node file inside standalone is forbidden before archiving.
    const addonPath = join(standalone, "node_modules", "native.node");
    await writeFile(addonPath, "stub", "utf8");
    await assert.rejects(
        () => stagePiWebStandalone(targetExt, sourceWeb),
        /platform-specific native binary/u,
    );
    await rm(addonPath, { force: true });

    // ELF binary without a native extension is also rejected before archiving.
    const elfPath = join(standalone, "node_modules", "helper-bin");
    await writeFile(elfPath, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01]));
    await assert.rejects(
        () => stagePiWebStandalone(targetExt, sourceWeb),
        /platform-specific ELF binary/u,
    );
    await rm(elfPath, { force: true });

    // Plain text starting with "MZ" must not be misclassified as a PE binary.
    await writeFile(join(standalone, "mz-text.txt"), "MZ is just text here\n", "utf8");
    await stagePiWebStandalone(targetExt, sourceWeb);
    await assertThinAgentExtensionTree(targetExt, { requirePiWeb: true });
});

test("thin Agent Extension guard forbids node_modules anywhere and restricts web/ to package.json + archive", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "devshell-agent-web-guard-"));
    t.after(async () => await rm(root, { force: true, recursive: true }));

    await assert.rejects(
        () => assertThinAgentExtensionTree(root, { requirePiWeb: true }),
        /missing vendored Pi Web standalone bundle/u,
    );

    await mkdir(join(root, "web"), { recursive: true });
    await writeFile(join(root, "web", "package.json"), "{}\n", "utf8");
    await assert.rejects(
        () => assertThinAgentExtensionTree(root, { requirePiWeb: true }),
        /missing required file: web\/pi-web-standalone\.tar\.gz/u,
    );

    const dummySrc = join(root, "dummy-src");
    await mkdir(dummySrc, { recursive: true });
    await writeFile(join(dummySrc, "server.js"), "export {};\n", "utf8");
    await createDeterministicTarGz(dummySrc, join(root, "web", PI_WEB_ARCHIVE_FILENAME));
    await assertThinAgentExtensionTree(root, { requirePiWeb: true });

    // Nested node_modules anywhere in extension tree is strictly forbidden.
    await mkdir(join(root, "dist", "nested", "node_modules", "foo"), {
        recursive: true,
    });
    await assert.rejects(
        () => assertThinAgentExtensionTree(root, { requirePiWeb: true }),
        /must not contain private node_modules: dist\/nested\/node_modules/u,
    );
    await rm(join(root, "dist"), { force: true, recursive: true });

    // Unpacked web/.next/standalone/node_modules is forbidden.
    await mkdir(join(root, "web", ".next", "standalone", "node_modules"), {
        recursive: true,
    });
    await assert.rejects(
        () => assertThinAgentExtensionTree(root, { requirePiWeb: true }),
        /unexpected web artifact: web\/\.next|must not contain private node_modules/u,
    );
    await rm(join(root, "web", ".next"), { force: true, recursive: true });

    // Unexpected extra file in web/ is forbidden.
    await writeFile(join(root, "web", "extra.txt"), "nope\n", "utf8");
    await assert.rejects(
        () => assertThinAgentExtensionTree(root, { requirePiWeb: true }),
        /unexpected web artifact: web\/extra\.txt/u,
    );
    await rm(join(root, "web", "extra.txt"), { force: true });

    // Plain text starting with "MZ" must not be misclassified as a PE binary.
    await mkdir(join(root, "dist"), { recursive: true });
    await writeFile(join(root, "dist", "mz-text.txt"), "MZ is just text here\n", "utf8");
    await assertNoNativeBinaries(root);

    // Round-trip verify tar.gz created by createDeterministicTarGz
    const roundTripOut = join(root, "roundtrip");
    await extractTarGzArchive(join(root, "web", PI_WEB_ARCHIVE_FILENAME), roundTripOut);
    assert.equal(await readFile(join(roundTripOut, "server.js"), "utf8"), "export {};\n");
});

test("stagePiWebStandalone fails fast on circular symlinks in standalone or referenced node_modules", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "devshell-agent-cycle-"));
    t.after(async () => await rm(root, { force: true, recursive: true }));

    const sourceWeb = join(root, "source-web");
    const standalone = join(sourceWeb, ".next", "standalone");
    const externalNodeModules = join(sourceWeb, "node_modules");
    const targetExt = join(root, "ext");

    await mkdir(join(standalone, "node_modules"), { recursive: true });
    await mkdir(externalNodeModules, { recursive: true });
    await writeFile(
        join(sourceWeb, "package.json"),
        JSON.stringify({ name: "@portable-devshell/pi-web", version: "0.22.0" }),
        "utf8",
    );
    await writeFile(join(standalone, "server.js"), "console.log('ok');\n", "utf8");

    // Reproduce the exact self-referential node_modules/node_modules cycle copied by Next standalone.
    await symlink(externalNodeModules, join(externalNodeModules, "node_modules"));
    await symlink(externalNodeModules, join(standalone, "node_modules", "node_modules"));

    await assert.rejects(
        () => stagePiWebStandalone(targetExt, sourceWeb),
        /Circular symbolic link detected while staging Pi Web standalone runtime/u,
    );
});

async function listRelativePaths(root) {
    const results = [];
    const descend = async (dir, prefix) => {
        const names = await readdir(dir);
        for (const name of names) {
            const full = join(dir, name);
            const rel = prefix.length === 0 ? name : `${prefix}/${name}`;
            results.push(rel);
            const metadata = await lstat(full);
            if (metadata.isDirectory() && !metadata.isSymbolicLink()) {
                await descend(full, rel);
            }
        }
    };
    await descend(root, "");
    return results;
}
