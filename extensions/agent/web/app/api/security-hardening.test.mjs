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

const { allowFileRoot } = await jiti.import("../../lib/file-access.ts");
const cwdBrowse = await jiti.import("./cwd/browse/route.ts");
const fileIndexBrowse = await jiti.import("./file-index/browse/route.ts");
const agentNew = await jiti.import("./agent/new/route.ts");
const skillsInstall = await jiti.import("./skills/install/route.ts");
const terminalRoute = await jiti.import("./terminal/route.ts");
const workspacesRoute = await jiti.import("./devshell/workspaces/route.ts");
const agentIdRoute = await jiti.import("./agent/[id]/route.ts");
const worktreesRoute = await jiti.import("./worktrees/route.ts");
const skillsUpdateRoute = await jiti.import("./skills/update/route.ts");
const sessionsIdRoute = await jiti.import("./sessions/[id]/route.ts");

test.after(() => rm(agentDir, { recursive: true, force: true }));

test("cwd/browse restricts GET and POST to allowed file roots", async (t) => {
  const base = await realpath(await mkdtemp(path.join(os.tmpdir(), "pi-web-browse-sec-")));
  t.after(() => rm(base, { recursive: true, force: true }));
  const allowedDir = path.join(base, "allowed");
  const outsideDir = path.join(base, "outside");
  await mkdir(path.join(allowedDir, "sub"), { recursive: true });
  await mkdir(outsideDir, { recursive: true });
  allowFileRoot(allowedDir);

  const deniedGet = await cwdBrowse.GET(
    new NextRequest(`http://localhost/api/cwd/browse?path=${encodeURIComponent(outsideDir)}`, {
      headers: { Host: "localhost" },
    }),
  );
  assert.equal(deniedGet.status, 403);

  const deniedPost = await cwdBrowse.POST(
    new Request("http://localhost/api/cwd/browse", {
      method: "POST",
      headers: { Host: "localhost", "Content-Type": "application/json" },
      body: JSON.stringify({ path: outsideDir, name: "evil" }),
    }),
  );
  assert.equal(deniedPost.status, 403);

  const allowedGet = await cwdBrowse.GET(
    new NextRequest(`http://localhost/api/cwd/browse?path=${encodeURIComponent(allowedDir)}`, {
      headers: { Host: "localhost" },
    }),
  );
  assert.equal(allowedGet.status, 200);
  const body = await allowedGet.json();
  assert.equal(body.path, allowedDir);
  assert.equal(body.parentPath, null);
  assert.deepEqual(body.directories.map((d) => d.name), ["sub"]);

  // Empty path defaults to first existing allowed root (200 OK, not 403)
  const emptyGet = await cwdBrowse.GET(
    new NextRequest("http://localhost/api/cwd/browse", {
      headers: { Host: "localhost" },
    }),
  );
  assert.equal(emptyGet.status, 200);
  const emptyBody = await emptyGet.json();
  assert.equal(typeof emptyBody.path, "string");
  assert.notEqual(emptyBody.path, "");
  assert.ok(Array.isArray(emptyBody.directories));
});

test("cwd/browse returns empty 200 listing when no allowed root exists on disk yet", async (t) => {
  const prevHome = process.env.PORTABLE_DEVSHELL_HOME;
  const prevAllowed = process.env.PI_WEB_ALLOWED_ROOTS;
  const prevAdditional = globalThis.__piAdditionalAllowedRoots;
  const emptyHomeBase = await mkdtemp(path.join(os.tmpdir(), "pi-web-empty-home-"));
  t.after(() => rm(emptyHomeBase, { recursive: true, force: true }));
  try {
    process.env.PORTABLE_DEVSHELL_HOME = path.join(emptyHomeBase, "nonexistent-home");
    delete process.env.PI_WEB_ALLOWED_ROOTS;
    globalThis.__piAdditionalAllowedRoots = new Set();
    delete globalThis.__piAllowedRootsCache;

    const res = await cwdBrowse.GET(
      new NextRequest("http://localhost/api/cwd/browse", {
        headers: { Host: "localhost" },
      }),
    );
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
      path: "",
      parentPath: null,
      directories: [],
    });
  } finally {
    if (prevHome === undefined) delete process.env.PORTABLE_DEVSHELL_HOME;
    else process.env.PORTABLE_DEVSHELL_HOME = prevHome;
    if (prevAllowed === undefined) delete process.env.PI_WEB_ALLOWED_ROOTS;
    else process.env.PI_WEB_ALLOWED_ROOTS = prevAllowed;
    globalThis.__piAdditionalAllowedRoots = prevAdditional;
    delete globalThis.__piAllowedRootsCache;
  }
});

