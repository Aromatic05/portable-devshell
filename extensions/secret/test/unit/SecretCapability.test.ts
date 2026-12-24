import { projectCapabilityObjectToCli } from "@portable-devshell/extension/capability";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { ExtensionJsonValue } from "@portable-devshell/extension";
import type {
    CliModelCommandInvocationContext,
    CliNativeCommandInvocationContext,
} from "@portable-devshell/extension/cli";
import type { CodeObjectInvocationContext } from "@portable-devshell/extension/code";
import type {
    ExtensionWorkerExecuteCapability,
    ExtensionWorkerSession,
} from "@portable-devshell/extension/worker";

import {
    createSecretCapabilityBinding,
    secretCapability,
    secretCapabilityDescriptor,
} from "../../src/builtin/SecretCapability.ts";

const signal = new AbortController().signal;

const nativeCtx = (
    overrides: Partial<CliNativeCommandInvocationContext> = {},
): CliNativeCommandInvocationContext => ({
    localOwner: true,
    requestId: "req-native",
    signal,
    ...overrides,
});

const modelCtx = (
    overrides: Partial<CliModelCommandInvocationContext> = {},
): CliModelCommandInvocationContext => ({
    context: {
        async instanceReference() {
            return { current: true };
        },
    },
    ctxId: "ctx-model",
    entryInstance: "inst-a",
    instance: "inst-a",
    requestId: "req-model",
    signal,
    workspace: "/ws",
    ...overrides,
});

const fakeWorker = (events: string[]): ExtensionWorkerExecuteCapability => ({
    async openSession(input): Promise<ExtensionWorkerSession> {
        events.push(`open:${input.instance}:${input.workspace}`);
        return {
            closed: Promise.resolve(),
            environment: { homeDirectory: "/remote", platform: { arch: "x64", os: "linux" } },
            instance: input.instance ?? "",
            workspace: input.workspace,
            async callTool(name, args): Promise<ExtensionJsonValue> {
                events.push(`${name}:${JSON.stringify(args)}`);
                if (name === "file_glob")
                    return { entries: [{ path: "./src/config.ts", type: "file" }] };
                if (name === "file_read")
                    return {
                        files: [
                            {
                                content:
                                    '1| const token = "ghp_123456789012345678901234567890123456";',
                                path: "./src/config.ts",
                            },
                        ],
                    };
                throw new Error(`unexpected tool ${name}`);
            },
            async close() {
                events.push("close");
            },
            listTools: () => [],
        };
    },
});

test("SecretCapability descriptor declares instance scope, no workspace requirement, and owner-only slots", () => {
    assert.equal(secretCapabilityDescriptor.id, "secret");
    assert.equal(secretCapabilityDescriptor.scopeLevel, "instance");
    assert.equal(secretCapabilityDescriptor.requiresWorkspace, false);
    const slots = secretCapabilityDescriptor.methods.find((m) => m.name === "slots");
    assert.equal(slots?.visibility, "owner");
    assert.deepEqual(slots?.audiences, ["native"]);
    assert.equal(
        secretCapabilityDescriptor.methods.find((m) => m.name === "delete")
            ?.maintenanceWhenDisabled,
        true,
    );
    for (const name of ["set", "setFromFile", "put", "putToFile", "list", "delete"]) {
        assert.equal(
            secretCapabilityDescriptor.methods.find((m) => m.name === name)?.visibility,
            "context",
            `expected ${name} to require stateful context visibility`,
        );
    }
    assert.equal(
        secretCapabilityDescriptor.methods.find((m) => m.name === "scan")?.visibility,
        "caller",
    );
});

test("Native CLI scan resolves relative cwd, honors cancellation, and rejects non-owner or missing cwd", async () => {
    const root = await mkdtemp(join(tmpdir(), "devshell-secret-cap-"));
    const cli = projectCapabilityObjectToCli(
        secretCapability.descriptor,
        createSecretCapabilityBinding(),
        "native",
    );
    try {
        await writeFile(join(root, "secret.env"), "PASSWORD = 'real-secret-value-123'\n", "utf8");
        const res = await cli(["scan", "."], nativeCtx({ workingDirectory: root }));
        assert.equal(res.kind, "json");
        assert.deepEqual((res.value as { findings: unknown[] }).findings, [
            { line: 1, path: "secret.env", type: "generic_assignment" },
        ]);
        await assert.rejects(
            async () => await cli(["scan", root], nativeCtx({ localOwner: false })),
            /local owner/u,
        );
        await assert.rejects(
            async () => await cli(["scan", "."], nativeCtx()),
            /working directory/u,
        );
        const abort = new AbortController();
        abort.abort(new Error("cancel scan"));
        await assert.rejects(
            async () => await cli(["scan", root], nativeCtx({ signal: abort.signal })),
            /cancel scan/u,
        );
    } finally {
        await rm(root, { force: true, recursive: true });
    }
});

