import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { entries as skillEntries } from "@portable-devshell/extension/skill";

import type { ExtensionCatalogRegistration } from "../../../../src/extension/discovery/Catalog.ts";
import {
    builtinSkillManifestFile,
    managedSkillsRoot,
    syncExtensionBuiltinSkills,
} from "../../../../src/extension/api/point/skill/Sync.ts";

test("syncExtensionBuiltinSkills syncs, updates unmodified, preserves user edits, and cleans up removed skills", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "devshell-skill-sync-"));
    t.after(async () => await rm(root, { force: true, recursive: true }));

    const home = join(root, "home");
    const extRoot = join(root, "ext");
    const remoteDir = join(extRoot, "instance", "g1", "skills", "devshell-remote");
    const browserDir = join(extRoot, "browser", "g1", "skills", "devshell-browser");
    await mkdir(remoteDir, { recursive: true });
    await mkdir(browserDir, { recursive: true });
    await writeFile(join(remoteDir, "SKILL.md"), "# Remote v1\n", "utf8");
    await writeFile(join(browserDir, "SKILL.md"), "# Browser v1\n", "utf8");

    let registrations: ExtensionCatalogRegistration[] = [
        {
            declaration: {
                directory: "skills/devshell-remote",
                id: "devshell-remote",
                requiresRemoteAcl: true,
            },
            extensionId: "instance",
            generation: "g1",
            id: "devshell-remote",
            pointId: skillEntries.id,
        },
        {
            declaration: {
                directory: "skills/devshell-browser",
                id: "devshell-browser",
            },
            extensionId: "browser",
            generation: "g1",
            id: "devshell-browser",
            pointId: skillEntries.id,
        },
    ];

    const extensions = {
        generationDirectory: (id: string, generation: string) =>
            join(extRoot, id, generation),
        listDeclarations: (pointId: string) =>
            pointId === skillEntries.id ? registrations : [],
    };

    const first = await syncExtensionBuiltinSkills(extensions, {
        homeDirectory: home,
    });
    assert.deepEqual(first.synced, ["devshell-remote", "devshell-browser"]);
    assert.equal(
        await readFile(
            join(managedSkillsRoot(home), "devshell-remote", "SKILL.md"),
            "utf8",
        ),
        "# Remote v1\n",
    );
    const manifest = JSON.parse(
        await readFile(builtinSkillManifestFile(home), "utf8"),
    ) as {
        entries: Record<
            string,
            { extensionId: string; hash: string; requiresRemoteAcl: boolean }
        >;
    };
    assert.equal(manifest.entries["devshell-remote"]?.extensionId, "instance");
    assert.equal(manifest.entries["devshell-remote"]?.requiresRemoteAcl, true);
    assert.equal(manifest.entries["devshell-browser"]?.extensionId, "browser");
    assert.equal(manifest.entries["devshell-browser"]?.requiresRemoteAcl, false);

    // User customizes devshell-browser; instance upgrades devshell-remote to v2.
    await writeFile(
        join(managedSkillsRoot(home), "devshell-browser", "SKILL.md"),
        "# Custom Browser\n",
        "utf8",
    );
    const remoteDirV2 = join(extRoot, "instance", "g2", "skills", "devshell-remote");
    const browserDirV2 = join(extRoot, "browser", "g2", "skills", "devshell-browser");
    await mkdir(remoteDirV2, { recursive: true });
    await mkdir(browserDirV2, { recursive: true });
    await writeFile(join(remoteDirV2, "SKILL.md"), "# Remote v2\n", "utf8");
    await writeFile(join(browserDirV2, "SKILL.md"), "# Browser v2\n", "utf8");
    registrations = registrations.map((entry) => ({
        ...entry,
        generation: "g2",
    }));

    const second = await syncExtensionBuiltinSkills(extensions, {
        homeDirectory: home,
    });
    assert.deepEqual(second.synced, ["devshell-remote"]);
    assert.deepEqual(second.skippedCustomized, ["devshell-browser"]);
    assert.equal(
        await readFile(
            join(managedSkillsRoot(home), "devshell-remote", "SKILL.md"),
            "utf8",
        ),
        "# Remote v2\n",
    );
    assert.equal(
        await readFile(
            join(managedSkillsRoot(home), "devshell-browser", "SKILL.md"),
            "utf8",
        ),
        "# Custom Browser\n",
    );

    // Removing both extensions cleans up unmodified devshell-remote, preserves customized devshell-browser.
    registrations = [];
    const third = await syncExtensionBuiltinSkills(extensions, {
        homeDirectory: home,
    });
    assert.deepEqual(third.removed, ["devshell-remote"]);
    assert.equal(
        await readFile(
            join(managedSkillsRoot(home), "devshell-browser", "SKILL.md"),
            "utf8",
        ),
        "# Custom Browser\n",
    );
});
