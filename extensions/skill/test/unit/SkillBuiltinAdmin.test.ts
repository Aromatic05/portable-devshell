import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import type { ExtensionContext } from "@portable-devshell/extension";

import { activate, parseSkillFrontmatter } from "../../src/builtin/index.ts";

async function collectRelativeFiles(root: string): Promise<string[]> {
    const results: string[] = [];
    async function walk(directory: string): Promise<void> {
        const entries = await readdir(directory, { withFileTypes: true });
        for (const entry of entries.sort((a, b) =>
            a.name.localeCompare(b.name),
        )) {
            assert.equal(
                entry.isSymbolicLink(),
                false,
                `Skill directory must not contain symlinks: ${join(directory, entry.name)}`,
            );
            const fullPath = join(directory, entry.name);
            if (entry.isDirectory()) {
                await walk(fullPath);
            } else if (entry.isFile()) {
                results.push(relative(root, fullPath).replaceAll("\\", "/"));
            }
        }
    }
    await walk(root);
    return results.sort();
}

test("builtin skill extension declares, registers, and mirrors the unified devshell-admin skill", async () => {
    const manifest = JSON.parse(
        await readFile(
            new URL("../../src/builtin/devshell-extension.json", import.meta.url),
            "utf8",
        ),
    ) as {
        extensions?: {
            "skill.entries"?: Array<{ directory: string; id: string }>;
        };
    };

    assert.deepEqual(manifest.extensions?.["skill.entries"], [
        { directory: "skills/devshell-admin", id: "devshell-admin" },
    ]);

    const registrations: Array<{ id: string; pointId: string }> = [];
    const context: ExtensionContext = {
        capabilities: {},
        generation: "g1",
        id: "skill",
        logger: { debug() {}, error() {}, info() {}, warn() {} },
        paths: {
            codeDirectory: "/code",
            dataDirectory: "/data",
            runtimeDirectory: "/runtime",
            stateDirectory: "/state",
        },
        register(point, id) {
            registrations.push({ id, pointId: point.id });
        },
        version: "0.1.0",
    };

    activate(context);
    assert.ok(
        registrations.some(
            (entry) =>
                entry.pointId === "skill.entries" &&
                entry.id === "devshell-admin",
        ),
    );

    const repoRoot = fileURLToPath(
        new URL("../../../../.agents/skills/devshell-admin", import.meta.url),
    );
    const builtinRoot = fileURLToPath(
        new URL(
            "../../src/builtin/skills/devshell-admin",
            import.meta.url,
        ),
    );

    const repoFiles = await collectRelativeFiles(repoRoot);
    const builtinFiles = await collectRelativeFiles(builtinRoot);
    assert.deepEqual(
        builtinFiles,
        repoFiles,
        "Run `pnpm --filter @portable-devshell/skill-extension sync:skill` to sync .agents/skills/devshell-admin into extensions/skill",
    );

    for (const relPath of repoFiles) {
        const expected = await readFile(join(repoRoot, relPath));
        const actual = await readFile(join(builtinRoot, relPath));
        assert.deepEqual(
            actual,
            expected,
            `Mismatch in ${relPath}; run \`pnpm --filter @portable-devshell/skill-extension sync:skill\``,
        );
    }

    const skillMarkdown = await readFile(join(builtinRoot, "SKILL.md"), "utf8");
    const parsed = parseSkillFrontmatter(skillMarkdown);
    assert.equal(parsed.name, "devshell-admin");
    assert.equal(parsed.disableModelInvocation, false);
    assert.equal(parsed.metadata["devshell-extension"], "skill");
    assert.ok(parsed.description.length > 0);
});