test("Native CLI dispatches context stdin/ssh/list/delete, persistent vault ops, slots, and rejects --value", async () => {
    const root = await mkdtemp(join(tmpdir(), "devshell-secret-vault-"));
    const calls: ExtensionJsonValue[] = [];
    const secretStore = async (req: ExtensionJsonValue): Promise<ExtensionJsonValue> => {
        calls.push(req);
        return { ok: true };
    };
    let reads = 0;
    const io = {
        readInput: async () =>
            ++reads === 1 ? new Uint8Array(Buffer.from("my-token")) : undefined,
        requestInput: async () => {},
        writeStderr: async () => {},
        writeStdout: async () => {},
    };
    const cli = projectCapabilityObjectToCli(
        secretCapability.descriptor,
        createSecretCapabilityBinding(),
        "native",
    );
    try {
        await writeFile(join(root, "key.txt"), "brave-api-key-val", "utf8");
        await cli(
            ["set", "API_KEY", "--ctx", "ctx-1", "--once", "--ttl", "60"],
            nativeCtx({ io, secretStore }),
        );
        await cli(
            [
                "put",
                "API_KEY",
                "--ssh",
                "prod-jump:/dev/shm/key",
                "--ctx",
                "ctx-1",
                "--instance",
                "local-a",
                "--overwrite",
                "--mode",
                "0600",
            ],
            nativeCtx({ secretStore }),
        );
        await cli(["list", "--ctx", "ctx-1"], nativeCtx({ secretStore }));
        await cli(["delete", "API_KEY", "--ctx", "ctx-1"], nativeCtx({ secretStore }));
        await cli(
            [
                "set",
                "BRAVE_API_KEY",
                "--scope",
                "extension:web",
                "--visibility",
                "model-hidden",
                "--file",
                "key.txt",
            ],
            nativeCtx({ secretStore, workingDirectory: root }),
        );
        await cli(["list", "--scope", "extension:web"], nativeCtx({ secretStore }));
        await cli(
            ["delete", "BRAVE_API_KEY", "--scope", "extension:web"],
            nativeCtx({ secretStore }),
        );
        await cli(["slots", "--extension", "web"], nativeCtx({ secretStore }));
        assert.deepEqual(calls, [
            {
                bytesBase64: Buffer.from("my-token").toString("base64"),
                ctxId: "ctx-1",
                key: "API_KEY",
                once: true,
                op: "set",
                source: "stdin",
                ttlSec: 60,
            },
            {
                ctxId: "ctx-1",
                instance: "local-a",
                key: "API_KEY",
                mode: 0o600,
                op: "putToFile",
                overwrite: true,
                ssh: { host: "prod-jump", remotePath: "/dev/shm/key" },
            },
            { ctxId: "ctx-1", op: "list" },
            { ctxId: "ctx-1", key: "API_KEY", op: "delete" },
            {
                bytesBase64: Buffer.from("brave-api-key-val").toString("base64"),
                key: "BRAVE_API_KEY",
                op: "persistentSet",
                scope: "extension:web",
                source: "cli",
                visibility: "model-hidden",
            },
            { op: "persistentList", scope: "extension:web" },
            { key: "BRAVE_API_KEY", op: "persistentDelete", scope: "extension:web" },
            { extensionId: "web", op: "slots" },
        ]);
        await assert.rejects(
            async () =>
                await cli(
                    ["set", "API_KEY", "--ctx", "ctx-1", "--value", "nope"],
                    nativeCtx({ secretStore }),
                ),
            /Invalid arguments/u,
        );
        await assert.rejects(
            async () =>
                await cli(["list", "--persistent"], nativeCtx({ localOwner: false, secretStore })),
            (err: unknown) =>
                err instanceof Error &&
                /local owner/u.test(err.message) &&
                (err as { code?: string }).code === "control.ownerAccessDenied",
        );
        await assert.rejects(
            async () => await cli(["slots"], nativeCtx({ localOwner: false, secretStore })),
            /Owner authority/u,
        );
    } finally {
        await rm(root, { force: true, recursive: true });
    }
});

