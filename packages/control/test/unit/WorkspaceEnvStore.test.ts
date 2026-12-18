import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { hashWorkspaceEnvKey, resolveWorkspaceEnvPeers } from "@portable-devshell/shared";

import { ObjectRegistry } from "../../src/object/Public.js";
import { WorkspaceEnvStore } from "../../src/instance/env/Store.js";
import { createTestObjectRegistry } from "../support/ObjectRegistry.ts";

test("WorkspaceEnvStore persists mappings in SQLite and resolves bidirectionally", async () => {
    const home = await mkdtemp(join(tmpdir(), "devshell-env-store-"));
    const database = join(home, "control.sqlite3");
    let registry = new ObjectRegistry(database);
    try {
        let store = new WorkspaceEnvStore(() => false, registry);
        const created = await store.set({
            description: "Linux primary dev workstation",
            environments: [
                {
                    description: "macOS verification host",
                    instance: "reverse-mac",
                    workspace: "/Users/yiming/workspace/portable-devshell/",
                },
            ],
            instance: "demo-local",
            workspace: "/home/aromatic/Applications/OwnProject/portable-devshell/",
        });

        const expectedKey = hashWorkspaceEnvKey(
            "demo-local",
            "/home/aromatic/Applications/OwnProject/portable-devshell",
        );
        assert.equal(created.key, expectedKey);
        assert.equal(created.filePath, `/instances/workspace-envs/${expectedKey}`);
        assert.equal(created.workspace, "/home/aromatic/Applications/OwnProject/portable-devshell");
        assert.equal(created.description, "Linux primary dev workstation");
        assert.deepEqual(created.environments, [
            {
                description: "macOS verification host",
                instance: "reverse-mac",
                workspace: "/Users/yiming/workspace/portable-devshell",
            },
        ]);

        registry.dispose();
        registry = new ObjectRegistry(database);
        store = new WorkspaceEnvStore(() => false, registry);
        assert.deepEqual(await store.list(), [created]);

        // Direct hash lookup from anchor
        const direct = await store.resolve(
            "demo-local",
            "/home/aromatic/Applications/OwnProject/portable-devshell",
        );
        assert.ok(direct !== undefined);
        assert.deepEqual(
            resolveWorkspaceEnvPeers(
                direct,
                "demo-local",
                "/home/aromatic/Applications/OwnProject/portable-devshell",
            ),
            [
                {
                    description: "macOS verification host",
                    instance: "reverse-mac",
                    workspace: "/Users/yiming/workspace/portable-devshell",
                },
            ],
        );

        // Reverse lookup from peer machine
        const reversed = await store.resolve(
            "reverse-mac",
            "/Users/yiming/workspace/portable-devshell",
        );
        assert.ok(reversed !== undefined);
        assert.deepEqual(
            resolveWorkspaceEnvPeers(
                reversed,
                "reverse-mac",
                "/Users/yiming/workspace/portable-devshell",
            ),
            [
                {
                    description: "Linux primary dev workstation",
                    instance: "demo-local",
                    workspace: "/home/aromatic/Applications/OwnProject/portable-devshell",
                },
            ],
        );

        // Validate against known instances
        const okValidation = await store.validate(
            {
                instance: "demo-local",
                workspace: "/home/aromatic/Applications/OwnProject/portable-devshell",
            },
            new Set(["demo-local", "reverse-mac"]),
        );
        assert.equal(okValidation.ok, true);
        assert.deepEqual(okValidation.issues, []);

        const missingValidation = await store.validate(
            {
                instance: "demo-local",
                workspace: "/home/aromatic/Applications/OwnProject/portable-devshell",
            },
            new Set(["demo-local"]),
        );
        assert.equal(missingValidation.ok, false);
        assert.equal(missingValidation.issues[0]?.code, "env.unknownInstance");
        assert.equal(missingValidation.issues[0]?.instance, "reverse-mac");

        // Unset last target removes file
        const unsetResult = await store.unset({
            instance: "demo-local",
            targetInstance: "reverse-mac",
            workspace: "/home/aromatic/Applications/OwnProject/portable-devshell",
        });
        assert.equal(unsetResult.deleted, true);
        assert.equal(unsetResult.record, null);
        assert.deepEqual(await store.list(), []);
    } finally {
        registry.dispose();
        await rm(home, { force: true, recursive: true });
    }
});

