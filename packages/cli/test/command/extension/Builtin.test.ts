import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import test from "node:test";

import { accessExtensionDirectory } from "@portable-devshell/access-extension";
import { artifactExtensionDirectory } from "@portable-devshell/artifact-extension";
import { instanceExtensionDirectory } from "@portable-devshell/instance-extension";
import { commentExtensionDirectory } from "@portable-devshell/comment-extension";
import { direnvExtensionDirectory } from "@portable-devshell/direnv-extension";
import { mcpExtensionDirectory } from "@portable-devshell/mcp-extension";
import { recallExtensionDirectory } from "@portable-devshell/recall-extension";
import { secretExtensionDirectory } from "@portable-devshell/secret-extension";
import { skillExtensionDirectory } from "@portable-devshell/skill-extension";
import { storageExtensionDirectory } from "@portable-devshell/storage-extension";

import { BUILTIN_EXTENSION_IDS } from "../../../../control/src/extension/install/index.ts";
import {
    cliBuiltinExtensionSources,
    resolveCompiledBuiltinDir,
} from "../../../src/command/extension/Builtin.js";

test("CLI lifecycle injects every builtin Extension source including MCP", () => {
    const sources = cliBuiltinExtensionSources();
    const expectedIds = [
        "access",
        "artifact",
        "instance",
        "comment",
        "direnv",
        "recall",
        "skill",
        "secret",
        "storage",
        "mcp",
    ];
    const rawDirs = [
        accessExtensionDirectory(),
        artifactExtensionDirectory(),
        instanceExtensionDirectory(),
        commentExtensionDirectory(),
        direnvExtensionDirectory(),
        recallExtensionDirectory(),
        skillExtensionDirectory(),
        secretExtensionDirectory(),
        storageExtensionDirectory(),
        mcpExtensionDirectory(),
    ];

    assert.deepEqual(
        sources.map((s) => s.id),
        expectedIds,
    );
    for (let i = 0; i < sources.length; i += 1) {
        const s = sources[i]!;
        assert.equal(isAbsolute(s.path), true);
        assert.ok(
            s.path === rawDirs[i] ||
                s.path === rawDirs[i]!.replace(/\/src(\/builtin)?$/u, "/dist$1"),
        );
    }
});

test("every bundled CLI Extension is accepted by the Control builtin installer", () => {
    const bundled = cliBuiltinExtensionSources().map((source) => source.id);
    assert.deepEqual(
        bundled.filter((id) => !BUILTIN_EXTENSION_IDS.has(id)),
        [],
        "CLI bundled Extensions must be installable by Control on first startup",
    );
    assert.deepEqual(
        [...BUILTIN_EXTENSION_IDS].filter((id) => !bundled.includes(id)),
        [],
        "Control must not reserve undocumented builtin identities",
    );
});

test("every bundled builtin extension declares capability.objects and no retired points", () => {
    const retiredPoints = [
        "cli.native-commands",
        "cli.model-commands",
        "code.objects",
        "mcp.tools",
        "services.provides",
        "control.routes",
        "control.streams",
    ];
    let checked = 0;
    for (const source of cliBuiltinExtensionSources()) {
        const manifest = JSON.parse(
            readFileSync(join(source.path, "devshell-extension.json"), "utf8"),
        ) as {
            extensions?: Record<string, unknown> & {
                "capability.objects"?: Array<{
                    id: string;
                    methods?: Array<{ audiences?: string[] }>;
                }>;
            };
        };
        for (const retired of retiredPoints) {
            assert.equal(
                manifest.extensions?.[retired],
                undefined,
                `${source.id} must not declare retired ${retired}`,
            );
        }
        for (const capability of manifest.extensions?.["capability.objects"] ?? []) {
            if (
                Array.isArray(capability.methods) &&
                !capability.methods.some(
                    (method) => !method.audiences || method.audiences.includes("model"),
                )
            )
                continue;
            checked += 1;
        }
    }
    assert.ok(checked > 0, "Expected at least one bundled model capability object");
});

test("resolveCompiledBuiltinDir fails explicitly when compiled manifest is missing for both src and dist inputs", () => {
    for (const dir of ["/tmp/nonexistent-ext/src/builtin", "/tmp/nonexistent-ext/dist/builtin"]) {
        assert.throws(
            () => resolveCompiledBuiltinDir("artifact", dir),
            /not built; missing .*devshell-extension\.json/u,
        );
    }
});
