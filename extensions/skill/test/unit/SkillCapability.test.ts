import { projectCapabilityObjectToCli } from "@portable-devshell/extension/capability";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { ExtensionContext, ExtensionJsonValue } from "@portable-devshell/extension";
import type {
    CliModelCommandInvocationContext,
    CliNativeCommandInvocationContext,
} from "@portable-devshell/extension/cli";
import type { CodeObjectInvocationContext } from "@portable-devshell/extension/code";
import type { ExtensionWorkerSession } from "@portable-devshell/extension/worker";

import {
    createSkillCapabilityBinding,
    skillCapability,
    skillCapabilityDescriptor,
} from "../../src/builtin/SkillCapability.ts";

const GEN = `sha256-${"a".repeat(64)}`;

function makeExt(opts: {
    events: string[];
    failInstance?: (instance: string) => Error | undefined;
    tagged?: Array<{ enabled: boolean; name: string; tags: string[] }>;
    withWorker?: boolean;
}): ExtensionContext {
    return {
        capabilities: {
            assets: {
                async installBundle() {
                    throw new Error("unused");
                },
                async installDirectory(src) {
                    opts.events.push(`asset.install:${src}`);
                    return { directory: "/asset", generation: GEN };
                },
                async listBundles() {
                    return [];
                },
                async projectBundle(input) {
                    const fail = opts.failInstance?.(input.target.instance);
                    if (fail) throw fail;
                    opts.events.push(
                        `asset.project:${input.target.instance}:${input.target.collection}:${input.target.key}:${input.overwrite}`,
                    );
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
            ...(opts.tagged
                ? {
                      instanceObserve: {
                          async list() {
                              return opts.tagged!.map((i) => ({
                                  ...i,
                                  mcpEnabled: true,
                                  provider: "ssh" as const,
                              }));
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
                  }
                : {}),
            ...(opts.withWorker
                ? {
                      workerExecute: {
                          async openSession(input): Promise<ExtensionWorkerSession> {
                              opts.events.push(`open:${input.instance}:${input.workspace}`);
                              return fakeWorker(opts.events, input.instance ?? "", input.workspace);
                          },
                      },
                  }
                : {}),
        },
        generation: "g1",
        id: "skill",
        version: "0.1.0",
        logger: { debug() {}, error() {}, info() {}, warn() {} },
        paths: {
            codeDirectory: "/c",
            dataDirectory: "/d",
            runtimeDirectory: "/r",
            stateDirectory: "/s",
        },
        register() {},
    };
}

function fakeWorker(events: string[], instance: string, workspace: string): ExtensionWorkerSession {
    return {
        closed: Promise.resolve(),
        environment: { homeDirectory: "/remote", platform: { arch: "x64", os: "linux" } },
        instance,
        workspace,
        async callTool(name, input): Promise<ExtensionJsonValue> {
            events.push(`${name}:${JSON.stringify(input)}`);
            if (name === "file_glob") {
                const pat = ((input as { patterns?: string[] }).patterns ?? [])[0];
                return pat === "./.agents/skills/*/SKILL.md"
                    ? { entries: [{ path: "./.agents/skills/review/SKILL.md", type: "file" }] }
                    : {
                          entries: [
                              {
                                  path: "./.agents/skills/review/references/checklist.md",
                                  type: "file",
                              },
                          ],
                      };
            }
            if (name === "file_read") {
                const req =
                    ((input as { files?: Array<Record<string, unknown>> }).files ?? [])[0] ?? {};
                const path = String(req.path ?? "");
                if (path.endsWith("checklist.md")) {
                    return {
                        files: [
                            {
                                error: {
                                    code: "file.readFailed",
                                    details: { path },
                                    message: "permission denied",
                                    retryable: false,
                                },
                                path,
                            },
                        ],
                    };
                }
                if (req.selector === "5:raw")
                    return { files: [{ content: "Second page content.", path }] };
                return {
                    files: [
                        {
                            content: "---\ndescription: Review remote changes\n---\n# Review",
                            ...(req.selector === undefined ? { nextSelector: "5" } : {}),
                            path,
                        },
                    ],
                };
            }
            throw new Error(`unexpected tool ${name}`);
        },
        async close() {
            events.push("close");
        },
        listTools: () => [],
    };
}

const nativeCtx = (
    workingDirectory: string,
    localOwner = true,
): CliNativeCommandInvocationContext => ({
    localOwner,
    requestId: "req-n",
    signal: new AbortController().signal,
    workingDirectory,
});

const modelCtx = (): CliModelCommandInvocationContext => ({
    allowedExtensions: ["instance", "skill"],
    context: {
        async instanceReference() {
            return { current: true };
        },
    },
    instance: "remote-one",
    remoteAccess: true,
    requestId: "req-m",
    signal: new AbortController().signal,
    workspace: "/remote/workspace",
});

test("Skill manifest declares only capability.objects and skill.entries matching descriptor", async () => {
    const manifest = JSON.parse(
        await readFile(
            new URL("../../dist/builtin/devshell-extension.json", import.meta.url),
            "utf8",
        ),
    ) as {
        extensions: Record<string, unknown>;
    };
    assert.deepEqual(Object.keys(manifest.extensions).sort(), [
        "capability.objects",
        "skill.entries",
    ]);
    assert.deepEqual(manifest.extensions["capability.objects"], [skillCapabilityDescriptor]);
    assert.equal(skillCapabilityDescriptor.scopeLevel, "instance");
    assert.equal(skillCapabilityDescriptor.requiresWorkspace, true);
});

test("skill push passes every positional instance to the binding with a name or --all", async () => {
    const cli = projectCapabilityObjectToCli(
        skillCapabilityDescriptor,
        { invoke: (_, input) => input },
        "native",
    );
    const workspace = "/local/project";
    const instances = ["build-1", "build-2"];
    const targets = [...instances, "--workspace", workspace];
    assert.deepEqual(await cli(["push", "my-skill", ...targets], nativeCtx(workspace)), {
        kind: "json",
        value: { instances, name: "my-skill", workspace },
    });
    assert.deepEqual(await cli(["push", "--all", ...targets], nativeCtx(workspace)), {
        kind: "json",
        value: { all: true, instances, workspace },
    });
});

test("Native CLI projection handles list, search, load/inspect, read, push (--all/--instances/--tag), get, and owner gating", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "skill-cap-native-"));
    t.after(async () => await rm(root, { force: true, recursive: true }));
    const dir = join(root, ".agents", "skills", "review");
    await mkdir(join(dir, "references"), { recursive: true });
    await writeFile(
        join(dir, "SKILL.md"),
        "---\ndescription: Review changes\n---\n# Review\n",
        "utf8",
    );
    await writeFile(join(dir, "references", "checklist.md"), "check 1\n", "utf8");

    const events: string[] = [];
    const ext = makeExt({
        events,
        failInstance: (inst) => (inst === "prod-down" ? new Error("remote offline") : undefined),
        tagged: [
            { enabled: true, name: "prod-a", tags: ["prod"] },
            { enabled: true, name: "prod-down", tags: ["prod"] },
            { enabled: false, name: "prod-off", tags: ["prod"] },
        ],
    });
    const cli = projectCapabilityObjectToCli(
        skillCapability.descriptor,
        createSkillCapabilityBinding(ext),
        "native",
    );

    const listed = await cli(["list"], nativeCtx(root));
    assert.equal(listed.kind, "json");
    assert.deepEqual(
        (listed.value as { skills: Array<{ name: string }> }).skills.find(
            (s) => s.name === "review",
        ),
        {
            description: "Review changes",
            name: "review",
            source: "project",
        },
    );
    const searched = await cli(["search", "Review"], nativeCtx(root));
    assert.ok(
        (searched.kind === "json"
            ? (searched.value as { skills: Array<{ name: string }> }).skills
            : []
        ).some((s) => s.name === "review"),
    );
    const inspected = await cli(["inspect", "review"], nativeCtx(root));
    assert.equal(
        inspected.kind === "json" ? (inspected.value as { name: string }).name : undefined,
        "review",
    );
    const read = await cli(["read", "review", "references/checklist.md"], nativeCtx(root));
    assert.equal(
        read.kind === "json" ? (read.value as { content: string }).content : undefined,
        "check 1\n",
    );

    const got = await cli(["get", "review", "remote-one"], nativeCtx(root));
    assert.equal(got.kind, "json");
    assert.deepEqual(events, [
        `asset.install:${await realpath(dir)}`,
        "asset.project:remote-one:skills:review:true",
    ]);

    events.length = 0;
    const tagged = await cli(["push", "review", "--tag", "prod"], nativeCtx(root));
    const tv = (tagged.kind === "json" ? tagged.value : {}) as Record<string, unknown>;
    assert.equal(tv.tag, "prod");
    assert.equal(tv.count, 1);
    assert.equal(tv.failedCount, 1);
    assert.deepEqual(tv.instances, ["prod-a", "prod-down"]);

    events.length = 0;
    assert.equal((await cli(["push", "--all", "local"], nativeCtx(root))).kind, "json");
    assert.ok(events.includes("asset.project:local:skills:review:true"));

    const multi = await cli(
        ["push", "review", "--instances", "prod-a", "--instances", "dev-box"],
        nativeCtx(root),
    );
    assert.equal(multi.kind === "json" ? (multi.value as { count: number }).count : 0, 2);

    await assert.rejects(
        async () => await cli(["push", "review", "local"], nativeCtx(root, false)),
        /requires Owner authority/u,
    );
    await assert.rejects(
        async () => await cli(["get", "review", "local"], nativeCtx(root, false)),
        /requires Owner authority/u,
    );
    await assert.rejects(
        async () => await cli(["get", "review", "Bad_ID"], nativeCtx(root)),
        /instance name is invalid/u,
    );
});

test("Model CLI and Code Mode enforce Worker workspace isolation, pagination, error details, and owner gating", async () => {
    const events: string[] = [];
    const binding = createSkillCapabilityBinding(makeExt({ events, withWorker: true }));
    const modelCli = projectCapabilityObjectToCli(skillCapability.descriptor, binding, "model");

    const listed = await modelCli(["list"], modelCtx());
    assert.equal(listed.kind, "json");
    assert.deepEqual(
        (listed.value as { skills: Array<{ name: string }> }).skills.find(
            (s) => s.name === "review",
        ),
        {
            description: "Review remote changes",
            name: "review",
            source: "project",
        },
    );
    assert.equal(events[0], "open:remote-one:/remote/workspace");
    assert.equal(events.at(-1), "close");

    const loaded = await modelCli(["load", "review"], modelCtx());
    const lv = (loaded.kind === "json" ? loaded.value : {}) as Record<string, unknown>;
    assert.equal(lv.source, "project");
    assert.equal("sourcePath" in lv, false);
    assert.match(String(lv.content), /Second page content\./u);

    await assert.rejects(
        async () => await modelCli(["read", "review", "references/checklist.md"], modelCtx()),
        (err: unknown) =>
            (err as { code?: string }).code === "file.readFailed" &&
            (err as { retryable?: boolean }).retryable === false,
    );
    await assert.rejects(
        async () => await modelCli(["push", "review", "local"], modelCtx()),
        /Unknown skill subcommand/u,
    );

    const codeModelCtx: CodeObjectInvocationContext = {
        allowedExtensions: ["instance", "skill"],
        audience: "model",
        instance: "remote-one",
        localOwner: false,
        parentCallId: "c1",
        remoteAccess: true,
        requestId: "r1",
        signal: new AbortController().signal,
        workspace: "/remote/workspace",
    };
    await assert.rejects(
        async () => await binding.invoke("list", { workspace: "/etc" }, codeModelCtx),
        /does not accept a custom "workspace" argument/u,
    );
    await assert.rejects(
        async () =>
            await binding.invoke("push", { instance: "local", name: "review" }, codeModelCtx),
        /requires Owner authority/u,
    );
});

test("SkillCapability rejects conflicting --instance target selectors on push and non-owner native catalog ops", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "skill-cap-reg-"));
    t.after(async () => await rm(root, { force: true, recursive: true }));
    const dir = join(root, ".agents", "skills", "review");
    await mkdir(join(dir, "references"), { recursive: true });
    await writeFile(
        join(dir, "SKILL.md"),
        "---\ndescription: Review changes\n---\n# Review\n",
        "utf8",
    );
    await writeFile(join(dir, "references", "checklist.md"), "check 1\n", "utf8");

    const events: string[] = [];
    const ext = makeExt({ events, tagged: [{ enabled: true, name: "prod-a", tags: ["group"] }] });
    const binding = createSkillCapabilityBinding(ext);
    const cli = projectCapabilityObjectToCli(skillCapability.descriptor, binding, "native");

    // 1. Conflicting --instance target selectors on push
    await assert.rejects(
        cli(["push", "--all", "--name", "review"], nativeCtx(root)),
        /cannot combine "all" with a skill "name"/u,
    );
    await assert.rejects(
        async () =>
            await cli(
                ["push", "review", "--instance", "single", "--tag", "group"],
                nativeCtx(root),
            ),
        /cannot combine "tag" with explicit target instances/u,
    );
    await assert.rejects(
        async () =>
            await cli(
                ["push", "review", "--instance", "single", "--instances", "multi"],
                nativeCtx(root),
            ),
        /cannot combine "instance" with "instances"/u,
    );
    await assert.rejects(
        async () =>
            await cli(["push", "review", "positional", "--instance", "single"], nativeCtx(root)),
        /cannot combine "instance" with "instances"/u,
    );
    await assert.rejects(
        async () => await cli(["push", "review", "box-a", "--instance", "box-a"], nativeCtx(root)),
        /cannot combine "instance" with "instances"/u,
    );
    await assert.rejects(
        async () =>
            await cli(["push", "--all", "positional", "--instance", "single"], nativeCtx(root)),
        /cannot combine "instance" with "instances"/u,
    );
    await assert.rejects(
        async () => await cli(["push", "--all", "box-a", "--instance", "box-a"], nativeCtx(root)),
        /cannot combine "instance" with "instances"/u,
    );
    await assert.rejects(
        async () =>
            await cli(["push", "--all", "--tag", "group", "--instance", "box-a"], nativeCtx(root)),
        /cannot combine "tag" with explicit target instances/u,
    );
    events.length = 0;
    assert.equal(
        (await cli(["push", "--all", "--instance", "box-a"], nativeCtx(root))).kind,
        "json",
    );
    assert.ok(events.includes("asset.project:box-a:skills:review:true"));

    // 2. Non-owner native caller rejected on catalog operations (list/read) with structured ownerAccessDenied code
    const isOwnerDenied = (err: unknown): boolean =>
        err instanceof Error &&
        /requires Owner authority/u.test(err.message) &&
        (err as { code?: string }).code === "control.ownerAccessDenied";
    await assert.rejects(async () => await cli(["list"], nativeCtx(root, false)), isOwnerDenied);
    await assert.rejects(
        async () =>
            await cli(["read", "review", "references/checklist.md"], nativeCtx(root, false)),
        isOwnerDenied,
    );
    const nonOwnerCodeCtx: CodeObjectInvocationContext = {
        audience: "native",
        localOwner: false,
        parentCallId: "p1",
        requestId: "r1",
        signal: new AbortController().signal,
        workingDirectory: root,
    };
    await assert.rejects(
        async () => await binding.invoke("list", {}, nonOwnerCodeCtx),
        isOwnerDenied,
    );
    await assert.rejects(
        async () =>
            await binding.invoke(
                "read",
                { name: "review", path: "references/checklist.md" },
                nonOwnerCodeCtx,
            ),
        isOwnerDenied,
    );
});