test("WorkspaceEnvStore rejects relative workspace paths and self-targeting", async (t) => {
    const home = await mkdtemp(join(tmpdir(), "devshell-env-validate-"));
    try {
        const store = new WorkspaceEnvStore(() => false, createTestObjectRegistry(t));
        await assert.rejects(
            store.set({
                environments: [{ instance: "reverse-mac", workspace: "./relative/path" }],
                instance: "demo-local",
                workspace: "/repo",
            }),
            /absolute path/u,
        );
        await assert.rejects(
            store.set({
                environments: [{ instance: "demo-local", workspace: "/other" }],
                instance: "demo-local",
                workspace: "/repo",
            }),
            /cannot be the same as entry instance/u,
        );
    } finally {
        await rm(home, { force: true, recursive: true });
    }
});

test("workspace env operations share the Worker canonical key for a local symlink but not remote paths", async (t) => {
    const home = await mkdtemp(join(tmpdir(), "devshell-env-symlink-"));
    t.after(() => rm(home, { force: true, recursive: true }));
    const directory = join(home, "repo");
    const alias = join(home, "link");
    await mkdir(directory);
    await symlink(directory, alias, "junction");
    const canonical = await realpath(directory);
    const store = new WorkspaceEnvStore(
        (instance) => instance === "local",
        createTestObjectRegistry(t),
    );
    const input = { instance: "local", workspace: alias };
    const remote = { instance: "remote", workspace: alias };

    const created = await store.set({ ...input, environments: [remote] });
    assert.equal(created.key, hashWorkspaceEnvKey("local", canonical));
    assert.equal(created.workspace, canonical);
    assert.deepEqual(created.environments, [remote]);
    assert.deepEqual(await store.resolve("local", canonical), created);
    assert.deepEqual(await store.resolve("local", alias), created);
    assert.deepEqual(await store.validate(input, new Set(["local", "remote"])), {
        ok: true,
        issues: [],
        record: created,
    });

    const remoteRecord = await store.set({
        ...remote,
        environments: [{ instance: "windows", workspace: "C:\\repo" }],
    });
    assert.equal(remoteRecord.workspace, alias);
    assert.equal(remoteRecord.key, hashWorkspaceEnvKey("remote", alias));
    assert.equal(await store.resolve("remote", canonical), undefined);

    assert.deepEqual(await store.delete(input), { deleted: true, key: created.key });
    assert.equal(await store.resolve("local", canonical), undefined);
    await store.set({ instance: "local", workspace: canonical, environments: [remote] });
    assert.deepEqual(await store.unset({ ...input, targetInstance: "remote" }), {
        deleted: true,
        record: null,
    });
    assert.deepEqual(await store.list(), [remoteRecord]);
});

test("a local peer declared through a symlink resolves from the Worker canonical path", async (t) => {
    const home = await mkdtemp(join(tmpdir(), "devshell-env-local-peer-"));
    t.after(() => rm(home, { force: true, recursive: true }));
    const directory = join(home, "repo");
    const alias = join(home, "link");
    await mkdir(directory);
    await symlink(directory, alias, "junction");
    const canonical = await realpath(directory);
    const store = new WorkspaceEnvStore(
        (instance) => instance === "local",
        createTestObjectRegistry(t),
    );
    const remote = { instance: "remote", workspace: "/remote/project" };
    const record = await store.set({
        ...remote,
        environments: [{ instance: "local", workspace: alias }],
    });

    assert.deepEqual(await store.resolve("local", canonical), record);
    assert.deepEqual(await store.resolve("local", alias), record);
    assert.deepEqual(resolveWorkspaceEnvPeers(record, "local", canonical), [remote]);
    assert.deepEqual(
        await store.validate({ instance: "local", workspace: alias }, new Set(["local", "remote"])),
        {
            ok: true,
            issues: [],
            record,
        },
    );
});

test("delete can remove a listed declaration after its local workspace disappears", async (t) => {
    const home = await mkdtemp(join(tmpdir(), "devshell-env-stale-workspace-"));
    t.after(() => rm(home, { force: true, recursive: true }));
    const directory = join(home, "repo");
    await mkdir(directory);
    const store = new WorkspaceEnvStore(
        (instance) => instance === "local",
        createTestObjectRegistry(t),
    );
    const input = {
        instance: "local",
        workspace: directory,
        environments: [{ instance: "remote", workspace: "/repo" }],
    };
    const record = await store.set(input);

    await rm(directory, { recursive: true });
    const [listed] = await store.list();
    assert.ok(listed);
    assert.deepEqual(listed, record);
    assert.deepEqual(
        await store.delete({ instance: listed.instance, workspace: listed.workspace }),
        {
            deleted: true,
            key: record.key,
        },
    );
    assert.deepEqual(await store.list(), []);
    await assert.rejects(store.set(input), { code: "ENOENT" });
});
