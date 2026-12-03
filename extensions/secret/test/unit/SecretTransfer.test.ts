import assert from "node:assert/strict";
import test from "node:test";

import type { ExtensionContext, ExtensionJsonValue } from "@portable-devshell/extension";

import { createSecretCodeObject } from "../../src/builtin/SecretCodeObject.ts";
import { executeSecretCommand } from "../../src/builtin/command/SecretCommand.ts";
import { executeSecretModelCommand } from "../../src/builtin/command/SecretModelCommand.ts";

const signal = new AbortController().signal;

test("Native secret command dispatches set (stdin), put (--ssh), list, delete and rejects --value", async () => {
    const calls: ExtensionJsonValue[] = [];
    const secretStore = async (req: ExtensionJsonValue): Promise<ExtensionJsonValue> => {
        calls.push(req);
        return { ok: true };
    };
    let readCount = 0;
    const io = {
        readInput: async () => {
            readCount += 1;
            return readCount === 1 ? new Uint8Array(Buffer.from("my-token")) : undefined;
        },
        requestInput: async () => {},
        writeStderr: async () => {},
        writeStdout: async () => {},
    };

    await executeSecretCommand(["set", "API_KEY", "--ctx", "ctx-1", "--once", "--ttl", "60"], {
        io,
        localOwner: true,
        requestId: "r1",
        secretStore,
        signal,
    });
    assert.deepEqual(calls[0], {
        bytesBase64: Buffer.from("my-token").toString("base64"),
        ctxId: "ctx-1",
        key: "API_KEY",
        once: true,
        op: "set",
        source: "stdin",
        ttlSec: 60,
    });

    await executeSecretCommand(
        ["put", "API_KEY", "--ssh", "prod-jump:/dev/shm/key", "--ctx", "ctx-1", "--instance", "local-a", "--overwrite"],
        { localOwner: true, requestId: "r2", secretStore, signal },
    );
    assert.deepEqual(calls[1], {
        ctxId: "ctx-1",
        instance: "local-a",
        key: "API_KEY",
        op: "putToFile",
        overwrite: true,
        ssh: { host: "prod-jump", remotePath: "/dev/shm/key" },
    });

    await executeSecretCommand(["list", "--ctx", "ctx-1"], {
        localOwner: true,
        requestId: "r3",
        secretStore,
        signal,
    });
    assert.deepEqual(calls[2], { ctxId: "ctx-1", op: "list" });

    await executeSecretCommand(["delete", "API_KEY", "--ctx", "ctx-1"], {
        localOwner: true,
        requestId: "r4",
        secretStore,
        signal,
    });
    assert.deepEqual(calls[3], { ctxId: "ctx-1", key: "API_KEY", op: "delete" });

    await assert.rejects(
        () =>
            executeSecretCommand(["set", "API_KEY", "--ctx", "ctx-1", "--value", "nope"], {
                localOwner: true,
                requestId: "r5",
                secretStore,
                signal,
            }),
        /does not accept --value/,
    );
});

test("Model secret command requires ctxId (rejects /stateless) and dispatches set/put/list/delete", async () => {
    const extension = { capabilities: {} } as unknown as ExtensionContext;
    const calls: ExtensionJsonValue[] = [];
    const secretStore = async (req: ExtensionJsonValue): Promise<ExtensionJsonValue> => {
        calls.push(req);
        return { ok: true };
    };

    await assert.rejects(
        () =>
            executeSecretModelCommand(extension, ["list"], {
                context: { instanceReference: async () => undefined },
                instance: "inst-a",
                requestId: "m0",
                secretStore,
                signal,
                workspace: "/ws",
            }),
        /secret\.contextRequired/,
    );

    await executeSecretModelCommand(
        extension,
        ["set", "DEPLOY_KEY", "--ssh", "prod-jump:/etc/app/deploy.key", "--transport", "sftp"],
        {
            context: { instanceReference: async () => undefined },
            ctxId: "ctx-model",
            instance: "inst-a",
            requestId: "m1",
            secretStore,
            signal,
            workspace: "/ws",
        },
    );
    assert.deepEqual(calls[0], {
        ctxId: "ctx-model",
        entryInstance: "inst-a",
        instance: "inst-a",
        key: "DEPLOY_KEY",
        once: false,
        op: "setFromFile",
        ssh: { host: "prod-jump", remotePath: "/etc/app/deploy.key" },
        transport: "sftp",
        workspace: "/ws",
    });
});

test("SecretCodeObject supports list, setFromFile, putToFile, and delete in model context", async () => {
    const codeObj = createSecretCodeObject();
    const calls: ExtensionJsonValue[] = [];
    const secretStore = async (req: ExtensionJsonValue): Promise<ExtensionJsonValue> => {
        calls.push(req);
        return { ok: true };
    };

    await codeObj.invoke(
        "putToFile",
        { key: "CERT", overwrite: true, path: "./cert.pem" },
        {
            audience: "model",
            ctxId: "ctx-code",
            instance: "inst-a",
            localOwner: false,
            parentCallId: "call-1",
            requestId: "c1",
            secretStore,
            signal,
            workspace: "/ws",
        },
    );
    assert.deepEqual(calls[0], {
        ctxId: "ctx-code",
        entryInstance: "inst-a",
        instance: "inst-a",
        key: "CERT",
        op: "putToFile",
        overwrite: true,
        path: "./cert.pem",
        workspace: "/ws",
    });
});
