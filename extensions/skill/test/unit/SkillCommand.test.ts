import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { ExtensionContext } from "@portable-devshell/extension";
import type { CliNativeCommandInvocationContext } from "@portable-devshell/extension/cli";

import { executeSkillCommand } from "../../src/builtin/SkillCommand.ts";

function invocation(
    workingDirectory: string,
    localOwner = true,
): CliNativeCommandInvocationContext {
    return {
        localOwner,
        requestId: "req-1",
        signal: new AbortController().signal,
        workingDirectory,
    };
}

function context(options: {
    events: string[];
    instanceObserve?: ExtensionContext["capabilities"]["instanceObserve"];
    projectionFailure?: Error;
    projectionFailureForInstance?: (instance: string) => Error | undefined;
}): ExtensionContext {
    const generation = `sha256-${"a".repeat(64)}`;
    return {
        capabilities: {
            assets: {
                async installBundle() {
                    throw new Error("not used");
                },
                async installDirectory(sourcePath) {
                    options.events.push(`asset.install:${sourcePath}`);
                    return { directory: "/asset", generation };
                },
                async listBundles() {
                    return [];
                },
                async projectBundle(input) {
                    const instanceFailure = options.projectionFailureForInstance?.(
                        input.target.instance,
                    );
                    if (instanceFailure !== undefined) throw instanceFailure;
                    options.events.push(
                        `asset.project:${input.target.instance}:${input.target.collection}:${input.target.key}:${input.overwrite}`,
                    );
                    if (options.projectionFailure !== undefined)
                        throw options.projectionFailure;
                    return {
                        directory: `/remote/.devshell/skills/${input.target.key}`,
                        transferredBytes: 123,
                    };
                },
                async removeBundle() {},
                async resolveBundle() {
                    return undefined;
                },
            },
            ...(options.instanceObserve !== undefined
                ? { instanceObserve: options.instanceObserve }
                : {}),
        },
        generation: "g1",
        id: "skill",
        logger: {
            debug() {},
            error() {},
            info() {},
            warn() {},
        },
        paths: {
            codeDirectory: "/code",
            dataDirectory: "/data",
            runtimeDirectory: "/runtime",
            stateDirectory: "/state",
        },
        register() {},
        version: "0.1.0",
    };
}

test("Skill command discovers project Skills from the local-owner CLI working directory", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "skill-extension-command-"));
    t.after(async () => await rm(root, { force: true, recursive: true }));
    const skillDirectory = join(root, ".agents", "skills", "review");
    await mkdir(skillDirectory, { recursive: true });
    await writeFile(
        join(skillDirectory, "SKILL.md"),
        "---\ndescription: Review changes\n---\n# Review\n",
        "utf8",
    );
    const events: string[] = [];

    const result = await executeSkillCommand(
        context({ events }),
        ["list"],
        invocation(root),
    );

    assert.equal(result.kind, "json");
    const value =
        result.kind === "json"
            ? (result.value as {
                  skills: Array<{
                      description: string;
                      name: string;
                      source: string;
                  }>;
              })
            : undefined;
    assert.deepEqual(
        value?.skills.find((skill) => skill.name === "review"),
        { description: "Review changes", name: "review", source: "project" },
    );
    assert.deepEqual(events, []);
});

test("Skill get snapshots one selected Skill and projects it as an instance-scoped resource", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "skill-extension-get-"));
    t.after(async () => await rm(root, { force: true, recursive: true }));
    const skillDirectory = join(root, ".agents", "skills", "Review changes");
    await mkdir(skillDirectory, { recursive: true });
    await writeFile(
        join(skillDirectory, "SKILL.md"),
        "# Review\n\nReview changes.\n",
        "utf8",
    );
    const events: string[] = [];

    const result = await executeSkillCommand(
        context({ events }),
        ["get", "Review changes", "remote-one"],
        invocation(root),
    );

    assert.equal(result.kind, "json");
    assert.deepEqual(events, [
        `asset.install:${skillDirectory}`,
        "asset.project:remote-one:skills:Review changes:true",
    ]);
    assert.deepEqual(result.kind === "json" ? result.value : undefined, {
        generation: `sha256-${"a".repeat(64)}`,
        name: "Review changes",
        source: "project",
        target: {
            collection: "skills",
            instance: "remote-one",
            key: "Review changes",
        },
        projection: {
            directory: "/remote/.devshell/skills/Review changes",
            transferredBytes: 123,
        },
    });
});

test("Skill get surfaces projection failure without opening a Worker tool session", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "skill-extension-failure-"));
    t.after(async () => await rm(root, { force: true, recursive: true }));
    const skillDirectory = join(root, ".agents", "skills", "review");
    await mkdir(skillDirectory, { recursive: true });
    await writeFile(join(skillDirectory, "SKILL.md"), "# Review\n", "utf8");
    const events: string[] = [];

    await assert.rejects(
        executeSkillCommand(
            context({
                events,
                projectionFailure: new Error("projection failed"),
            }),
            ["get", "review", "remote-one"],
            invocation(root),
        ),
        /projection failed/u,
    );
    assert.deepEqual(events, [
        `asset.install:${skillDirectory}`,
        "asset.project:remote-one:skills:review:true",
    ]);
});

test("Skill commands reject non-owner callers and invalid resource targets", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "skill-extension-authority-"));
    t.after(async () => await rm(root, { force: true, recursive: true }));
    const events: string[] = [];

    await assert.rejects(
        executeSkillCommand(
            context({ events }),
            ["list"],
            invocation(root, false),
        ),
        /local owner CLI/u,
    );
    await assert.rejects(
        executeSkillCommand(
            context({ events }),
            ["get", "review", "Bad_ID"],
            invocation(root),
        ),
        /instance name is invalid/u,
    );
});


