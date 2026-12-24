import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createJiti } from "jiti";
import { NextRequest } from "next/server.js";

const agentDir = await mkdtemp(path.join(os.tmpdir(), "pi-web-sec-agent-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
delete globalThis.__piAllowedRootsCache;
delete globalThis.__piAdditionalAllowedRoots;

const jiti = createJiti(import.meta.url, {
    alias: { "@": process.cwd() },
    interopDefault: true,
    moduleCache: false,
});

const [
    { allowFileRoot },
    cwdBrowse,
    fileIndexBrowse,
    agentNew,
    skillsInstall,
    terminalRoute,
    workspacesRoute,
    agentIdRoute,
    worktreesRoute,
    skillsUpdateRoute,
    sessionsIdRoute,
] = await Promise.all(
    [
        "../../lib/file-access.ts",
        "./cwd/browse/route.ts",
        "./file-index/browse/route.ts",
        "./agent/new/route.ts",
        "./skills/install/route.ts",
        "./terminal/route.ts",
        "./devshell/workspaces/route.ts",
        "./agent/[id]/route.ts",
        "./worktrees/route.ts",
        "./skills/update/route.ts",
        "./sessions/[id]/route.ts",
    ].map((p) => jiti.import(p)),
);

const getReq = (url) => new NextRequest(`http://localhost${url}`, { headers: { Host: "localhost" } });
const postJson = (url, body) =>
    new Request(`http://localhost${url}`, {
        body: JSON.stringify(body),
        headers: { "Content-Type": "application/json", Host: "localhost" },
        method: "POST",
    });

test.after(() => rm(agentDir, { force: true, recursive: true }));

test("cwd/browse restricts GET and POST to allowed file roots", async (t) => {
    const base = await realpath(await mkdtemp(path.join(os.tmpdir(), "pi-web-browse-sec-")));
    t.after(() => rm(base, { force: true, recursive: true }));
    const allowedDir = path.join(base, "allowed");
    const outsideDir = path.join(base, "outside");
    await mkdir(path.join(allowedDir, "sub"), { recursive: true });
    await mkdir(outsideDir, { recursive: true });
    allowFileRoot(allowedDir);

    assert.equal((await cwdBrowse.GET(getReq(`/api/cwd/browse?path=${encodeURIComponent(outsideDir)}`))).status, 403);
    assert.equal((await cwdBrowse.POST(postJson("/api/cwd/browse", { name: "evil", path: outsideDir }))).status, 403);

    const allowedGet = await cwdBrowse.GET(getReq(`/api/cwd/browse?path=${encodeURIComponent(allowedDir)}`));
    assert.equal(allowedGet.status, 200);
    const body = await allowedGet.json();
    assert.deepEqual([body.path, body.parentPath, body.directories.map((d) => d.name)], [allowedDir, null, ["sub"]]);

    const emptyGet = await cwdBrowse.GET(getReq("/api/cwd/browse"));
    assert.equal(emptyGet.status, 200);
    const emptyBody = await emptyGet.json();
    assert.ok(typeof emptyBody.path === "string" && emptyBody.path !== "" && Array.isArray(emptyBody.directories));
});

test("cwd/browse returns empty 200 listing when no allowed root exists on disk yet", async (t) => {
    const prev = {
        additional: globalThis.__piAdditionalAllowedRoots,
        allowed: process.env.PI_WEB_ALLOWED_ROOTS,
        home: process.env.PORTABLE_DEVSHELL_HOME,
    };
    const emptyHomeBase = await mkdtemp(path.join(os.tmpdir(), "pi-web-empty-home-"));
    t.after(() => rm(emptyHomeBase, { force: true, recursive: true }));
    try {
        process.env.PORTABLE_DEVSHELL_HOME = path.join(emptyHomeBase, "nonexistent-home");
        delete process.env.PI_WEB_ALLOWED_ROOTS;
        globalThis.__piAdditionalAllowedRoots = new Set();
        delete globalThis.__piAllowedRootsCache;

        const res = await cwdBrowse.GET(getReq("/api/cwd/browse"));
        assert.equal(res.status, 200);
        assert.deepEqual(await res.json(), { directories: [], parentPath: null, path: "" });
    } finally {
        if (prev.home === undefined) delete process.env.PORTABLE_DEVSHELL_HOME;
        else process.env.PORTABLE_DEVSHELL_HOME = prev.home;
        if (prev.allowed === undefined) delete process.env.PI_WEB_ALLOWED_ROOTS;
        else process.env.PI_WEB_ALLOWED_ROOTS = prev.allowed;
        globalThis.__piAdditionalAllowedRoots = prev.additional;
        delete globalThis.__piAllowedRootsCache;
    }
});

test("file-index/browse validates cwd and resolved target against allowed file roots", async (t) => {
    const base = await realpath(await mkdtemp(path.join(os.tmpdir(), "pi-web-fidx-sec-")));
    t.after(() => rm(base, { force: true, recursive: true }));
    const allowedDir = path.join(base, "allowed");
    const subDir = path.join(allowedDir, "src");
    const outsideDir = path.join(base, "outside");
    await mkdir(subDir, { recursive: true });
    await mkdir(outsideDir, { recursive: true });
    await writeFile(path.join(subDir, "index.ts"), "export {};\n");
    await writeFile(path.join(outsideDir, "secret.txt"), "secret\n");
    await symlink(outsideDir, path.join(allowedDir, "escape-link"));
    allowFileRoot(allowedDir);
    delete globalThis.__piAllowedRootsCache;

    const browse = (cwd, p) =>
        fileIndexBrowse.GET(getReq(`/api/file-index/browse?cwd=${encodeURIComponent(cwd)}&path=${encodeURIComponent(p)}`));
    for (const [cwd, p] of [
        [outsideDir, "./"],
        [allowedDir, "../outside/"],
        [allowedDir, "./escape-link/"],
    ]) {
        assert.equal((await browse(cwd, p)).status, 403);
    }
    const validRes = await browse(allowedDir, "./src/");
    assert.equal(validRes.status, 200);
    assert.deepEqual((await validRes.json()).entries.map((e) => e.path), ["./src/index.ts"]);
});

test("agent/new rejects cwd outside allowed file roots with 403", async (t) => {
    const outside = await realpath(await mkdtemp(path.join(os.tmpdir(), "pi-web-new-outside-")));
    t.after(() => rm(outside, { force: true, recursive: true }));
    const res = await agentNew.POST(postJson("/api/agent/new", { cwd: outside, type: "ensure_session" }));
    assert.equal(res.status, 403);
});

test("skills/install rejects flag injection, whitespace, and control characters", async () => {
    for (const badPkg of ["--help", "-e", "foo bar", "pkg\nwhoami", "pkg;rm -rf /"]) {
        const res = await skillsInstall.POST(postJson("/api/skills/install", { package: badPkg, scope: "global" }));
        assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(badPkg)}`);
    }
});

test("terminal route returns clean 501 JSON for an allowed cwd", async (t) => {
    const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), "pi-web-term-501-")));
    t.after(() => rm(dir, { force: true, recursive: true }));
    allowFileRoot(dir);
    const res = await terminalRoute.POST(postJson("/api/terminal", { cwd: dir }));
    assert.equal(res.status, 501);
    assert.match((await res.json()).error, /disabled/i);
});

test("mutating JSON routes reject non-JSON Content-Type with 415", async () => {
    const nonJson = (method) =>
        new Request("http://localhost/api/test", {
            body: "{}",
            headers: { "Content-Type": "text/plain", Host: "localhost" },
            method,
        });
    const params = { params: Promise.resolve({ id: "s1" }) };
    for (const call of [
        () => workspacesRoute.POST(nonJson("POST")),
        () => agentIdRoute.POST(nonJson("POST"), params),
        () => worktreesRoute.POST(nonJson("POST")),
        () => worktreesRoute.DELETE(nonJson("DELETE")),
        () => skillsUpdateRoute.POST(nonJson("POST")),
        () => sessionsIdRoute.PATCH(nonJson("PATCH"), params),
        () => terminalRoute.POST(nonJson("POST")),
    ]) {
        assert.equal((await call()).status, 415);
    }
});
