import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";

import { HarnessDaemon } from "../src/Daemon.js";
import {
    parsePrChecks,
    truncateUtf8Tail,
    validatePatchForApply,
    validatePrRef,
} from "../src/domains/workspace/Git.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
}

function initRepo(dir: string): void {
    execFileSync("git", ["init", "-b", "main"], { cwd: dir });
    execFileSync("git", ["config", "user.email", "test@test.local"], { cwd: dir });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
    execFileSync("git", ["config", "commit.gpgsign", "false"], { cwd: dir });
    execFileSync("git", ["config", "core.hooksPath", "/dev/null"], { cwd: dir });
}

function commitAll(dir: string, message: string): void {
    execFileSync("git", ["add", "-A"], { cwd: dir });
    execFileSync("git", ["commit", "--no-verify", "-m", message], { cwd: dir });
}

function splitFirstHunk(filePatch: string, hunkIndex: number): string {
    const lines = filePatch.replace(/\r\n/gu, "\n").split("\n");
    if (lines.at(-1) === "") lines.pop();
    const starts: number[] = [];
    for (let i = 0; i < lines.length; i += 1) {
        if (/^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/u.test(lines[i]!)) starts.push(i);
    }
    const header = lines.slice(0, starts[0]!);
    const body = lines.slice(starts[hunkIndex]!, starts[hunkIndex + 1] ?? lines.length);
    return `${[...header, ...body].join("\n")}\n`;
}

