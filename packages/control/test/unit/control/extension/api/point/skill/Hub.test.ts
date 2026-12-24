import assert from "node:assert/strict";
import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";

import { entries as skillEntriesPoint } from "@portable-devshell/extension/skill";
import { controlErrorCodes, type JsonValue } from "@portable-devshell/shared";
import {
    createObjectCore,
    ownerPrincipalFromControlSubject,
    registerControlObjects,
} from "../../../../../../../src/object/Public.ts";
import { createSkillHubControlObject } from "../../../../../../../src/extension/api/point/skill/Hub.ts";
import { syncExtensionBuiltinSkills } from "../../../../../../../src/extension/api/point/skill/Sync.ts";
import { createTestTempDirectory } from "../../../../../../../../../test/TestTempDirectory.ts";

const OWNER = ownerPrincipalFromControlSubject({ id: "uid:1000", kind: "local-owner" })!;

const writeDoc = async (path: string, content: string) => {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content);
};

const isInvalidTarget = (msgRe?: RegExp) => (error: unknown) =>
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === controlErrorCodes.invalidTarget &&
    (!msgRe ||
        ("message" in error && typeof error.message === "string" && msgRe.test(error.message)));

test("/control/skills unifies builtin, managed, and global catalogs, reads files, and tracks multi-instance projections", async (t) => {
    const root = await createTestTempDirectory("skill-hub");
    const home = join(root, "home");
    const configHome = join(root, "config");
    const extDir = join(root, "ext-agent");
    const core = createObjectCore();
    t.after(async () => {
        core.dispose();
        await rm(root, { force: true, recursive: true });
    });

    await writeDoc(
        join(extDir, "skills/admin/SKILL.md"),
        "---\nname: admin\ndescription: Control admin guide\n---\n# Admin\n",
    );
    await writeDoc(join(extDir, "skills/admin/references/ops.md"), "Ops checklist\n");
    await writeDoc(
        join(home, ".devshell/skills/deploy/SKILL.md"),
        "---\ndescription: Deploy workflow\n---\n# Deploy\n",
    );
    await writeDoc(
        join(configHome, "agents/skills/review/SKILL.md"),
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
    const registered = registerControlObjects(core, [
        createSkillHubControlObject({
            configHome,
            extensions,
            homeDirectory: home,
            listInstances: () => [
                { enabled: true, name: "box-a", provider: "local", tags: ["prod"] },
                { enabled: true, name: "box-b", provider: "ssh", tags: ["prod", "gpu"] },
                { enabled: false, name: "box-off", provider: "ssh", tags: ["prod"] },
            ],
            objectRegistry: core.registry,
            projectSkill: async ({ instance, name }) => {
                pushedCalls.push({ instance, name });
                return { directory: `/remote/skills/${name}`, transferredBytes: 128 };
            },
        }),
    ]);
    t.after(() => registered.dispose());
    const inv = <T>(method: string, input: JsonValue = {}) =>
        core.dispatcher.invoke(OWNER, "/control/skills", method, input) as Promise<T>;

    // 1. Unified catalog & list
    const catalog = await inv<{
        skills: Array<{ description: string; files: string[]; name: string; source: string }>;
    }>("catalog");
    assert.deepEqual(
        catalog.skills.map((s) => [s.name, s.source, s.description]),
        [
            ["admin", "builtin:skill", "Control admin guide"],
            ["deploy", "managed", "Deploy workflow"],
            ["review", "global", "Code review"],
        ],
    );
    assert.deepEqual(catalog.skills[0]?.files, ["SKILL.md", "references/ops.md"]);

    // 2. Read SKILL.md, auxiliary file, and reject traversal/null-byte/symlink escape
    const readMain = await inv<{ content: string; path: string }>("read", { name: "admin" });
    assert.equal(readMain.path, "SKILL.md");
    assert.match(readMain.content, /# Admin/u);
    assert.equal(
        (await inv<{ content: string }>("read", { name: "admin", path: "references/ops.md" }))
            .content,
        "Ops checklist\n",
    );
    await writeDoc(join(root, "outside/secret.txt"), "TOP_SECRET_OUTSIDE\n");
    await symlink(join(root, "outside"), join(home, ".devshell/skills/admin/refs"));
    for (const [path, re] of [
        ["../deploy/SKILL.md", undefined],
        ["SKILL.md\0.txt", undefined],
        ["refs/secret.txt", /escapes skill/iu],
    ] as const) {
        await assert.rejects(() => inv("read", { name: "admin", path }), isInvalidTarget(re));
    }

    // 3. Push validation & tag-based push
    const badPushes: Array<Record<string, string>> = [
        { instance: "unknown-box", name: "deploy" },
        { instance: "box-off", name: "deploy" },
        { instance: "box-a", name: "deploy", tag: "prod" },
    ];
    for (const badPush of badPushes) {
        await assert.rejects(() => inv("push", badPush), isInvalidTarget());
    }
    const pushRes = await inv<{ count: number; failedCount: number; instances: string[] }>("push", {
        name: "deploy",
        tag: "prod",
    });
    assert.deepEqual(
        [pushRes.count, pushRes.failedCount, pushRes.instances],
        [2, 0, ["box-a", "box-b"]],
    );
    assert.deepEqual(pushedCalls, [
        { instance: "box-a", name: "deploy" },
        { instance: "box-b", name: "deploy" },
    ]);

    // 4. Projections report inSync=true initially, then inSync=false after edit
    const readProj = () =>
        inv<{ instances: Array<{ skills: Array<{ inSync: boolean; name: string }> }> }>(
            "projections",
            { instance: "box-a" },
        );
    const proj1 = await readProj();
    assert.deepEqual(
        [
            proj1.instances.length,
            proj1.instances[0]?.skills[0]?.name,
            proj1.instances[0]?.skills[0]?.inSync,
        ],
        [1, "deploy", true],
    );
    await writeDoc(
        join(home, ".devshell/skills/deploy/SKILL.md"),
        "---\ndescription: Deploy v2\n---\n# Deploy v2\n",
    );
    assert.equal((await readProj()).instances[0]?.skills[0]?.inSync, false);

    // 5. control.skills.projections ObjectDefinition is registered
    assert.ok(core.registry.getDefinition("control.skills.projections"));
});

test("/control/skills push({ all: true }) filters requiresRemoteAcl/disabled extensions, skips oversized SKILL.md, and rethrows AbortError", async (t) => {
    const root = await createTestTempDirectory("skill-hub-policy");
    const home = join(root, "home");
    const extDir = join(root, "ext");
    const core = createObjectCore();
    t.after(async () => {
        core.dispose();
        await rm(root, { force: true, recursive: true });
    });
    await writeDoc(join(extDir, "skills/remote-only/SKILL.md"), "---\ndescription: Remote\n---\n");
    await writeDoc(join(home, ".devshell/skills/huge/SKILL.md"), "x".repeat(600 * 1024));

    const pushed: string[] = [];
    const registered = registerControlObjects(core, [
        createSkillHubControlObject({
            extensions: {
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
            },
            homeDirectory: home,
            listInstances: () => [
                { enabled: true, name: "solo", provider: "local", remoteAcl: [], running: true },
                { enabled: true, name: "hub", provider: "local", remoteAcl: ["*"], running: true },
            ],
            objectRegistry: core.registry,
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
    const catalog = (await core.dispatcher.invoke(OWNER, "/control/skills", "catalog", {})) as {
        skills: Array<{ name: string }>;
    };
    assert.deepEqual(
        catalog.skills.map((s) => s.name),
        ["remote-only"],
    );
    await core.dispatcher.invoke(OWNER, "/control/skills", "push", {
        all: true,
        instances: ["solo", "hub"],
    });
    assert.deepEqual(pushed, ["hub:remote-only"]);
});
