import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
    createRemoteError,
    runtimeErrorCodes,
    type ToolCallRegistration,
} from "@portable-devshell/shared";

import type { PrepareLocalOptions } from "../../src/context/Api.js";
import { installContextTools } from "../../src/context/tool/Runtime.js";
import { WorkspaceEnvStore } from "../../src/instance/env/Store.js";
import { ObjectRegistry } from "../../src/object/Public.js";

test("environ_info auto-loads workspace env peers, respects ACL/mask, and reports available/unavailable peers in comment", async () => {
    const home = await mkdtemp(join(tmpdir(), "devshell-ctx-env-"));
    const objectRegistry = new ObjectRegistry(join(home, "control.sqlite3"));
    try {
        const store = new WorkspaceEnvStore(() => false, objectRegistry);
        await store.set({
            description: "Linux dev host",
            environments: [
                {
                    description: "macOS verification host",
                    instance: "reverse-mac",
                    workspace: "/Users/yiming/workspace/repo",
                },
                {
                    description: "Windows offline build host",
                    instance: "reverse-win",
                    workspace: "C:\\workspace\\repo",
                },
                {
                    description: "ACL blocked host",
                    instance: "blocked-host",
                    workspace: "/srv/blocked",
                },
                {
                    description: "Masked host",
                    instance: "masked-host",
                    workspace: "/srv/masked",
                },
            ],
            instance: "demo-local",
            workspace: "/home/user/repo",
        });

        const attached: Array<{ handle: string; workspace?: string }> = [];
        let executeEnvironInfo:
            | ((
                  callId: string,
                  input: unknown,
                  context: unknown,
              ) => Promise<unknown>)
            | undefined;

        const hooks: ToolCallRegistration = {
            registerToolName: () => () => undefined,
            registerExecute: (name: string, handler: unknown) => {
                if (name === "environ_info") {
                    executeEnvironInfo = handler as typeof executeEnvironInfo;
                }
                return () => undefined;
            },
        } as unknown as ToolCallRegistration;

        const contexts = {
            cleanup: { reconcile: async () => undefined },
            environment: {
                prepareLocal: async (
                    _ctxId: string,
                    _instance: string,
                    workspace: string,
                    options: PrepareLocalOptions,
                ) => {
                    const prepared = {
                        projectMemoryAgentFile: `${workspace}/AGENTS.md`,
                        projectMemoryDirectory: `${workspace}/.agent`,
                        temporaryDirectory: "/tmp/devshell-ctx",
                        workspace,
                    };
                    await options.loadWorkspaceEnv?.(prepared, async (handle, workspace) => {
                        attached.push({ handle, workspace });
                        if (handle === "ih-win") {
                            throw createRemoteError({
                                code: runtimeErrorCodes.reverseSelfManagedOffline,
                                message: "Reverse instance is offline.",
                                retryable: true,
                            });
                        }
                        return true;
                    });
                    return prepared;
                },
                rollbackUndisclosed: async () => undefined,
            },
            registry: {
                create: async () => ({
                    ctxId: "ctx-1",
                    environments: [{ instance: "demo-local" }],
                    expiresAt: new Date(Date.now() + 60_000).toISOString(),
                    principal: "local",
                    status: "active",
                }),
                referenceInstance: async (_ctxId: string, instance: string) => {
                    if (instance === "masked-host") return undefined;
                    if (instance === "reverse-mac") {
                        return { handle: "ih-mac", instance };
                    }
                    if (instance === "reverse-win") {
                        return { handle: "ih-win", instance };
                    }
                    return { handle: `ih-${instance}`, instance };
                },
            },
            resolve: async () => ({
                ctxId: "ctx-1",
                environments: [{ instance: "demo-local" }],
                expiresAt: new Date(Date.now() + 60_000).toISOString(),
                principal: "local",
                status: "active",
            }),
        } as never;

        installContextTools(contexts, hooks, {
            environment: () =>
                ({
                    readAlerts: async () => ({ advice: [] }),
                }) as never,
            leaseInstance: () => ({ release: () => undefined }),
            process: () =>
                ({
                    snapshot: async () => ({
                        snapshot: { ready: true },
                        worker: { homeDirectory: "/home/user" },
                    }),
                }) as never,
            workspaceEnv: {
                isRemoteAllowed: (_entry, target) => target !== "blocked-host",
                resolve: async (instance, workspace) =>
                    await store.resolve(instance, workspace),
            },
        });

        assert.ok(executeEnvironInfo !== undefined);
        const result = (await executeEnvironInfo(
            "call-1",
            { workspace: "/home/user/repo" },
            {
                context: {
                    contextMode: "explicit",
                    instance: "demo-local",
                    principal: "local",
                },
            },
        )) as { comment: string[]; ctxId: string };

        assert.equal(result.ctxId, "ctx-1");
        assert.deepEqual(attached, [
            { handle: "ih-mac", workspace: "/Users/yiming/workspace/repo" },
            { handle: "ih-win", workspace: "C:\\workspace\\repo" },
        ]);
        assert.ok(
            result.comment.some((line) =>
                line.includes(
                    "Workspace env available: reverse-mac (/Users/yiming/workspace/repo - macOS verification host, handle=ih-mac)",
                ),
            ),
            `Expected reverse-mac available comment, got: ${JSON.stringify(result.comment)}`,
        );
        assert.ok(
            result.comment.some((line) =>
                line.includes(
                    "Workspace env unavailable: reverse-win (C:\\workspace\\repo - Windows offline build host; offline)",
                ),
            ),
            `Expected reverse-win offline comment, got: ${JSON.stringify(result.comment)}`,
        );
        assert.equal(
            result.comment.some(
                (line) => line.includes("blocked-host") || line.includes("masked-host"),
            ),
            false,
            "ACL-blocked and masked hosts must never leak into environ_info comments",
        );
    } finally {
        objectRegistry.dispose();
        await rm(home, { force: true, recursive: true });
    }
});
