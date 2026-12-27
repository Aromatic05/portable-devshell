import assert from "node:assert/strict";
import test from "node:test";

import * as P from "../src/index.js";
import type { ApprovalProfile, CapabilityBoundary, PermissionRule } from "../src/index.js";

const eq: typeof assert.equal = assert.equal;
const deq: typeof assert.deepEqual = assert.deepEqual;
const rule = (
    id: string,
    toolName: string,
    action: "allow" | "deny",
    pattern?: string,
): PermissionRule => ({
    id,
    toolName,
    action,
    ...(pattern ? { pattern } : {}),
    scope: "project",
    createdAt: "2026-01-01T00:00:00.000Z",
});

test("ranks & attenuateApprovalProfile", () => {
    deq(P.APPROVAL_PROFILE_RANK, { plan: 0, supervised: 1, "workspace-auto": 2, "full-auto": 3 });
    deq(P.WORKSPACE_SCOPE_RANK, { "worktree-only": 0, "project-root": 1, unrestricted: 2 });
    const ordered: readonly ApprovalProfile[] = [
        "plan",
        "supervised",
        "workspace-auto",
        "full-auto",
    ];
    for (let i = 0; i < ordered.length; i += 1) {
        eq(P.attenuateApprovalProfile(ordered[i]), ordered[i]);
        for (let j = 0; j < ordered.length; j += 1) {
            eq(P.attenuateApprovalProfile(ordered[i], ordered[j]), ordered[Math.min(i, j)]);
        }
    }
});

test("attenuateCapabilityBoundary enforces monotonic limits", () => {
    const base: CapabilityBoundary = {
        executionMode: "local-hybrid",
        workspaceScope: "unrestricted",
        canSpawn: true,
        maxDepth: 3,
        maxAutoWakeups: 10,
    };
    const att = P.attenuateCapabilityBoundary;
    eq(
        att({ ...base, executionMode: "devshell-strict" }, { executionMode: "local-hybrid" })
            .executionMode,
        "devshell-strict",
    );
    eq(att(base, { executionMode: "devshell-strict" }).executionMode, "devshell-strict");
    eq(att({ ...base, canSpawn: false }, { canSpawn: true }).canSpawn, false);
    eq(att(base, { canSpawn: false }).canSpawn, false);
    eq(att(base).canSpawn, true);

    for (const [p, r, exp] of [
        ["worktree-only", "unrestricted", "worktree-only"],
        ["worktree-only", "project-root", "worktree-only"],
        ["project-root", "unrestricted", "project-root"],
        ["project-root", "worktree-only", "worktree-only"],
    ] as const)
        eq(att({ ...base, workspaceScope: p }, { workspaceScope: r }).workspaceScope, exp);

    const instP: CapabilityBoundary = { ...base, allowedInstances: ["dev-a", "dev-b"] };
    deq(att(instP, { allowedInstances: ["dev-b", "dev-c", "dev-b"] }).allowedInstances, ["dev-b"]);
    deq(att(instP, { allowedInstances: ["dev-c"] }).allowedInstances, []);
    deq(att(instP).allowedInstances, ["dev-a", "dev-b"]);
    deq(att(base, { allowedInstances: ["dev-x", "dev-x"] }).allowedInstances, ["dev-x"]);
    eq("allowedInstances" in att(base), false);

    deq(
        att(
            { ...base, allowedDrivers: ["claude", "codex"] },
            { allowedDrivers: ["codex", "native"] },
        ).allowedDrivers,
        ["codex"],
    );
    deq(att(base, { allowedDrivers: ["native", "acp"] }).allowedDrivers, ["native", "acp"]);

    for (const [req, exp] of [
        [undefined, 2],
        [10, 2],
        [1, 1],
        [-3, 0],
    ] as const) {
        eq(att(base, req === undefined ? undefined : { maxDepth: req }).maxDepth, exp);
    }
    eq(att({ ...base, maxDepth: 0 }, { maxDepth: 5 }).maxDepth, 0);
    deq(
        [
            att(base, { maxAutoWakeups: 4 }).maxAutoWakeups,
            att(base, { maxAutoWakeups: 25 }).maxAutoWakeups,
            att(base).maxAutoWakeups,
        ],
        [4, 10, 10],
    );

    const noWake: CapabilityBoundary = {
        executionMode: "local-hybrid",
        workspaceScope: "project-root",
        canSpawn: true,
        maxDepth: 2,
    };
    eq(att(noWake, { maxAutoWakeups: 5 }).maxAutoWakeups, 5);
    eq("maxAutoWakeups" in att(noWake), false);
});