test("Model CLI and Code Mode enforce ctxId, worker-only scan, owner vault gating, and setFromFile/putToFile", async () => {
    const events: string[] = [];
    const calls: ExtensionJsonValue[] = [];
    const secretStore = async (req: ExtensionJsonValue): Promise<ExtensionJsonValue> => {
        calls.push(req);
        return { ok: true };
    };
    const binding = createSecretCapabilityBinding(fakeWorker(events));
    const modelCli = projectCapabilityObjectToCli(secretCapability.descriptor, binding, "model");

    // 1. Model scan runs inside worker workspace and never returns raw token
    const scanRes = await modelCli(["scan"], modelCtx());
    assert.equal(scanRes.kind, "json");
    assert.deepEqual((scanRes.value as { findings: unknown[] }).findings, [
        { line: 1, path: "src/config.ts", type: "github_token" },
        { line: 1, path: "src/config.ts", type: "generic_assignment" },
    ]);
    assert.equal(JSON.stringify(scanRes).includes("ghp_"), false);
    assert.equal(events[0], "open:inst-a:/ws");
    assert.equal(events.at(-1), "close");
    await assert.rejects(
        async () => await modelCli(["scan", "/etc"], modelCtx()),
        /workspace-relative/u,
    );
    await assert.rejects(
        async () => await modelCli(["scan", "../outside"], modelCtx()),
        /inside the workspace/u,
    );

    // 2. Stateless model rejected; persistent vault & slots denied
    await assert.rejects(
        async () => await modelCli(["list"], modelCtx({ ctxId: undefined, secretStore })),
        /secret\.contextRequired/u,
    );
    await assert.rejects(
        async () => await modelCli(["list"], modelCtx({ ctxId: "stateless-abc", secretStore })),
        /secret\.contextRequired/u,
    );
    await assert.rejects(
        async () => await modelCli(["list"], modelCtx({ ctxId: "stateless", secretStore })),
        /secret\.contextRequired/u,
    );
    await assert.rejects(
        async () => await modelCli(["list", "--persistent"], modelCtx({ secretStore })),
        /local owner/u,
    );
    await assert.rejects(
        async () => await modelCli(["slots"], modelCtx({ secretStore })),
        /Unknown secret subcommand/u,
    );

    // 3. Model CLI set (--ssh) & Code Mode setFromFile/putToFile/list/delete
    await modelCli(
        ["set", "DEPLOY_KEY", "--ssh", "prod-jump:/etc/app/deploy.key", "--transport", "sftp"],
        modelCtx({ secretStore }),
    );
    const codeCtx: CodeObjectInvocationContext = {
        audience: "model",
        ctxId: "ctx-code",
        entryInstance: "inst-a",
        instance: "inst-a",
        localOwner: false,
        parentCallId: "call-1",
        requestId: "c1",
        secretStore,
        signal,
        workspace: "/ws",
        resolveInstanceTarget: async (t) =>
            t === "inst-b" ? { instance: "inst-b", workspace: "/ws-b" } : undefined,
    };
    await binding.invoke(
        "setFromFile",
        { instance: "inst-b", key: "CERT", once: true, path: "./cert.pem" },
        codeCtx,
    );
    await binding.invoke(
        "putToFile",
        { key: "CERT", overwrite: true, path: "./cert.pem" },
        codeCtx,
    );
    await binding.invoke("list", {}, codeCtx);
    await binding.invoke("delete", { key: "CERT" }, codeCtx);
    assert.deepEqual(calls, [
        {
            ctxId: "ctx-model",
            entryInstance: "inst-a",
            instance: "inst-a",
            key: "DEPLOY_KEY",
            op: "setFromFile",
            ssh: { host: "prod-jump", remotePath: "/etc/app/deploy.key" },
            transport: "sftp",
            workspace: "/ws",
        },
        {
            ctxId: "ctx-code",
            entryInstance: "inst-a",
            instance: "inst-b",
            key: "CERT",
            once: true,
            op: "setFromFile",
            path: "./cert.pem",
            workspace: "/ws-b",
        },
        {
            ctxId: "ctx-code",
            entryInstance: "inst-a",
            instance: "inst-a",
            key: "CERT",
            op: "putToFile",
            overwrite: true,
            path: "./cert.pem",
            workspace: "/ws",
        },
        { ctxId: "ctx-code", op: "list" },
        { ctxId: "ctx-code", key: "CERT", op: "delete" },
    ]);
    await assert.rejects(
        async () =>
            await binding.invoke(
                "putToFile",
                { instance: "host", key: "CERT", path: "./x" },
                codeCtx,
            ),
        /Control "host"/u,
    );
    await assert.rejects(async () => await binding.invoke("slots", {}, codeCtx), /local owner/u);
});