test("Skill get retries projection with a fresh snapshot of real related files", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "skill-extension-retry-"));
    t.after(async () => await rm(root, { force: true, recursive: true }));
    const directory = join(root, ".agents", "skills", "review");
    await mkdir(join(directory, "references"), { recursive: true });
    await writeFile(join(directory, "SKILL.md"), "# Review\n");
    const related = join(directory, "references", "checklist.md");
    await writeFile(related, "first revision\n");
    const options: { events: string[]; projectionFailure?: Error } = {
        events: [], projectionFailure: new Error("target temporarily unavailable"),
    };
    const extension = context(options);
    const assets = extension.capabilities.assets!;
    const install = assets.installDirectory.bind(assets);
    const snapshots: string[] = [];
    assets.installDirectory = async (sourcePath) => {
        snapshots.push(await readFile(join(sourcePath, "references", "checklist.md"), "utf8"));
        return await install(sourcePath);
    };
    await assert.rejects(executeSkillCommand(extension, ["get", "review", "remote-one"], invocation(root)), /target temporarily unavailable/u);
    await writeFile(related, "corrected revision\n");
    delete options.projectionFailure;
    const result = await executeSkillCommand(extension, ["get", "review", "remote-one"], invocation(root));
    assert.equal(result.kind, "json");
    assert.deepEqual(snapshots, ["first revision\n", "corrected revision\n"]);
    assert.deepEqual(options.events, [
        `asset.install:${directory}`, "asset.project:remote-one:skills:review:true",
        `asset.install:${directory}`, "asset.project:remote-one:skills:review:true",
    ]);
    assert.equal(await readFile(related, "utf8"), "corrected revision\n");
    assert.ok(result.value !== null && typeof result.value === "object" && !Array.isArray(result.value));
    assert.deepEqual(result.value.projection, {
        directory: "/remote/.devshell/skills/review",
        transferredBytes: 123,
    });
});

test("Skill push supports single-segment instance names and --all", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "skill-extension-push-"));
    t.after(async () => await rm(root, { force: true, recursive: true }));
    const reviewDir = join(root, ".agents", "skills", "review");
    await mkdir(reviewDir, { recursive: true });
    await writeFile(join(reviewDir, "SKILL.md"), "# Review\n", "utf8");
    const events: string[] = [];

    const single = await executeSkillCommand(
        context({ events }),
        ["push", "review", "local"],
        invocation(root),
    );
    assert.equal(single.kind, "json");
    assert.deepEqual(events, [
        `asset.install:${reviewDir}`,
        "asset.project:local:skills:review:true",
    ]);

    events.length = 0;
    const allResult = await executeSkillCommand(
        context({ events }),
        ["push", "--all", "local"],
        invocation(root),
    );
    assert.equal(allResult.kind, "json");
    assert.ok(events.includes("asset.project:local:skills:review:true"));
});

test("Skill push supports multiple instances and --tag targeting with per-host resilience", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "skill-extension-batch-"));
    t.after(async () => await rm(root, { force: true, recursive: true }));
    const reviewDir = join(root, ".agents", "skills", "review");
    await mkdir(reviewDir, { recursive: true });
    await writeFile(join(reviewDir, "SKILL.md"), "# Review\n", "utf8");
    const events: string[] = [];

    const extension = context({
        events,
        instanceObserve: {
            async list() {
                return [
                    {
                        enabled: true,
                        mcpEnabled: true,
                        name: "prod-a",
                        provider: "ssh",
                        tags: ["prod", "web"],
                    },
                    {
                        enabled: true,
                        mcpEnabled: true,
                        name: "prod-down",
                        provider: "ssh",
                        tags: ["prod", "db"],
                    },
                    {
                        enabled: false,
                        mcpEnabled: true,
                        name: "prod-disabled",
                        provider: "ssh",
                        tags: ["prod"],
                    },
                    {
                        enabled: true,
                        mcpEnabled: true,
                        name: "dev-box",
                        provider: "local",
                        tags: ["dev"],
                    },
                ];
            },
            async readLogs() {
                return [];
            },
            async refresh() {
                throw new Error("unused");
            },
            async snapshot() {
                throw new Error("unused");
            },
            async watchEvents() {},
        },
        projectionFailureForInstance(instance) {
            return instance === "prod-down"
                ? new Error("remote offline")
                : undefined;
        },
    });

    const tagged = await executeSkillCommand(
        extension,
        ["push", "review", "--tag", "prod"],
        invocation(root),
    );
    assert.equal(tagged.kind, "json");
    assert.deepEqual(
        events.filter((entry) => entry.startsWith("asset.install:")),
        [`asset.install:${reviewDir}`],
    );
    const taggedValue = tagged.value as Record<string, unknown>;
    assert.equal(taggedValue.tag, "prod");
    assert.equal(taggedValue.count, 1);
    assert.equal(taggedValue.failedCount, 1);
    assert.deepEqual(taggedValue.instances, ["prod-a", "prod-down"]);

    events.length = 0;
    const multi = await executeSkillCommand(
        extension,
        ["push", "review", "prod-a", "dev-box"],
        invocation(root),
    );
    assert.equal(multi.kind, "json");
    assert.equal((multi.value as Record<string, unknown>).count, 2);
    assert.equal((multi.value as Record<string, unknown>).failedCount, 0);
    assert.deepEqual(
        events.filter((entry) => entry.startsWith("asset.install:")),
        [`asset.install:${reviewDir}`],
    );
});