afterEach(() => {
    while (tempDirs.length > 0) {
        rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
});

describe("Track A: Git / Review / PR Development Loop", () => {
    it("diffs checkpoints (cp1 -> cp2 and cp2 -> working tree including untracked files)", async () => {
        const dataDir = makeTempDir("harness-ta-cp-data-");
        const repoDir = makeTempDir("harness-ta-cp-repo-");
        initRepo(repoDir);
        writeFileSync(join(repoDir, "app.ts"), "export const a = 1;\n");
        commitAll(repoDir, "init");

        const daemon = new HarnessDaemon({
            dataDir,
            seedDefaultDrivers: false,
            autoProbeOnStart: false,
        });
        try {
            const target = { instance: "local", path: repoDir };
            const cp1 = await daemon.workspace.createCheckpoint(target, {
                scope: "sess_1",
                turnId: "turn_1",
                message: "before turn 1",
            });

            writeFileSync(join(repoDir, "app.ts"), "export const a = 2;\n");
            const cp2 = await daemon.workspace.createCheckpoint(target, {
                scope: "sess_1",
                turnId: "turn_2",
                message: "before turn 2",
            });

            writeFileSync(join(repoDir, "app.ts"), "export const a = 3;\n");
            writeFileSync(join(repoDir, "new-file.ts"), "export const b = 99;\n");

            const turn1Diff = await daemon.workspace.diffCheckpoints(target, cp1.ref, cp2.ref);
            assert.equal(turn1Diff.files.length, 1);
            assert.equal(turn1Diff.files[0]!.path, "app.ts");
            assert.ok(turn1Diff.files[0]!.patch?.includes("+export const a = 2;"));

            const workingDiff = await daemon.workspace.diffCheckpoints(target, cp2.ref);
            const paths = workingDiff.files.map((f) => f.path).sort();
            assert.deepEqual(paths, ["app.ts", "new-file.ts"]);
            assert.ok(
                workingDiff.files
                    .find((f) => f.path === "new-file.ts")
                    ?.patch?.includes("+export const b = 99;"),
            );

            // Reject non-checkpoint refs for BOTH fromRef and toRef
            await assert.rejects(
                () => daemon.workspace.diffCheckpoints(target, "HEAD"),
                /refs\/harness\/checkpoints\//u,
            );
            await assert.rejects(
                () => daemon.workspace.diffCheckpoints(target, cp1.ref, "HEAD"),
                /refs\/harness\/checkpoints\//u,
            );
            await assert.rejects(
                () => daemon.workspace.diffCheckpoints(target, cp1.ref, "--stat"),
                /refs\/harness\/checkpoints\//u,
            );
        } finally {
            await daemon.stop();
        }
    });

    it("stages, unstages, and discards individual hunks safely via stdin", async () => {
        const dataDir = makeTempDir("harness-ta-hunk-data-");
        const repoDir = makeTempDir("harness-ta-hunk-repo-");
        initRepo(repoDir);
        const initialLines = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`);
        writeFileSync(join(repoDir, "multi.txt"), `${initialLines.join("\n")}\n`);
        commitAll(repoDir, "init");

        const modified = [...initialLines];
        modified[1] = "line 2 edited";
        modified[17] = "line 18 edited";
        writeFileSync(join(repoDir, "multi.txt"), `${modified.join("\n")}\n`);

        const daemon = new HarnessDaemon({
            dataDir,
            seedDefaultDrivers: false,
            autoProbeOnStart: false,
        });
        try {
            const target = { instance: "local", path: repoDir };
            const diff = await daemon.workspace.gitDiff(target, { mode: "unstaged" });
            const patch = diff[0]?.patch ?? "";
            const hunk0 = splitFirstHunk(patch, 0);
            const hunk1 = splitFirstHunk(patch, 1);

            await daemon.workspace.gitStageHunk(target, hunk0);
            const staged = await daemon.workspace.gitDiff(target, { mode: "staged" });
            const unstaged = await daemon.workspace.gitDiff(target, { mode: "unstaged" });
            assert.ok(staged[0]?.patch?.includes("+line 2 edited"));
            assert.ok(!staged[0]?.patch?.includes("+line 18 edited"));
            assert.ok(unstaged[0]?.patch?.includes("+line 18 edited"));
            assert.ok(!unstaged[0]?.patch?.includes("+line 2 edited"));

            await daemon.workspace.gitStageHunk(target, hunk0, { unstage: true });
            const stagedAfterUnstage = await daemon.workspace.gitDiff(target, { mode: "staged" });
            assert.equal(stagedAfterUnstage.length, 0);

            await daemon.workspace.gitDiscardHunk(target, hunk1);
            const contentAfterDiscard = readFileSync(join(repoDir, "multi.txt"), "utf8");
            assert.ok(contentAfterDiscard.includes("line 2 edited"));
            assert.ok(!contentAfterDiscard.includes("line 18 edited"));
            assert.ok(contentAfterDiscard.includes("line 18\n"));
        } finally {
            await daemon.stop();
        }

        // Security validation checks on validatePatchForApply
        assert.throws(() => validatePatchForApply(""), /non-empty/u);
        assert.throws(
            () =>
                validatePatchForApply(
                    "diff --git a/../escape.txt b/../escape.txt\n--- a/../escape.txt\n+++ b/../escape.txt\n@@ -1 +1 @@\n-a\n+b\n",
                ),
            /traversal/u,
        );
        assert.throws(
            () =>
                validatePatchForApply(
                    'diff --git "a/\\056\\056/escape.txt" "b/\\056\\056/escape.txt"\n--- "a/\\056\\056/escape.txt"\n+++ "b/\\056\\056/escape.txt"\n@@ -1 +1 @@\n-a\n+b\n',
                ),
            /traversal/u,
        );
        assert.throws(
            () =>
                validatePatchForApply(
                    'diff --git "/etc/passwd" "/etc/passwd"\n--- "/etc/passwd"\n+++ "/etc/passwd"\n@@ -1 +1 @@\n-a\n+b\n',
                ),
            /prefix|relative/u,
        );
        assert.throws(
            () =>
                validatePatchForApply(
                    "diff --git a/link b/link\nnew file mode 120000\n--- /dev/null\n+++ b/link\n@@ -0,0 +1 @@\n+/etc/passwd\n",
                ),
            /symlink/u,
        );
        assert.throws(
            () =>
                validatePatchForApply(
                    "diff --git a/file b/file\nold mode 100644\nnew mode 120000\n--- a/file\n+++ b/file\n@@ -1 +1 @@\n-old\n+/etc/passwd\n",
                ),
            /symlink/u,
        );
        assert.throws(
            () =>
                validatePatchForApply(
                    "diff --git a/ok.txt b/ok.txt\nrename from ok.txt\nrename to ../evil.txt\n--- a/ok.txt\n+++ b/ok.txt\n@@ -1 +1 @@\n-a\n+b\n",
                ),
            /traversal/u,
        );
        assert.throws(
            () =>
                validatePatchForApply(
                    "diff --git a/ok.txt b/ok.txt\n--- a/ok.txt\n+++ b/ok.txt\n@@ -1,5 +1,5 @@\n-a\n+b\n",
                ),
            /mismatch/u,
        );
        // Valid C-quoted UTF-8 path and valid hunk deleting `-- /etc/passwd` line
        assert.ok(
            validatePatchForApply(
                'diff --git "a/\\344\\270\\255.sql" "b/\\344\\270\\255.sql"\n--- "a/\\344\\270\\255.sql"\n+++ "b/\\344\\270\\255.sql"\n@@ -1,1 +1,1 @@\n--- /etc/passwd\n+++ --safe\n',
            ).includes("--- /etc/passwd"),
        );
        assert.throws(
            () =>
                validatePatchForApply(
                    "diff --git a/other/a.txt b/other/a.txt\n--- a/other/a.txt\n+++ b/other/a.txt\n@@ -1 +1 @@\n-a\n+b\n",
                    "packages/web/",
                ),
            /outside workspace prefix/u,
        );
    });

    it("enforces monorepo --show-prefix and symlink containment on hunk stage/discard", async () => {
        const dataDir = makeTempDir("harness-ta-mono-data-");
        const repoDir = makeTempDir("harness-ta-mono-repo-");
        const outsideDir = makeTempDir("harness-ta-mono-outside-");
        initRepo(repoDir);
        const webDir = join(repoDir, "packages", "web");
        const otherDir = join(repoDir, "packages", "other");
        mkdirSync(webDir, { recursive: true });
        mkdirSync(otherDir, { recursive: true });
        const lines = Array.from({ length: 15 }, (_, i) => `row ${i + 1}`);
        writeFileSync(join(webDir, "app.ts"), `${lines.join("\n")}\n`);
        writeFileSync(join(otherDir, "secret.ts"), "export const s = 1;\n");
        commitAll(repoDir, "init monorepo");

        const edited = [...lines];
        edited[1] = "row 2 changed";
        edited[12] = "row 13 changed";
        writeFileSync(join(webDir, "app.ts"), `${edited.join("\n")}\n`);
        writeFileSync(join(otherDir, "secret.ts"), "export const s = 2;\n");

        const daemon = new HarnessDaemon({
            dataDir,
            seedDefaultDrivers: false,
            autoProbeOnStart: false,
        });
        try {
            const subTarget = { instance: "local", path: webDir };
            const diff = await daemon.workspace.gitDiff(subTarget, { mode: "unstaged" });
            assert.equal(diff.length, 1);
            assert.equal(diff[0]!.path, "app.ts");
            const h0 = splitFirstHunk(diff[0]!.patch ?? "", 0);
            const h1 = splitFirstHunk(diff[0]!.patch ?? "", 1);

            await daemon.workspace.gitStageHunk(subTarget, h0);
            const staged = await daemon.workspace.gitDiff(subTarget, { mode: "staged" });
            assert.ok(staged[0]?.patch?.includes("+row 2 changed"));
            assert.ok(!staged[0]?.patch?.includes("+row 13 changed"));

            await daemon.workspace.gitDiscardHunk(subTarget, h1);
            const afterDiscard = readFileSync(join(webDir, "app.ts"), "utf8");
            assert.ok(afterDiscard.includes("row 2 changed"));
            assert.ok(!afterDiscard.includes("row 13 changed"));

            // Reject patch targeting sibling package outside monorepo workspace prefix
            await assert.rejects(
                () =>
                    daemon.workspace.gitStageHunk(
                        subTarget,
                        "diff --git a/packages/other/secret.ts b/packages/other/secret.ts\n--- a/packages/other/secret.ts\n+++ b/packages/other/secret.ts\n@@ -1 +1 @@\n-export const s = 1;\n+export const s = 2;\n",
                    ),
                /outside workspace prefix/u,
            );

            // Reject local symlink escape even if path stays lexically inside workspace
            writeFileSync(join(outsideDir, "target.txt"), "outside\n");
            symlinkSync(outsideDir, join(webDir, "escape-link"));
            await assert.rejects(
                () =>
                    daemon.workspace.gitDiscardHunk(
                        subTarget,
                        "diff --git a/packages/web/escape-link/target.txt b/packages/web/escape-link/target.txt\n--- a/packages/web/escape-link/target.txt\n+++ b/packages/web/escape-link/target.txt\n@@ -1 +1 @@\n-a\n+b\n",
                    ),
                /symlink/u,
            );
        } finally {
            await daemon.stop();
        }
    });

    it("persists multi-line review comment excerpt and formats unresolved summary", async () => {
        const dataDir = makeTempDir("harness-ta-rev-");
        const daemon = new HarnessDaemon({
            dataDir,
            seedDefaultDrivers: false,
            autoProbeOnStart: false,
        });
        try {
            const drv = daemon.providers.createDriver({
                id: "drv-1",
                name: "Test",
                kind: "native",
                enabled: true,
            });
            const proj = daemon.projects.create({ name: "P", path: dataDir });
            const { session } = daemon.sessions.createSession({
                projectId: proj.id,
                driverInstanceId: drv.id,
            });
            const created = daemon.review.addComment({
                sessionId: session.id,
                filePath: "src/foo.ts",
                lineStart: 10,
                lineEnd: 12,
                side: "new",
                excerpt: "const x = 1;\nconst y = 2;",
                body: "Combine these declarations.",
            });
            assert.equal(created.lineStart, 10);
            assert.equal(created.lineEnd, 12);
            assert.equal(created.excerpt, "const x = 1;\nconst y = 2;");

            const summary = daemon.review.getUnresolvedCommentsSummary(session.id);
            assert.ok(summary.includes("src/foo.ts:10-12 (new): Combine these declarations."));
            assert.ok(summary.includes("const x = 1;"));
        } finally {
            await daemon.stop();
        }
    });

    it("detects merge conflict operation and runs continue / abort cleanly", async () => {
        const dataDir = makeTempDir("harness-ta-conf-data-");
        const repoDir = makeTempDir("harness-ta-conf-repo-");
        initRepo(repoDir);
        writeFileSync(join(repoDir, "conflict.txt"), "base\n");
        commitAll(repoDir, "base");

        execFileSync("git", ["checkout", "-b", "feature"], { cwd: repoDir });
        writeFileSync(join(repoDir, "conflict.txt"), "feature change\n");
        commitAll(repoDir, "feature");

        execFileSync("git", ["checkout", "main"], { cwd: repoDir });
        writeFileSync(join(repoDir, "conflict.txt"), "main change\n");
        commitAll(repoDir, "main");

        // Trigger merge conflict
        let mergeFailed = false;
        try {
            execFileSync("git", ["merge", "feature"], { cwd: repoDir, stdio: "pipe" });
        } catch {
            mergeFailed = true;
        }
        assert.equal(mergeFailed, true);

        const daemon = new HarnessDaemon({
            dataDir,
            seedDefaultDrivers: false,
            autoProbeOnStart: false,
        });
        try {
            const target = { instance: "local", path: repoDir };
            const status = await daemon.workspace.gitStatus(target);
            assert.equal(status.conflictOperation, "merge");
            assert.ok(status.files.some((f) => f.path === "conflict.txt" && f.conflicted));

            // Test abort
            const abortRes = await daemon.workspace.gitConflictAction(target, "abort");
            assert.equal(abortRes.operation, "merge");
            const afterAbort = await daemon.workspace.gitStatus(target);
            assert.equal(afterAbort.conflictOperation, undefined);

            // Re-trigger conflict, resolve manually, and test continue
            try {
                execFileSync("git", ["merge", "feature"], { cwd: repoDir, stdio: "pipe" });
            } catch {
                // expected conflict
            }
            writeFileSync(join(repoDir, "conflict.txt"), "resolved both\n");
            await daemon.workspace.gitStage(target, ["conflict.txt"]);
            const contRes = await daemon.workspace.gitConflictAction(target, "continue");
            assert.equal(contRes.operation, "merge");
            const afterCont = await daemon.workspace.gitStatus(target);
            assert.equal(afterCont.conflictOperation, undefined);
        } finally {
            await daemon.stop();
        }
    });

    it("executes stacked commit_push action against a local bare remote", async () => {
        const dataDir = makeTempDir("harness-ta-stack-data-");
        const remoteDir = makeTempDir("harness-ta-stack-remote-");
        const repoDir = makeTempDir("harness-ta-stack-repo-");
        execFileSync("git", ["init", "--bare", "-b", "main"], { cwd: remoteDir });
        initRepo(repoDir);
        execFileSync("git", ["remote", "add", "origin", remoteDir], { cwd: repoDir });
        writeFileSync(join(repoDir, "hello.txt"), "v1\n");
        commitAll(repoDir, "init");

        const daemon = new HarnessDaemon({
            dataDir,
            seedDefaultDrivers: false,
            autoProbeOnStart: false,
        });
        try {
            const proj = daemon.projects.create({ name: "Stacked", path: repoDir });
            writeFileSync(join(repoDir, "hello.txt"), "v2\n");
            const target = { instance: "local", path: repoDir };
            assert.equal(await daemon.workspace.gitHasUpstream(target), false);

            // Test via full RPC route
            const result = (await daemon.gateway.routes.dispatch(
                "workspace.runStackedGitAction",
                {
                    projectId: proj.id,
                    action: "commit_push",
                    stageAll: true,
                    message: "feat: stacked push test",
                },
                { signal: new AbortController().signal },
            )) as { commitSha: string; pushed: boolean; message: string };

            assert.ok(result.commitSha.length >= 7);
            assert.equal(result.pushed, true);
            assert.equal(result.message, "feat: stacked push test");
            assert.equal(await daemon.workspace.gitHasUpstream(target), true);
            const remoteHead = execFileSync("git", ["rev-parse", "refs/heads/main"], {
                cwd: remoteDir,
                encoding: "utf8",
            }).trim();
            assert.equal(remoteHead, result.commitSha);

            // Reject leading-dash baseBranch option injection before committing
            writeFileSync(join(repoDir, "hello.txt"), "v3\n");
            await assert.rejects(
                () =>
                    daemon.gateway.routes.dispatch(
                        "workspace.runStackedGitAction",
                        {
                            projectId: proj.id,
                            action: "commit_push_pr",
                            stageAll: true,
                            message: "feat: bad base",
                            baseBranch: "--web",
                        },
                        { signal: new AbortController().signal },
                    ),
                /baseBranch/u,
            );
            const headAfterRejected = execFileSync("git", ["rev-parse", "HEAD"], {
                cwd: repoDir,
                encoding: "utf8",
            }).trim();
            assert.equal(headAfterRejected, result.commitSha, "must fail before committing");

            // Reject invalid prNumber and runId in getFailedCheckLogs
            await assert.rejects(
                () =>
                    daemon.gateway.routes.dispatch(
                        "workspace.getFailedCheckLogs",
                        { projectId: proj.id, prNumber: -1 },
                        { signal: new AbortController().signal },
                    ),
                /positive integer/u,
            );
            await assert.rejects(
                () => daemon.workspace.getFailedCheckLogs(target, { runId: "--log" }),
                /Invalid runId/u,
            );
        } finally {
            await daemon.stop();
        }
    });

    it("parses PR statusCheckRollup entries and truncates failed CI log tails safely on UTF-8 boundaries", () => {
        const checks = parsePrChecks([
            {
                __typename: "CheckRun",
                name: "build",
                status: "COMPLETED",
                conclusion: "SUCCESS",
                detailsUrl: "https://github.com/org/repo/actions/runs/123456/job/1",
            },
            {
                __typename: "CheckRun",
                name: "test",
                status: "COMPLETED",
                conclusion: "FAILURE",
                detailsUrl: "https://github.com/org/repo/actions/runs/987654/job/2",
            },
            {
                __typename: "StatusContext",
                context: "lint",
                state: "PENDING",
                targetUrl: "javascript:alert(1)",
            },
        ]);
        assert.equal(checks.length, 3);
        assert.equal(checks[0]!.status, "pass");
        assert.equal(checks[0]!.runId, "123456");
        assert.equal(checks[1]!.status, "fail");
        assert.equal(checks[1]!.runId, "987654");
        assert.equal(checks[2]!.status, "pending");
        assert.equal(checks[2]!.detailsUrl, undefined, "must strip non-http(s) URLs");

        assert.equal(validatePrRef(42), "42");
        assert.equal(
            validatePrRef("https://github.com/org/repo/pull/42"),
            "https://github.com/org/repo/pull/42",
        );
        assert.equal(validatePrRef("feat/pr-loop"), "feat/pr-loop");
        assert.throws(() => validatePrRef("--web"), /Invalid prRef/u);
        assert.throws(() => validatePrRef("-R evil/repo"), /Invalid prRef/u);
        assert.throws(() => validatePrRef(-5), /positive integer/u);
        assert.throws(() => validatePrRef("javascript:alert(1)"), /Invalid prRef/u);

        const multiByte = `${"日志行🚀".repeat(500)}END_MARKER`;
        const capped = truncateUtf8Tail(multiByte, 64);
        assert.equal(capped.truncated, true);
        assert.ok(capped.text.endsWith("END_MARKER"));
        assert.ok(!capped.text.includes("\uFFFD"), "must not split multi-byte UTF-8 characters");
        assert.ok(Buffer.byteLength(capped.text, "utf8") <= 64);
    });
});