test("SecretCapability rejects bytesBase64, preserves explicit --instance vs defaultInstance, prefers explicit --ctx, and zeroes stdin chunks on error/abort", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "devshell-secret-reg-"));
    t.after(async () => await rm(root, { force: true, recursive: true }));
    await writeFile(join(root, "local.txt"), "owner-local-secret", "utf8");

    const calls: ExtensionJsonValue[] = [];
    const secretStore = async (req: ExtensionJsonValue): Promise<ExtensionJsonValue> => {
        calls.push(req);
        return { ok: true };
    };
    const binding = createSecretCapabilityBinding();
    const cli = projectCapabilityObjectToCli(secretCapability.descriptor, binding, "native");

    // 1. bytesBase64 rejected on CLI and Code Mode
    await assert.rejects(
        async () =>
            await cli(
                ["set", "K", "--ctx", "c1", "--bytes-base64", "YWJj"],
                nativeCtx({ secretStore }),
            ),
        /Invalid arguments/u,
    );
    await assert.rejects(
        async () =>
            await binding.invoke(
                "set",
                { bytesBase64: "YWJj", ctxId: "c1", key: "K" },
                {
                    audience: "native",
                    localOwner: true,
                    parentCallId: "p1",
                    requestId: "r1",
                    secretStore,
                    signal,
                },
            ),
        /Invalid arguments/u,
    );

    // 2. Native --file with defaultInstance (no --instance flag) reads Owner's local file, NOT setFromFile
    await cli(
        ["set", "LOCAL_KEY", "--ctx", "demo", "--file", "local.txt"],
        nativeCtx({
            defaultInstance: "dev",
            secretStore,
            workingDirectory: root,
        }),
    );
    // 3. Explicit --instance routes --file to setFromFile on that instance
    await cli(
        ["set", "REMOTE_KEY", "--ctx", "demo", "--file", "./remote.key", "--instance", "box-a"],
        nativeCtx({
            defaultInstance: "dev",
            secretStore,
            workingDirectory: root,
        }),
    );
    // 4. --scope + --instance rejected
    await assert.rejects(
        async () =>
            await cli(
                ["set", "K", "--scope", "ext:web", "--instance", "box-a"],
                nativeCtx({ secretStore }),
            ),
        /does not support --once, --ssh, or --instance/u,
    );

    // 5. Native explicit --ctx overrides ambient ctx.ctxId
    await binding.invoke(
        "list",
        { ctxId: "explicit-ctx" },
        {
            audience: "native",
            ctxId: "ambient-ctx",
            localOwner: true,
            parentCallId: "p2",
            requestId: "r2",
            secretStore,
            signal,
        },
    );

    assert.deepEqual(calls, [
        {
            bytesBase64: Buffer.from("owner-local-secret").toString("base64"),
            ctxId: "demo",
            key: "LOCAL_KEY",
            op: "set",
            source: "cli",
        },
        {
            ctxId: "demo",
            instance: "box-a",
            key: "REMOTE_KEY",
            op: "setFromFile",
            path: "./remote.key",
        },
        { ctxId: "explicit-ctx", op: "list" },
    ]);

    // 6. Stdin stream error zeroes already-collected chunks
    const errChunk = new Uint8Array(Buffer.from("partial-secret-1"));
    let errReads = 0;
    await assert.rejects(
        async () =>
            await cli(
                ["set", "ERR_KEY", "--ctx", "demo"],
                nativeCtx({
                    io: {
                        readInput: async () =>
                            ++errReads === 1 ? errChunk : Promise.reject(new Error("stdin broken")),
                        requestInput: async () => {},
                        writeStderr: async () => {},
                        writeStdout: async () => {},
                    },
                    secretStore,
                }),
            ),
        /stdin broken/u,
    );
    assert.deepEqual(errChunk, new Uint8Array(errChunk.byteLength));

    // 7. Stdin abort mid-stream zeroes already-collected chunks
    const abortCtrl = new AbortController();
    const abortChunk = new Uint8Array(Buffer.from("partial-secret-2"));
    await assert.rejects(
        async () =>
            await cli(
                ["set", "ABT_KEY", "--ctx", "demo"],
                nativeCtx({
                    io: {
                        readInput: async () => {
                            abortCtrl.abort(new Error("stdin aborted"));
                            return abortChunk;
                        },
                        requestInput: async () => {},
                        writeStderr: async () => {},
                        writeStdout: async () => {},
                    },
                    secretStore,
                    signal: abortCtrl.signal,
                }),
            ),
        /stdin aborted/u,
    );
    assert.deepEqual(abortChunk, new Uint8Array(abortChunk.byteLength));

    // 8. Stdin abort during final EOF read zeroes prior chunks and never dispatches secret write
    const eofAbortCtrl = new AbortController();
    const eofChunk = new Uint8Array(Buffer.from("secret-before-eof"));
    let eofReads = 0;
    const callsBeforeEof = calls.length;
    await assert.rejects(
        async () =>
            await cli(
                ["set", "EOF_ABT_KEY", "--ctx", "demo"],
                nativeCtx({
                    io: {
                        readInput: async () => {
                            if (++eofReads === 1) return eofChunk;
                            eofAbortCtrl.abort(new Error("aborted at eof"));
                            return undefined;
                        },
                        requestInput: async () => {},
                        writeStderr: async () => {},
                        writeStdout: async () => {},
                    },
                    secretStore,
                    signal: eofAbortCtrl.signal,
                }),
            ),
        /aborted at eof/u,
    );
    assert.deepEqual(eofChunk, new Uint8Array(eofChunk.byteLength));
    assert.equal(calls.length, callsBeforeEof);
});

