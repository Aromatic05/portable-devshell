import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
    APPROVAL_PROFILE_RANK,
    WORKSPACE_SCOPE_RANK,
    attenuateApprovalProfile,
    attenuateCapabilityBoundary,
    attenuatePermissionPolicy,
    evaluatePermissionRules,
    extractCommandOrTargetText,
    matchesGlobPattern,
    suggestPermissionRule,
    type ApprovalProfile,
    type CapabilityBoundary,
    type EffectivePermissionPolicy,
    type PermissionRule,
} from "../src/index.js";

function makeRule(
    overrides: Partial<PermissionRule> & { id: string; toolName: string; action: "allow" | "deny" },
): PermissionRule {
    return {
        scope: "project",
        createdAt: "2026-01-01T00:00:00.000Z",
        ...overrides,
    };
}

describe("Permissions", () => {
    describe("ranks & attenuateApprovalProfile", () => {
        it("orders approval profiles and workspace scopes monotonically", () => {
            assert.equal(APPROVAL_PROFILE_RANK.plan, 0);
            assert.equal(APPROVAL_PROFILE_RANK.supervised, 1);
            assert.equal(APPROVAL_PROFILE_RANK["workspace-auto"], 2);
            assert.equal(APPROVAL_PROFILE_RANK["full-auto"], 3);

            assert.equal(WORKSPACE_SCOPE_RANK["worktree-only"], 0);
            assert.equal(WORKSPACE_SCOPE_RANK["project-root"], 1);
            assert.equal(WORKSPACE_SCOPE_RANK.unrestricted, 2);
        });

        it("always selects the stricter approval profile and never escalates", () => {
            const ordered: readonly ApprovalProfile[] = [
                "plan",
                "supervised",
                "workspace-auto",
                "full-auto",
            ];

            for (let i = 0; i < ordered.length; i += 1) {
                const parent = ordered[i];
                assert.equal(attenuateApprovalProfile(parent), parent);

                for (let j = 0; j < ordered.length; j += 1) {
                    const requested = ordered[j];
                    const expected = ordered[Math.min(i, j)];
                    assert.equal(attenuateApprovalProfile(parent, requested), expected);
                }
            }
        });
    });

    describe("attenuateCapabilityBoundary", () => {
        const permissiveParent: CapabilityBoundary = {
            executionMode: "local-hybrid",
            workspaceScope: "unrestricted",
            canSpawn: true,
            maxDepth: 3,
            maxAutoWakeups: 10,
        };

        it("locks devshell-strict permanently even when local-hybrid is requested", () => {
            const strictParent: CapabilityBoundary = {
                ...permissiveParent,
                executionMode: "devshell-strict",
            };

            const child = attenuateCapabilityBoundary(strictParent, {
                executionMode: "local-hybrid",
            });
            assert.equal(child.executionMode, "devshell-strict");

            const tightened = attenuateCapabilityBoundary(permissiveParent, {
                executionMode: "devshell-strict",
            });
            assert.equal(tightened.executionMode, "devshell-strict");
        });

        it("attenuates workspaceScope monotonically and never expands it", () => {
            const worktreeParent: CapabilityBoundary = {
                ...permissiveParent,
                workspaceScope: "worktree-only",
            };
            assert.equal(
                attenuateCapabilityBoundary(worktreeParent, { workspaceScope: "unrestricted" })
                    .workspaceScope,
                "worktree-only",
            );
            assert.equal(
                attenuateCapabilityBoundary(worktreeParent, { workspaceScope: "project-root" })
                    .workspaceScope,
                "worktree-only",
            );

            const projectParent: CapabilityBoundary = {
                ...permissiveParent,
                workspaceScope: "project-root",
            };
            assert.equal(
                attenuateCapabilityBoundary(projectParent, { workspaceScope: "unrestricted" })
                    .workspaceScope,
                "project-root",
            );
            assert.equal(
                attenuateCapabilityBoundary(projectParent, { workspaceScope: "worktree-only" })
                    .workspaceScope,
                "worktree-only",
            );
        });

        it("intersects allowedInstances when parent restricts them and adopts requested when parent is unrestricted", () => {
            const restrictedParent: CapabilityBoundary = {
                ...permissiveParent,
                allowedInstances: ["dev-a", "dev-b"],
            };

            const intersected = attenuateCapabilityBoundary(restrictedParent, {
                allowedInstances: ["dev-b", "dev-c", "dev-b"],
            });
            assert.deepEqual(intersected.allowedInstances, ["dev-b"]);

            const disjoint = attenuateCapabilityBoundary(restrictedParent, {
                allowedInstances: ["dev-c"],
            });
            assert.deepEqual(disjoint.allowedInstances, []);

            const inherited = attenuateCapabilityBoundary(restrictedParent);
            assert.deepEqual(inherited.allowedInstances, ["dev-a", "dev-b"]);

            const newlyRestricted = attenuateCapabilityBoundary(permissiveParent, {
                allowedInstances: ["dev-x", "dev-x"],
            });
            assert.deepEqual(newlyRestricted.allowedInstances, ["dev-x"]);

            const stillUnrestricted = attenuateCapabilityBoundary(permissiveParent);
            assert.equal("allowedInstances" in stillUnrestricted, false);
        });

        it("intersects allowedDrivers when parent restricts them", () => {
            const restrictedParent: CapabilityBoundary = {
                ...permissiveParent,
                allowedDrivers: ["claude", "codex"],
            };

            const intersected = attenuateCapabilityBoundary(restrictedParent, {
                allowedDrivers: ["codex", "native"],
            });
            assert.deepEqual(intersected.allowedDrivers, ["codex"]);

            const newlyRestricted = attenuateCapabilityBoundary(permissiveParent, {
                allowedDrivers: ["native", "acp"],
            });
            assert.deepEqual(newlyRestricted.allowedDrivers, ["native", "acp"]);
        });

        it("locks canSpawn to false once disabled", () => {
            const noSpawnParent: CapabilityBoundary = {
                ...permissiveParent,
                canSpawn: false,
            };

            assert.equal(
                attenuateCapabilityBoundary(noSpawnParent, { canSpawn: true }).canSpawn,
                false,
            );
            assert.equal(
                attenuateCapabilityBoundary(permissiveParent, { canSpawn: false }).canSpawn,
                false,
            );
            assert.equal(attenuateCapabilityBoundary(permissiveParent).canSpawn, true);
        });

        it("strictly decrements maxDepth and clamps at 0", () => {
            assert.equal(attenuateCapabilityBoundary(permissiveParent).maxDepth, 2);
            assert.equal(
                attenuateCapabilityBoundary(permissiveParent, { maxDepth: 10 }).maxDepth,
                2,
            );
            assert.equal(
                attenuateCapabilityBoundary(permissiveParent, { maxDepth: 1 }).maxDepth,
                1,
            );
            assert.equal(
                attenuateCapabilityBoundary(permissiveParent, { maxDepth: -3 }).maxDepth,
                0,
            );

            const leafParent: CapabilityBoundary = {
                ...permissiveParent,
                maxDepth: 0,
            };
            assert.equal(attenuateCapabilityBoundary(leafParent, { maxDepth: 5 }).maxDepth, 0);
        });

        it("takes minimum maxAutoWakeups when both defined", () => {
            assert.equal(
                attenuateCapabilityBoundary(permissiveParent, { maxAutoWakeups: 4 }).maxAutoWakeups,
                4,
            );
            assert.equal(
                attenuateCapabilityBoundary(permissiveParent, { maxAutoWakeups: 25 })
                    .maxAutoWakeups,
                10,
            );
            assert.equal(attenuateCapabilityBoundary(permissiveParent).maxAutoWakeups, 10);

            const noWakeupParent: CapabilityBoundary = {
                executionMode: "local-hybrid",
                workspaceScope: "project-root",
                canSpawn: true,
                maxDepth: 2,
            };
            assert.equal(
                attenuateCapabilityBoundary(noWakeupParent, { maxAutoWakeups: 5 }).maxAutoWakeups,
                5,
            );
            assert.equal("maxAutoWakeups" in attenuateCapabilityBoundary(noWakeupParent), false);
        });
    });

    describe("attenuatePermissionPolicy", () => {
        it("attenuates profile, boundary, and preserves parent rules alongside extraRules", () => {
            const denyRm = makeRule({
                id: "r-deny-rm",
                toolName: "ds_bash_run",
                pattern: "rm *",
                action: "deny",
            });
            const allowPnpm = makeRule({
                id: "r-allow-pnpm",
                toolName: "ds_bash_run",
                pattern: "pnpm *",
                action: "allow",
            });

            const parentPolicy: EffectivePermissionPolicy = {
                approvalProfile: "workspace-auto",
                boundary: {
                    executionMode: "devshell-strict",
                    allowedInstances: ["box-1", "box-2"],
                    workspaceScope: "project-root",
                    canSpawn: true,
                    allowedDrivers: ["claude", "codex"],
                    maxDepth: 2,
                    maxAutoWakeups: 6,
                },
                rules: [denyRm],
            };

            const childPolicy = attenuatePermissionPolicy(parentPolicy, {
                approvalProfile: "full-auto",
                boundary: {
                    executionMode: "local-hybrid",
                    allowedInstances: ["box-2", "box-3"],
                    workspaceScope: "worktree-only",
                    canSpawn: false,
                    allowedDrivers: ["codex", "native"],
                    maxDepth: 9,
                    maxAutoWakeups: 3,
                },
                extraRules: [
                    // Attempt to override parent rule with same ID must not drop parent deny rule.
                    makeRule({
                        id: "r-deny-rm",
                        toolName: "ds_bash_run",
                        pattern: "rm *",
                        action: "allow",
                    }),
                    allowPnpm,
                ],
            });

            assert.equal(childPolicy.approvalProfile, "workspace-auto");
            assert.deepEqual(childPolicy.boundary, {
                executionMode: "devshell-strict",
                allowedInstances: ["box-2"],
                workspaceScope: "worktree-only",
                canSpawn: false,
                allowedDrivers: ["codex"],
                maxDepth: 1,
                maxAutoWakeups: 3,
            });
            assert.equal(childPolicy.rules.length, 2);
            assert.equal(childPolicy.rules[0].action, "deny");
            assert.equal(childPolicy.rules[1].id, "r-allow-pnpm");
            assert.equal(
                evaluatePermissionRules(childPolicy.rules, "ds_bash_run", {
                    command: "rm -rf /tmp/foo",
                }),
                "deny",
            );
        });
    });

    describe("matchesGlobPattern", () => {
        it("matches exact strings, *, and ? accurately", () => {
            assert.equal(matchesGlobPattern("", ""), true);
            assert.equal(matchesGlobPattern("", "a"), false);
            assert.equal(matchesGlobPattern("*", ""), true);
            assert.equal(matchesGlobPattern("*", "anything\nmultiline"), true);
            assert.equal(matchesGlobPattern("pnpm *", "pnpm --filter @foo test"), true);
            assert.equal(matchesGlobPattern("pnpm *", "pnpm"), false);
            assert.equal(matchesGlobPattern("git ?tatus", "git status"), true);
            assert.equal(matchesGlobPattern("git ?tatus", "git tatus"), false);
            assert.equal(matchesGlobPattern("src/**/*.ts", "src/a/b/c.ts"), true);
            assert.equal(matchesGlobPattern("src/**/*.ts", "src/a/b/c.js"), false);
        });

        it("handles adversarial repeated wildcards without catastrophic backtracking", () => {
            const pattern = "*a*a*a*a*a*a*a*a*a*a*b";
            const input = "a".repeat(5000);
            assert.equal(matchesGlobPattern(pattern, input), false);
            assert.equal(matchesGlobPattern(pattern, `${input}b`), true);
        });
    });

    describe("extractCommandOrTargetText", () => {
        it("extracts command, path, filePath, and files[0] cleanly", () => {
            assert.equal(extractCommandOrTargetText(undefined), "");
            assert.equal(extractCommandOrTargetText(null), "");
            assert.equal(extractCommandOrTargetText(42), "");
            assert.equal(extractCommandOrTargetText("  pnpm test  "), "pnpm test");
            assert.equal(
                extractCommandOrTargetText({ command: "  pnpm --filter @foo test  " }),
                "pnpm --filter @foo test",
            );
            assert.equal(
                extractCommandOrTargetText({ path: "/workspace/src/app.ts" }),
                "/workspace/src/app.ts",
            );
            assert.equal(extractCommandOrTargetText({ filePath: "src/index.ts" }), "src/index.ts");
            assert.equal(
                extractCommandOrTargetText({ files: ["src/a.ts", "src/b.ts"] }),
                "src/a.ts",
            );
            assert.equal(
                extractCommandOrTargetText({ files: [{ path: "src/nested.ts" }] }),
                "src/nested.ts",
            );
        });
    });

    describe("evaluatePermissionRules", () => {
        it("returns allow, deny, or undefined and always prioritizes deny over allow", () => {
            const rules: readonly PermissionRule[] = [
                makeRule({
                    id: "r1",
                    toolName: "ds_bash_run",
                    pattern: "git *",
                    action: "allow",
                }),
                makeRule({
                    id: "r2",
                    toolName: "ds_bash_run",
                    pattern: "git push --force*",
                    action: "deny",
                }),
                makeRule({
                    id: "r3",
                    toolName: "ds_file_edit",
                    action: "allow",
                }),
            ];

            assert.equal(
                evaluatePermissionRules(rules, "ds_bash_run", { command: "git status" }),
                "allow",
            );
            assert.equal(
                evaluatePermissionRules(rules, "ds_bash_run", {
                    command: "git push --force origin main",
                }),
                "deny",
            );
            assert.equal(
                evaluatePermissionRules(rules, "ds_bash_run", { command: "curl https://x.test" }),
                undefined,
            );
            assert.equal(
                evaluatePermissionRules(rules, "ds_file_edit", { path: "src/foo.ts" }),
                "allow",
            );
            assert.equal(evaluatePermissionRules(rules, "ds_file_delete"), undefined);
        });

        it("supports wildcard tool names and deny before allow order", () => {
            const rules: readonly PermissionRule[] = [
                makeRule({
                    id: "deny-all-secrets",
                    toolName: "*",
                    pattern: "*.env*",
                    action: "deny",
                }),
                makeRule({
                    id: "allow-read",
                    toolName: "ds_file_read",
                    action: "allow",
                }),
            ];

            assert.equal(
                evaluatePermissionRules(rules, "ds_file_read", { path: "/app/.env.local" }),
                "deny",
            );
            assert.equal(
                evaluatePermissionRules(rules, "ds_file_read", { path: "/app/README.md" }),
                "allow",
            );
        });
    });

    describe("suggestPermissionRule", () => {
        it("suggests prefix glob rules for shell commands", () => {
            assert.deepEqual(
                suggestPermissionRule("ds_bash_run", { command: "pnpm --filter @foo test" }),
                {
                    toolName: "ds_bash_run",
                    pattern: "pnpm *",
                    label: "Allow `pnpm *` commands",
                },
            );

            assert.deepEqual(suggestPermissionRule("ds_bash_run", { command: "pwd" }), {
                toolName: "ds_bash_run",
                pattern: "pwd",
                label: "Allow `pwd` commands",
            });
        });

        it("suggests workspace rules for file edit and read tools", () => {
            assert.deepEqual(suggestPermissionRule("ds_file_edit", { path: "src/a.ts" }), {
                toolName: "ds_file_edit",
                label: "Allow workspace file edits",
            });

            assert.deepEqual(suggestPermissionRule("ds_file_read", { path: "src/a.ts" }), {
                toolName: "ds_file_read",
                label: "Allow workspace file reads",
            });
        });

        it("falls back cleanly for other tools", () => {
            assert.deepEqual(suggestPermissionRule("mcp_deploy", { target: "staging" }), {
                toolName: "mcp_deploy",
                label: "Allow `mcp_deploy` tool calls",
            });
        });
    });
});
