import assert from "node:assert/strict";
import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

import { entries as skillEntriesPoint } from "@portable-devshell/extension/skill";
import { controlErrorCodes } from "@portable-devshell/shared";
import {
    createObjectCore,
    ownerPrincipalFromControlSubject,
    registerControlObjects,
} from "../../../../../../../src/object/Public.ts";
import { createSkillHubControlObject } from "../../../../../../../src/extension/api/point/skill/Hub.ts";
import { syncExtensionBuiltinSkills } from "../../../../../../../src/extension/api/point/skill/Sync.ts";
import { createTestTempDirectory } from "../../../../../../../../../test/TestTempDirectory.ts";

const OWNER = ownerPrincipalFromControlSubject({ id: "uid:1000", kind: "local-owner" })!;

test("/control/skills unifies builtin, managed, and global catalogs, reads files, and tracks multi-instance projections", async (t) => {
    const root = await createTestTempDirectory("skill-hub");
    const home = join(root, "home");
    const configHome = join(root, "config");
    const extDir = join(root, "ext-agent");
    const objectCore = createObjectCore();
    t.after(async () => {
        objectCore.dispose();
        await rm(root, { force: true, recursive: true });
    });

    // Builtin skill declared via skill.entries
    await mkdir(join(extDir, "skills", "admin", "references"), { recursive: true });
    await writeFile(
        join(extDir, "skills", "admin", "SKILL.md"),
        "---\nname: admin\ndescription: Control admin guide\n---\n# Admin\n",
    );
    await writeFile(join(extDir, "skills", "admin", "references", "ops.md"), "Ops checklist\n");

    // Managed user skill in ~/.devshell/skills
    await mkdir(join(home, ".devshell", "skills", "deploy"), { recursive: true });
    await writeFile(
        join(home, ".devshell", "skills", "deploy", "SKILL.md"),
        "---\ndescription: Deploy workflow\n---\n# Deploy\n",
    );

    // Global skill in ~/.config/agents/skills
    await mkdir(join(configHome, "agents", "skills", "review"), { recursive: true });
    await writeFile(
        join(configHome, "agents", "skills", "review", "SKILL.md"),
        "---\ndescription: Code review\n---\n# Review\n",
    );

    const extensions = {
        generationDirectory: () => extDir,
        listDeclarations: (pointId: string) =>
            pointId === skillEntriesPoint.id
                ? [
                      {
                          declaration: { directory: "skills/admin", id: "admin" },
                          extensionId: "skill",
                          generation: "g1",
                          id: "admin",
                          pointId,
                      },
                  ]
                : [],
    };
    await syncExtensionBuiltinSkills(extensions, { homeDirectory: home });

    const pushedCalls: Array<{ instance: string; name: string }> = [];
    const registered = registerControlObjects(objectCore, [
        createSkillHubControlObject({
            configHome,
            extensions,
            homeDirectory: home,
            listInstances: () => [
                { enabled: true, name: "box-a", provider: "local", tags: ["prod"] },
                { enabled: true, name: "box-b", provider: "ssh", tags: ["prod", "gpu"] },
                { enabled: false, name: "box-off", provider: "ssh", tags: ["prod"] },
            ],
            objectRegistry: objectCore.registry,
            projectSkill: async ({ instance, name }) => {
                pushedCalls.push({ instance, name });
                return { directory: `/remote/skills/${name}`, transferredBytes: 128 };
            },
        }),
    ]);
    t.after(() => registered.dispose());

    // 1. Unified catalog & list
    const catalog = (await objectCore.dispatcher.invoke(
        OWNER,
        "/control/skills",
        "catalog",
        {},
    )) as {
        skills: Array<{
            description: string;
            files: string[];
            hash: string;
            name: string;
            source: string;
        }>;
    };
    assert.deepEqual(
        catalog.skills.map((s) => [s.name, s.source, s.description]),
        [
            ["admin", "builtin:skill", "Control admin guide"],
            ["deploy", "managed", "Deploy workflow"],
            ["review", "global", "Code review"],
        ],
    );
    assert.deepEqual(catalog.skills[0]?.files, ["SKILL.md", "references/ops.md"]);

    // 2. Read SKILL.md and auxiliary file (and reject path traversal)
    const readMain = (await objectCore.dispatcher.invoke(OWNER, "/control/skills", "read", {
        name: "admin",
    })) as { content: string; path: string };
    assert.equal(readMain.path, "SKILL.md");
    assert.match(readMain.content, /# Admin/u);
    const readAux = (await objectCore.dispatcher.invoke(OWNER, "/control/skills", "read", {
        name: "admin",
        path: "references/ops.md",
    })) as { content: string };
    assert.equal(readAux.content, "Ops checklist\n");
    await assert.rejects(
        () =>
            objectCore.dispatcher.invoke(OWNER, "/control/skills", "read", {
                name: "admin",
                path: "../deploy/SKILL.md",
            }),
        (error: unknown) =>
            typeof error === "object" &&
            error !== null &&
            "code" in error &&
            error.code === controlErrorCodes.invalidTarget,
    );
    await assert.rejects(
        () =>
            objectCore.dispatcher.invoke(OWNER, "/control/skills", "read", {
                name: "admin",
                path: "SKILL.md\0.txt",
            }),
        (error: unknown) =>
            typeof error === "object" &&
            error !== null &&
            "code" in error &&
            error.code === controlErrorCodes.invalidTarget,
    );
    // Intermediate symlinked subdirectory escaping skill root must be rejected
    const outsideDir = join(root, "outside");
    await mkdir(outsideDir, { recursive: true });
    await writeFile(join(outsideDir, "secret.txt"), "TOP_SECRET_OUTSIDE\n");
    await symlink(outsideDir, join(home, ".devshell", "skills", "admin", "refs"));
    await assert.rejects(
        () =>
            objectCore.dispatcher.invoke(OWNER, "/control/skills", "read", {
                name: "admin",
                path: "refs/secret.txt",
            }),
        (error: unknown) =>
            typeof error === "object" &&
            error !== null &&
            "code" in error &&
            error.code === controlErrorCodes.invalidTarget &&
            "message" in error &&
            typeof error.message === "string" &&
            /escapes skill/iu.test(error.message),
    );

    // 3. Push validates explicit instance targets and rejects conflicting tag + instance
    await assert.rejects(
        () =>
            objectCore.dispatcher.invoke(OWNER, "/control/skills", "push", {
                instance: "unknown-box",
                name: "deploy",
            }),
        (error: unknown) =>
            typeof error === "object" &&
            error !== null &&
            "code" in error &&
            error.code === controlErrorCodes.invalidTarget,
    );
    await assert.rejects(
        () =>
            objectCore.dispatcher.invoke(OWNER, "/control/skills", "push", {
                instance: "box-off",
                name: "deploy",
            }),
        (error: unknown) =>
            typeof error === "object" &&
            error !== null &&
            "code" in error &&
            error.code === controlErrorCodes.invalidTarget,
    );
    await assert.rejects(
        () =>
            objectCore.dispatcher.invoke(OWNER, "/control/skills", "push", {
                instance: "box-a",
                name: "deploy",
                tag: "prod",
            }),
        (error: unknown) =>
            typeof error === "object" &&
            error !== null &&
            "code" in error &&
            error.code === controlErrorCodes.invalidTarget,
    );

    // Push by tag pushes only to enabled matching instances and records projection status
    const pushRes = (await objectCore.dispatcher.invoke(OWNER, "/control/skills", "push", {
        name: "deploy",
        tag: "prod",
    })) as { count: number; failedCount: number; instances: string[] };
    assert.equal(pushRes.count, 2);
    assert.equal(pushRes.failedCount, 0);
    assert.deepEqual(pushRes.instances, ["box-a", "box-b"]);
    assert.deepEqual(pushedCalls, [
        { instance: "box-a", name: "deploy" },
        { instance: "box-b", name: "deploy" },
    ]);

    // 4. Projections report inSync=true initially, then inSync=false when local skill changes!
    const proj1 = (await objectCore.dispatcher.invoke(OWNER, "/control/skills", "projections", {
        instance: "box-a",
    })) as {
        instances: Array<{ instance: string; skills: Array<{ inSync: boolean; name: string }> }>;
    };
    assert.equal(proj1.instances.length, 1);
    assert.equal(proj1.instances[0]?.skills[0]?.name, "deploy");
    assert.equal(proj1.instances[0]?.skills[0]?.inSync, true);

    await writeFile(
        join(home, ".devshell", "skills", "deploy", "SKILL.md"),
        "---\ndescription: Deploy v2\n---\n# Deploy v2\n",
    );
    const proj2 = (await objectCore.dispatcher.invoke(OWNER, "/control/skills", "projections", {
        instance: "box-a",
    })) as { instances: Array<{ skills: Array<{ inSync: boolean; name: string }> }> };
    assert.equal(proj2.instances[0]?.skills[0]?.inSync, false);

    // 5. control.skills.projections ObjectDefinition is registered
    assert.ok(objectCore.registry.getDefinition("control.skills.projections"));
});

test("/control/skills push({ all: true }) filters requiresRemoteAcl/disabled extensions, skips oversized SKILL.md, and rethrows AbortError", async (t) => {
    const root = await createTestTempDirectory("skill-hub-policy");
    const home = join(root, "home");
    const extDir = join(root, "ext");
    const objectCore = createObjectCore();
    t.after(async () => {
        objectCore.dispose();
        await rm(root, { force: true, recursive: true });
    });
    await mkdir(join(extDir, "skills", "remote-only"), { recursive: true });
    await writeFile(
        join(extDir, "skills", "remote-only", "SKILL.md"),
        "---\ndescription: Remote\n---\n",
    );
    await mkdir(join(home, ".devshell", "skills", "huge"), { recursive: true });
    await writeFile(join(home, ".devshell", "skills", "huge", "SKILL.md"), "x".repeat(600 * 1024));
    const extensions = {
        generationDirectory: () => extDir,
        listDeclarations: (pointId: string) =>
            pointId === skillEntriesPoint.id
                ? [
                      {
                          declaration: {
                              directory: "skills/remote-only",
                              id: "remote-only",
                              requiresRemoteAcl: true,
                          },
                          extensionId: "instance",
                          generation: "g1",
                          id: "remote-only",
                          pointId,
                      },
                      {
                          declaration: { directory: "skills/remote-only", id: "../evil" },
                          extensionId: "instance",
                          generation: "g1",
                          id: "../evil",
                          pointId,
                      },
                  ]
                : [],
    };
    const pushed: string[] = [];
    const registered = registerControlObjects(objectCore, [
        createSkillHubControlObject({
            extensions,
            homeDirectory: home,
            listInstances: () => [
                { enabled: true, name: "solo", provider: "local", remoteAcl: [], running: true },
                { enabled: true, name: "hub", provider: "local", remoteAcl: ["*"], running: true },
            ],
            objectRegistry: objectCore.registry,
            projectSkill: async ({ instance, name, signal }) => {
                if (signal?.aborted) {
                    const e = new Error("Aborted");
                    e.name = "AbortError";
                    throw e;
                }
                pushed.push(`${instance}:${name}`);
                return { transferredBytes: 10 };
            },
        }),
    ]);
    t.after(() => registered.dispose());
    const catalog = (await objectCore.dispatcher.invoke(
        OWNER,
        "/control/skills",
        "catalog",
        {},
    )) as {
        skills: Array<{ name: string }>;
    };
    // Oversized "huge" and invalid "../evil" are excluded
    assert.deepEqual(
        catalog.skills.map((s) => s.name),
        ["remote-only"],
    );
    await objectCore.dispatcher.invoke(OWNER, "/control/skills", "push", {
        all: true,
        instances: ["solo", "hub"],
    });
    assert.deepEqual(pushed, ["hub:remote-only"]);
});