test("attenuatePermissionPolicy preserves parent deny rules over colliding extraRules", () => {
    const child = P.attenuatePermissionPolicy(
        {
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
            rules: [rule("r-deny-rm", "ds_bash_run", "deny", "rm *")],
        },
        {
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
                rule("r-deny-rm", "ds_bash_run", "allow", "rm *"),
                rule("r-allow-pnpm", "ds_bash_run", "allow", "pnpm *"),
            ],
        },
    );
    eq(child.approvalProfile, "workspace-auto");
    deq(child.boundary, {
        executionMode: "devshell-strict",
        allowedInstances: ["box-2"],
        workspaceScope: "worktree-only",
        canSpawn: false,
        allowedDrivers: ["codex"],
        maxDepth: 1,
        maxAutoWakeups: 3,
    });
    deq(
        [child.rules.length, child.rules[0].action, child.rules[1].id],
        [2, "deny", "r-allow-pnpm"],
    );
    eq(
        P.evaluatePermissionRules(child.rules, "ds_bash_run", { command: "rm -rf /tmp/foo" }),
        "deny",
    );
});

test("matchesGlobPattern, extractCommandOrTargetText, evaluatePermissionRules & suggestPermissionRule", () => {
    for (const [pat, s, exp] of [
        ["", "", true],
        ["", "a", false],
        ["*", "", true],
        ["*", "anything\nmultiline", true],
        ["pnpm *", "pnpm --filter @foo test", true],
        ["pnpm *", "pnpm", false],
        ["git ?tatus", "git status", true],
        ["git ?tatus", "git tatus", false],
        ["src/**/*.ts", "src/a/b/c.ts", true],
        ["src/**/*.ts", "src/a/b/c.js", false],
    ] as const)
        eq(P.matchesGlobPattern(pat, s), exp);
    const [pat, big] = ["*a*a*a*a*a*a*a*a*a*a*b", "a".repeat(5000)];
    deq([P.matchesGlobPattern(pat, big), P.matchesGlobPattern(pat, `${big}b`)], [false, true]);

    const targets: ReadonlyArray<[P.JsonValue | undefined, string]> = [
        [undefined, ""],
        [null, ""],
        [42, ""],
        ["  pnpm test  ", "pnpm test"],
        [{ command: "  pnpm --filter @foo test  " }, "pnpm --filter @foo test"],
        [{ path: "/workspace/src/app.ts" }, "/workspace/src/app.ts"],
        [{ filePath: "src/index.ts" }, "src/index.ts"],
        [{ files: ["src/a.ts", "src/b.ts"] }, "src/a.ts"],
        [{ files: [{ path: "src/nested.ts" }] }, "src/nested.ts"],
    ];
    for (const [inp, exp] of targets) eq(P.extractCommandOrTargetText(inp), exp);

    const rules = [
        rule("r1", "ds_bash_run", "allow", "git *"),
        rule("r2", "ds_bash_run", "deny", "git push --force*"),
        rule("r3", "ds_file_edit", "allow"),
    ];
    const evalR = P.evaluatePermissionRules;
    deq(
        [
            evalR(rules, "ds_bash_run", { command: "git status" }),
            evalR(rules, "ds_bash_run", { command: "git push --force origin main" }),
            evalR(rules, "ds_bash_run", { command: "curl https://x.test" }),
            evalR(rules, "ds_file_edit", { path: "src/foo.ts" }),
            evalR(rules, "ds_file_delete"),
        ],
        ["allow", "deny", undefined, "allow", undefined],
    );
    const wild = [
        rule("deny-env", "*", "deny", "*.env*"),
        rule("allow-read", "ds_file_read", "allow"),
    ];
    deq(
        [
            evalR(wild, "ds_file_read", { path: "/app/.env.local" }),
            evalR(wild, "ds_file_read", { path: "/app/README.md" }),
        ],
        ["deny", "allow"],
    );

    const sug = P.suggestPermissionRule;
    deq(sug("ds_bash_run", { command: "pnpm --filter @foo test" }), {
        toolName: "ds_bash_run",
        pattern: "pnpm *",
        label: "Allow `pnpm *` commands",
    });
    deq(sug("ds_bash_run", { command: "pwd" }), {
        toolName: "ds_bash_run",
        pattern: "pwd",
        label: "Allow `pwd` commands",
    });
    deq(sug("ds_file_edit", { path: "src/a.ts" }), {
        toolName: "ds_file_edit",
        label: "Allow workspace file edits",
    });
    deq(sug("ds_file_read", { path: "src/a.ts" }), {
        toolName: "ds_file_read",
        label: "Allow workspace file reads",
    });
    deq(sug("mcp_deploy", { target: "staging" }), {
        toolName: "mcp_deploy",
        label: "Allow `mcp_deploy` tool calls",
    });
});