test("file-index/browse validates cwd and resolved target against allowed file roots", async (t) => {
  const base = await realpath(await mkdtemp(path.join(os.tmpdir(), "pi-web-fidx-sec-")));
  t.after(() => rm(base, { recursive: true, force: true }));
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

  // Outside cwd rejected with 403
  const outsideCwdRes = await fileIndexBrowse.GET(
    new NextRequest(
      `http://localhost/api/file-index/browse?cwd=${encodeURIComponent(outsideDir)}&path=./`,
      { headers: { Host: "localhost" } },
    ),
  );
  assert.equal(outsideCwdRes.status, 403);

  // Traversal outside allowed root rejected with 403
  const traversalRes = await fileIndexBrowse.GET(
    new NextRequest(
      `http://localhost/api/file-index/browse?cwd=${encodeURIComponent(allowedDir)}&path=${encodeURIComponent("../outside/")}`,
      { headers: { Host: "localhost" } },
    ),
  );
  assert.equal(traversalRes.status, 403);

  // Symlink escaping allowed root rejected with 403
  const symlinkRes = await fileIndexBrowse.GET(
    new NextRequest(
      `http://localhost/api/file-index/browse?cwd=${encodeURIComponent(allowedDir)}&path=${encodeURIComponent("./escape-link/")}`,
      { headers: { Host: "localhost" } },
    ),
  );
  assert.equal(symlinkRes.status, 403);

  // Valid subdirectory inside allowed root succeeds
  const validRes = await fileIndexBrowse.GET(
    new NextRequest(
      `http://localhost/api/file-index/browse?cwd=${encodeURIComponent(allowedDir)}&path=${encodeURIComponent("./src/")}`,
      { headers: { Host: "localhost" } },
    ),
  );
  assert.equal(validRes.status, 200);
  const validBody = await validRes.json();
  assert.deepEqual(validBody.entries.map((e) => e.path), ["./src/index.ts"]);
});

test("agent/new rejects cwd outside allowed file roots with 403", async (t) => {
  const outside = await realpath(await mkdtemp(path.join(os.tmpdir(), "pi-web-new-outside-")));
  t.after(() => rm(outside, { recursive: true, force: true }));

  const res = await agentNew.POST(
    new Request("http://localhost/api/agent/new", {
      method: "POST",
      headers: { Host: "localhost", "Content-Type": "application/json" },
      body: JSON.stringify({ cwd: outside, type: "ensure_session" }),
    }),
  );
  assert.equal(res.status, 403);
});

test("skills/install rejects flag injection, whitespace, and control characters", async () => {
  for (const badPkg of ["--help", "-e", "foo bar", "pkg\nwhoami", "pkg;rm -rf /"]) {
    const res = await skillsInstall.POST(
      new Request("http://localhost/api/skills/install", {
        method: "POST",
        headers: { Host: "localhost", "Content-Type": "application/json" },
        body: JSON.stringify({ package: badPkg, scope: "global" }),
      }),
    );
    assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(badPkg)}`);
  }
});

test("terminal route returns clean 501 JSON for an allowed cwd", async (t) => {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), "pi-web-term-501-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  allowFileRoot(dir);

  const res = await terminalRoute.POST(
    new Request("http://localhost/api/terminal", {
      method: "POST",
      headers: { Host: "localhost", "Content-Type": "application/json" },
      body: JSON.stringify({ cwd: dir }),
    }),
  );
  assert.equal(res.status, 501);
  const body = await res.json();
  assert.match(body.error, /disabled/i);
});

test("mutating JSON routes reject non-JSON Content-Type with 415", async () => {
  const nonJson = (method) =>
    new Request("http://localhost/api/test", {
      method,
      headers: { Host: "localhost", "Content-Type": "text/plain" },
      body: "{}",
    });
  assert.equal((await workspacesRoute.POST(nonJson("POST"))).status, 415);
  assert.equal(
    (await agentIdRoute.POST(nonJson("POST"), { params: Promise.resolve({ id: "s1" }) })).status,
    415,
  );
  assert.equal((await worktreesRoute.POST(nonJson("POST"))).status, 415);
  assert.equal((await worktreesRoute.DELETE(nonJson("DELETE"))).status, 415);
  assert.equal((await skillsUpdateRoute.POST(nonJson("POST"))).status, 415);
  assert.equal(
    (await sessionsIdRoute.PATCH(nonJson("PATCH"), { params: Promise.resolve({ id: "s1" }) })).status,
    415,
  );
  assert.equal((await terminalRoute.POST(nonJson("POST"))).status, 415);
});
