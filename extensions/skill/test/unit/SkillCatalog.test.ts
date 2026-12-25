import assert from "node:assert/strict";
import { mkdtemp, mkdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
    listSkills,
    loadSkill,
    readSkillFile,
    resolveSkillSource,
    searchSkills,
} from "../../src/builtin/SkillCatalog.ts";

test("skill catalog layers project over managed over global without loading instructions", async () => {
    const root = await mkdtemp(join(tmpdir(), "devshell-skill-layers-"));
    try {
        const workspace = join(root, "workspace");
        const home = join(root, "home");
        const configHome = join(root, "config");
        await skill(workspace, ".agents/skills/review", "Project review", "PROJECT BODY");
        await skill(home, ".devshell/skills/review", "Managed review", "MANAGED BODY");
        await skill(home, ".devshell/skills/build", "Build packages", "BUILD BODY");
        await skill(configHome, "agents/skills/global-only", "Global helper", "GLOBAL BODY");

        const result = await listSkills({ configHome, home, workspace });

        assert.deepEqual(result.skills, [
            { description: "Build packages", name: "build", source: "managed" },
            {
                description: "Global helper",
                name: "global-only",
                source: "global",
            },
            {
                description: "Project review",
                name: "review",
                source: "project",
            },
        ]);
        assert.equal(JSON.stringify(result).includes("PROJECT BODY"), false);
        assert.equal(
            result.warnings.some((warning) => warning.includes("duplicate Skill 'review'")),
            true,
        );
    } finally {
        await rm(root, { force: true, recursive: true });
    }
});

test("skill search stays metadata-only while load discovers related files lazily", async () => {
    const root = await mkdtemp(join(tmpdir(), "devshell-skill-lazy-"));
    try {
        const workspace = join(root, "workspace");
        const home = join(root, "home");
        const configHome = join(root, "config");
        const directory = join(workspace, ".agents/skills/review");
        await skill(
            workspace,
            ".agents/skills/review",
            "Review pull requests",
            "Use the review workflow.",
        );
        await mkdir(join(directory, "scripts"), { recursive: true });
        await writeFile(join(directory, "scripts/check.sh"), "#!/bin/sh\nprintf checked\n", "utf8");
        await writeFile(join(directory, "notes.md"), "extra notes\n", "utf8");

        const searched = await searchSkills("pull", {
            configHome,
            home,
            workspace,
        });
        assert.deepEqual(
            searched.skills.map((entry) => entry.name),
            ["review"],
        );
        assert.equal("content" in searched.skills[0]!, false);
        assert.equal("relatedFiles" in searched.skills[0]!, false);

        const loaded = await loadSkill("review", {
            configHome,
            home,
            workspace,
        });
        assert.equal(loaded.source, "project");
        assert.match(loaded.content, /Use the review workflow/u);
        assert.deepEqual(loaded.relatedFiles, ["notes.md", "scripts/check.sh"]);
    } finally {
        await rm(root, { force: true, recursive: true });
    }
});

test("skill read loads one bounded related file and rejects SKILL.md", async () => {
    const root = await mkdtemp(join(tmpdir(), "devshell-skill-read-"));
    try {
        const workspace = join(root, "workspace");
        const home = join(root, "home");
        const configHome = join(root, "config");
        const directory = join(home, ".devshell/skills/build");
        await skill(home, ".devshell/skills/build", "Build helper", "Build instructions.");
        await mkdir(join(directory, "scripts"), { recursive: true });
        await writeFile(join(directory, "scripts/run.sh"), "#!/bin/sh\nprintf build\n", "utf8");

        const read = await readSkillFile("build", "scripts/run.sh", {
            configHome,
            home,
            workspace,
        });
        assert.equal(read.source, "managed");
        assert.match(read.content, /printf build/u);
        await assert.rejects(
            readSkillFile("build", "SKILL.md", { configHome, home, workspace }),
            /skill load/u,
        );
    } finally {
        await rm(root, { force: true, recursive: true });
    }
});

test("skill load and read reject symlink targets outside the Skill root", async () => {
    const root = await mkdtemp(join(tmpdir(), "devshell-skill-symlink-"));
    try {
        const workspace = join(root, "workspace");
        const home = join(root, "home");
        const configHome = join(root, "config");
        const directory = join(workspace, ".agents/skills/review");
        const outside = join(root, "outside.txt");
        await mkdir(directory, { recursive: true });
        await writeFile(outside, "outside\n", "utf8");
        await symlink(outside, join(directory, "SKILL.md"));
        await assert.rejects(
            loadSkill("review", { configHome, home, workspace }),
            /outside the Skill directory/u,
        );

        await rm(join(directory, "SKILL.md"));
        await writeFile(join(directory, "SKILL.md"), "# Review\n\nInside.\n", "utf8");
        await mkdir(join(directory, "scripts"));
        await symlink(outside, join(directory, "scripts/outside.txt"));
        await assert.rejects(
            readSkillFile("review", "scripts/outside.txt", {
                configHome,
                home,
                workspace,
            }),
            /outside the Skill directory/u,
        );
    } finally {
        await rm(root, { force: true, recursive: true });
    }
});

