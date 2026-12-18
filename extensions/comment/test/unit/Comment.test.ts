import assert from "node:assert/strict";
import { databaseConnection, databaseCapability } from "../helpers/Database.ts";
import { join } from "node:path";
import test from "node:test";

import {
    controlErrorCodes,
    type JsonValue,
} from "@portable-devshell/shared";

import {
    CommentExtension,
    type CommentExtensionInstance,
    type CommentInstanceSource,
} from "../../src/index.ts";
import { MessageStore } from "../../src/message/store/MessageStore.ts";
import { createTestTempDirectory } from "../../../../test/TestTempDirectory.ts";

class TestCommentInstances implements CommentInstanceSource {
    readonly #listeners = new Set<() => void>();
    #instances: readonly CommentExtensionInstance[];

    constructor(instances: readonly CommentExtensionInstance[]) {
        this.#instances = instances;
    }

    list(): readonly CommentExtensionInstance[] {
        return this.#instances;
    }

    onChange(listener: () => void): () => void {
        this.#listeners.add(listener);
        return () => this.#listeners.delete(listener);
    }

    replace(instances: readonly CommentExtensionInstance[]): void {
        this.#instances = instances;
        for (const listener of this.#listeners) listener();
    }
}

test("CommentExtension owns instance state, object methods, preferences, and replacement persistence", async () => {
    const root = await createTestTempDirectory("comment-extension-owner");
    const preferencesFile = join(root, "message-preferences.json");
    const messageDatabaseFile = join(root, "message.sqlite3");
    const events: Array<{ data: JsonValue; type: string }> = [];
    const firstKey = {};
    const instances = new TestCommentInstances([
        {
            appendEvent: async (type, data) => {
                events.push({ data, type });
            },
            messageDatabaseFile,
            enabled: true,
            key: firstKey,
            name: "alpha",
        },
    ]);
    const extension = new CommentExtension({
        instances,
        preferencesFile,
        database: databaseCapability((name) =>
            name === "message-preferences"
                ? join(root, "message-preferences.sqlite3")
                : messageDatabaseFile,
        ),
    });

    await extension.queueContextMessage("alpha", {
        ctxId: "ctx-alpha",
        text: "Persist this Comment",
    });

    instances.replace([
        {
            appendEvent: async (type, data) => {
                events.push({ data, type });
            },
            messageDatabaseFile,
            enabled: true,
            key: {},
            name: "alpha",
        },
    ]);

    const history = await extension.listMessageEntries("alpha", {
        ctxId: "ctx-alpha",
    });

    assert.deepEqual(
        history.map(({ kind, text }) => ({ kind, text })),
        [{ kind: "comment", text: "Persist this Comment" }],
    );

    await extension.updateMessagePreferences({
        titles: { "alpha\\u0000ctx-alpha": "Alpha" },
    });
    assert.equal(
        (await extension.readMessagePreferences()).titles["alpha\\u0000ctx-alpha"],
        "Alpha",
    );


    instances.replace([]);
    await assert.rejects(
        extension.listContextMessages("alpha"),
        /not found or is disabled/u,
    );
    await extension.close();
    assert.equal(
        events.some((event) => event.type === "context.message.queued"),
        true,
    );
});

test("CommentExtension preserves state across a transient disable until committed retirement", async () => {
    const root = await createTestTempDirectory(
        "comment-extension-disable-rollback",
    );
    const key = {};
    const messageDatabaseFile = join(root, "message.sqlite3");
    const source = (enabled: boolean): CommentExtensionInstance => ({
        appendEvent: async () => undefined,
        messageDatabaseFile,
        enabled,
        key,
        name: "alpha",
    });
    const instances = new TestCommentInstances([source(true)]);
    const extension = new CommentExtension({
        instances,
        preferencesFile: join(root, "message-preferences.json"),
        database: databaseCapability((name) =>
            name === "message-preferences"
                ? join(root, "message-preferences.sqlite3")
                : messageDatabaseFile,
        ),
    });

    await extension.queueContextMessage("alpha", {
        ctxId: "ctx-alpha",
        text: "Keep this Comment",
    });


    instances.replace([source(false)]);
    await assert.rejects(
        extension.listMessageEntries("alpha", { ctxId: "ctx-alpha" }),
        /not found or is disabled/u,
    );

    instances.replace([source(true)]);
    const history = await extension.listMessageEntries("alpha", {
        ctxId: "ctx-alpha",
    });
    assert.deepEqual(
        history.map((entry) => ({ kind: entry.kind, text: entry.text })),
        [{ kind: "comment", text: "Keep this Comment" }],
    );
    await extension.close();
});

test("CommentExtension fences a captured route before committed retirement drains and closes state", async () => {
    const root = await createTestTempDirectory(
        "comment-extension-retire-fence",
    );
    const messageDatabaseFile = join(root, "message.sqlite3");
    let releaseQueued!: () => void;
    const queuedGate = new Promise<void>((resolve) => {
        releaseQueued = resolve;
    });
    let markQueuedStarted!: () => void;
    const queuedStarted = new Promise<void>((resolve) => {
        markQueuedStarted = resolve;
    });
    let holdQueuedEvent = true;
    const instances = new TestCommentInstances([
        {
            appendEvent: async (type) => {
                if (type !== "context.message.queued" || !holdQueuedEvent)
                    return;
                holdQueuedEvent = false;
                markQueuedStarted();
                await queuedGate;
            },
            messageDatabaseFile,
            enabled: true,
            key: {},
            name: "alpha",
        },
    ]);
    const extension = new CommentExtension({
        instances,
        preferencesFile: join(root, "message-preferences.json"),
        database: databaseCapability((name) =>
            name === "message-preferences"
                ? join(root, "message-preferences.sqlite3")
                : messageDatabaseFile,
        ),
    });
    const queue = (input: { ctxId: string; text: string }) =>
        extension.queueContextMessage("alpha", input);


    const admitted = queue({
        ctxId: "ctx-alpha",
        text: "Already admitted",
    });
    await queuedStarted;
    const retiring = extension.retireInstance(
        "alpha",
        "Instance alpha was disabled before Comment delivery.",
    );

    await assert.rejects(
        async () =>
            await queue({
                ctxId: "ctx-alpha",
                text: "Must never reopen",
            }),
        (error: unknown) => {
            assert.equal(
                (error as { code?: string }).code,
                controlErrorCodes.instanceNotFound,
            );
            return true;
        },
    );

    releaseQueued();
    await admitted;
    await retiring;
    await assert.rejects(queue({ ctxId: "ctx-alpha", text: "after retirement" }), /not found or is disabled/u);

    const store = new MessageStore({
        filePath: messageDatabaseFile,
        openDatabase: () => databaseConnection(messageDatabaseFile),
        instanceName: "alpha",
    });
    assert.deepEqual(
        (await store.listComments({ ctxId: "ctx-alpha" })).map((comment) => ({
            status: comment.status,
            text: comment.text,
        })),
        [{ status: "failed", text: "Already admitted" }],
    );
    await store.close();
    await extension.close();
});