test("Model remote secret scan applies .gitignore and .secretignore filtering", async () => {
    const readPaths: string[] = [];
    const worker: ExtensionWorkerExecuteCapability = {
        async openSession(input): Promise<ExtensionWorkerSession> {
            return {
                closed: Promise.resolve(),
                environment: { homeDirectory: "/remote", platform: { arch: "x64", os: "linux" } },
                instance: input.instance ?? "",
                workspace: input.workspace,
                async callTool(name, args): Promise<ExtensionJsonValue> {
                    if (name === "file_glob") {
                        return {
                            entries: [
                                { path: "./.gitignore", type: "file" },
                                { path: "./.secretignore", type: "file" },
                                { path: "./ignored/leaked.ts", type: "file" },
                                { path: "./fixtures/dummy.env", type: "file" },
                                { path: "./node_modules/pkg/index.js", type: "file" },
                                { path: "./src/real.ts", type: "file" },
                            ],
                        };
                    }
                    if (name === "file_read") {
                        const files = (args as { files: Array<{ path: string }> }).files;
                        const results: Array<{ content: string; path: string }> = [];
                        for (const { path } of files) {
                            readPaths.push(path);
                            if (path === "./.gitignore") {
                                results.push({ content: "1| ignored/\n", path });
                            } else if (path === "./.secretignore") {
                                results.push({ content: "1| fixtures/*.env\n", path });
                            } else if (path === "./src/real.ts") {
                                results.push({
                                    content: '1| const key = "AKIAIOSFODNN7EXAMPLE";',
                                    path,
                                });
                            }
                        }
                        return { files: results };
                    }
                    throw new Error(`unexpected tool ${name}`);
                },
                async close() {},
                listTools: () => [],
            };
        },
    };
    const modelCli = projectCapabilityObjectToCli(
        secretCapability.descriptor,
        createSecretCapabilityBinding(worker),
        "model",
    );
    const res = await modelCli(["scan"], modelCtx());
    assert.equal(res.kind, "json");
    assert.deepEqual((res.value as { findings: unknown[] }).findings, [
        { line: 1, path: "src/real.ts", type: "aws_access_key" },
    ]);
    assert.equal(readPaths.includes("./ignored/leaked.ts"), false);
    assert.equal(readPaths.includes("./fixtures/dummy.env"), false);
    assert.equal(readPaths.includes("./node_modules/pkg/index.js"), false);
});