test("skill catalog follows valid symlinked skill directories and skips ancestor or broken symlinks", async () => {
    const root = await mkdtemp(join(tmpdir(), "devshell-skill-dir-symlink-"));
    try {
        const workspace = join(root, "workspace");
        const home = join(root, "home");
        const configHome = join(root, "config");
        const skillsDir = join(workspace, ".agents/skills");
        const sharedSkill = join(root, "shared/linked-skill");
        await mkdir(skillsDir, { recursive: true });
        await skill(root, "shared/linked-skill", "Linked skill helper", "Linked body.");
        await mkdir(join(sharedSkill, "scripts"), { recursive: true });
        await writeFile(join(sharedSkill, "scripts/run.sh"), "echo ok\n", "utf8");
        await symlink(sharedSkill, join(skillsDir, "linked-skill"));
        await symlink(workspace, join(skillsDir, "ancestor-escape"));
        await symlink(join(root, "does-not-exist"), join(skillsDir, "broken-link"));

        const listed = await listSkills({ configHome, home, workspace });
        assert.deepEqual(listed.skills, [
            { description: "Linked skill helper", name: "linked-skill", source: "project" },
        ]);

        const loaded = await loadSkill("linked-skill", { configHome, home, workspace });
        assert.match(loaded.content, /Linked body/u);
        assert.deepEqual(loaded.relatedFiles, ["scripts/run.sh"]);
        const resolved = await resolveSkillSource("linked-skill", { configHome, home, workspace });
        assert.equal(resolved.root, await realpath(sharedSkill));

        const read = await readSkillFile("linked-skill", "scripts/run.sh", {
            configHome,
            home,
            workspace,
        });
        assert.equal(read.content, "echo ok\n");

        const outside = join(root, "secret.txt");
        await writeFile(outside, "nope\n", "utf8");
        await symlink(outside, join(sharedSkill, "scripts/escape.txt"));
        await assert.rejects(
            readSkillFile("linked-skill", "scripts/escape.txt", { configHome, home, workspace }),
            /outside the Skill directory/u,
        );
        await assert.rejects(
            loadSkill("ancestor-escape", { configHome, home, workspace }),
            /Unknown Skill/u,
        );
    } finally {
        await rm(root, { force: true, recursive: true });
    }
});

test("skill catalog filters managed builtin skills by remote ACL, allowedExtensions, and disable-model-invocation", async () => {
    const root = await mkdtemp(join(tmpdir(), "devshell-skill-policy-"));
    try {
        const workspace = join(root, "workspace");
        const home = join(root, "home");
        const configHome = join(root, "config");
        await mkdir(join(home, ".devshell/skills/devshell-remote"), {
            recursive: true,
        });
        await writeFile(
            join(home, ".devshell/skills/devshell-remote/SKILL.md"),
            "---\nname: devshell-remote\ndescription: Remote workflow\nmetadata:\n  devshell-extension: instance\n  devshell-requires: remote\n---\n# Remote\n",
            "utf8",
        );
        await mkdir(join(home, ".devshell/skills/devshell-browser"), {
            recursive: true,
        });
        await writeFile(
            join(home, ".devshell/skills/devshell-browser/SKILL.md"),
            "---\nname: devshell-browser\ndescription: Browser workflow\nmetadata:\n  devshell-extension: browser\n---\n# Browser\n",
            "utf8",
        );
        await mkdir(join(home, ".devshell/skills/manual-only"), {
            recursive: true,
        });
        await writeFile(
            join(home, ".devshell/skills/manual-only/SKILL.md"),
            "---\nname: manual-only\ndescription: Manual only skill\ndisable-model-invocation: true\n---\n# Manual\n",
            "utf8",
        );

        const restricted = await listSkills({
            configHome,
            home,
            policy: {
                allowedExtensions: ["instance", "skill"],
                remoteAccess: false,
            },
            workspace,
        });
        assert.deepEqual(restricted.skills, []);
        await assert.rejects(
            loadSkill("devshell-remote", {
                configHome,
                home,
                policy: {
                    allowedExtensions: ["instance", "skill"],
                    remoteAccess: false,
                },
                workspace,
            }),
            /not available in this session/u,
        );

        const allowed = await listSkills({
            configHome,
            home,
            policy: {
                allowedExtensions: ["instance", "browser", "skill"],
                remoteAccess: true,
            },
            workspace,
        });
        assert.deepEqual(
            allowed.skills.map((entry) => entry.name),
            ["devshell-browser", "devshell-remote"],
        );
        // disable-model-invocation hides from list, but explicit load still works.
        const manualLoaded = await loadSkill("manual-only", {
            configHome,
            home,
            policy: {
                allowedExtensions: ["instance", "browser", "skill"],
                remoteAccess: true,
            },
            workspace,
        });
        assert.equal(manualLoaded.name, "manual-only");
    } finally {
        await rm(root, { force: true, recursive: true });
    }
});

async function skill(
    base: string,
    relative: string,
    description: string,
    body: string,
): Promise<void> {
    const directory = join(base, relative);
    await mkdir(directory, { recursive: true });
    await writeFile(
        join(directory, "SKILL.md"),
        `---\ndescription: ${description}\n---\n# Skill\n\n${body}\n`,
        "utf8",
    );
}