test("evaluatePermissionRules shell compound-command and subshell guard", () => {
    const evalR = P.evaluatePermissionRules;
    const gitOnly = [rule("allow-git", "ds_bash_run", "allow", "git *")];
    const gitAndNpm = [
        rule("allow-git", "ds_bash_run", "allow", "git *"),
        rule("allow-npm", "ds_bash_run", "allow", "npm *"),
        rule("deny-force", "ds_bash_run", "deny", "git push --force*"),
    ];

    // Compound chaining must never auto-approve unless EVERY subcommand matches an allow rule
    for (const dangerous of [
        "git status && rm -rf /",
        "git status || rm -rf /",
        "git status; rm -rf /",
        "git status | sh",
        "git status\nrm -rf /",
        "git status & rm -rf /",
        "git status &&",
    ]) {
        eq(evalR(gitOnly, "ds_bash_run", { command: dangerous }), undefined, dangerous);
    }

    // Subshells, command substitution, and process substitution never auto-approve via prefix globs
    for (const subshell of [
        "git status $(rm -rf /)",
        "git status `rm -rf /`",
        'git commit -m "$(whoami)"',
        'git commit -m "`whoami`"',
        "(git status)",
        "git diff <(cat /etc/passwd)",
        "git status 'unterminated",
    ]) {
        eq(evalR(gitOnly, "ds_bash_run", { command: subshell }), undefined, subshell);
    }

    // Output redirections, heredocs, comments, brace groups, and dynamic command variables never auto-approve
    for (const hardened of [
        "git status > ~/.bashrc",
        "git status >> ~/.bashrc",
        "git status >| /tmp/pwn",
        "git status 1> /tmp/out",
        "git status 2> /tmp/err",
        "git status &> /tmp/all",
        "git status >/dev/null/../tmp/pwn",
        "git status <<EOF\nrm -rf /\nEOF",
        "git status <<< 'payload'",
        "git status # trailing comment",
        "{ git status; rm -rf /; }",
        "{ git status; }",
        "CMD=rm; $CMD",
        'CMD=rm; "$CMD" -rf /',
        "FOO=1 $CMD status",
        "git$SUFFIX status",
    ]) {
        eq(evalR(gitOnly, "ds_bash_run", { command: hardened }), undefined, hardened);
        eq(P.analyzeShellCommand(hardened).hasDangerousSubstitution, true, hardened);
    }

    // All subcommands individually allowed -> allow; quoted literals & benign redirects remain allowed
    for (const safe of [
        "git status && git diff",
        "git status && npm test",
        "git status; npm run lint",
        'git commit -m "feat: a && b"',
        'git commit -m "feat: a > b # not a comment"',
        "git commit -m '$(whoami)'",
        "git status 2>&1",
        "git status 1>&2",
        "git status >/dev/null",
        "git status 2>/dev/null",
        "git status &>/dev/null",
        "git status > /dev/null 2>&1",
    ]) {
        eq(evalR(gitAndNpm, "ds_bash_run", { command: safe }), "allow", safe);
    }

    // Deny rule matching any chained segment must return deny
    eq(
        evalR(gitAndNpm, "ds_bash_run", { command: "git status && git push --force origin main" }),
        "deny",
    );

    // Unpatterned tool allow rule still permits compound commands unless denied
    const unrestricted = [
        rule("allow-all-bash", "ds_bash_run", "allow"),
        rule("deny-rm", "ds_bash_run", "deny", "rm *"),
    ];
    eq(evalR(unrestricted, "ds_bash_run", { command: "git status && echo ok" }), "allow");
    eq(evalR(unrestricted, "ds_bash_run", { command: "git status && rm -rf /tmp/x" }), "deny");
});
