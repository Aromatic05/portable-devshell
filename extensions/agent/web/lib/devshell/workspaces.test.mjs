import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  getDefaultDevshellCliFallbackPath,
  listDevshellInstances,
} from "./workspaces.ts";

function withEnv(t, overrides) {
  const previous = new Map();
  for (const [key, value] of Object.entries(overrides)) {
    previous.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  t.after(() => {
    for (const [key, value] of previous.entries()) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

async function createStubCli(filePath, instancePrefix) {
  await mkdir(path.dirname(filePath), { recursive: true });
  const script = [
    "#!/bin/sh",
    `printf '[{"name":"%s","provider":"%s","enabled":true,"snapshot":{"ready":true,"connected":true,"platform":"linux"}}]\\n' "${instancePrefix}" "$PORTABLE_DEVSHELL_HOME"`,
  ].join("\n");
  await writeFile(filePath, `${script}\n`, "utf8");
  await chmod(filePath, 0o755);
}

test("getDefaultDevshellCliFallbackPath resolves unix and windows locations", () => {
  assert.equal(
    getDefaultDevshellCliFallbackPath("linux", { HOME: "/home/alice" }),
    path.join("/home/alice", ".local", "bin", "devshell"),
  );
  assert.equal(
    getDefaultDevshellCliFallbackPath("darwin", { HOME: "/Users/alice" }),
    path.join("/Users/alice", ".local", "bin", "devshell"),
  );
  assert.equal(
    getDefaultDevshellCliFallbackPath("win32", { USERPROFILE: "C:\\Users\\alice" }),
    "C:\\Users\\alice\\.local\\bin\\devshell.cmd",
  );
});

test("listDevshellInstances prefers DEVSHELL_CLI_BIN and preserves PORTABLE_DEVSHELL_HOME", { skip: process.platform === "win32" }, async (t) => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "pi-web-devshell-cli-"));
  t.after(() => rm(tempRoot, { recursive: true, force: true }));

  const customBin = path.join(tempRoot, "custom-devshell");
  const customHome = path.join(tempRoot, "devshell-home");
  await createStubCli(customBin, "from-env-bin");

  withEnv(t, {
    DEVSHELL_CLI_BIN: customBin,
    PORTABLE_DEVSHELL_HOME: customHome,
    PATH: path.join(tempRoot, "empty-path"),
  });

  const instances = await listDevshellInstances();
  assert.deepEqual(instances, [
    {
      name: "from-env-bin",
      provider: customHome,
      enabled: true,
      ready: true,
      connected: true,
      platform: "linux",
    },
  ]);
});

test("listDevshellInstances falls back to ~/.local/bin/devshell on ENOENT and preserves PORTABLE_DEVSHELL_HOME", { skip: process.platform === "win32" }, async (t) => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "pi-web-devshell-fallback-"));
  t.after(() => rm(tempRoot, { recursive: true, force: true }));

  const fakeHome = path.join(tempRoot, "home");
  const fallbackBin = path.join(fakeHome, ".local", "bin", "devshell");
  const emptyPath = path.join(tempRoot, "empty-path");
  const customDevshellHome = path.join(tempRoot, "portable-home");
  await mkdir(emptyPath, { recursive: true });
  await createStubCli(fallbackBin, "from-fallback");

  withEnv(t, {
    DEVSHELL_CLI_BIN: undefined,
    HOME: fakeHome,
    PATH: emptyPath,
    PORTABLE_DEVSHELL_HOME: customDevshellHome,
  });

  const instances = await listDevshellInstances();
  assert.deepEqual(instances, [
    {
      name: "from-fallback",
      provider: customDevshellHome,
      enabled: true,
      ready: true,
      connected: true,
      platform: "linux",
    },
  ]);
});

test("listDevshellInstances does not fall back when DEVSHELL_CLI_BIN is explicitly set to a missing path", { skip: process.platform === "win32" }, async (t) => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "pi-web-devshell-missing-"));
  t.after(() => rm(tempRoot, { recursive: true, force: true }));

  const fakeHome = path.join(tempRoot, "home");
  await createStubCli(path.join(fakeHome, ".local", "bin", "devshell"), "should-not-run");

  withEnv(t, {
    DEVSHELL_CLI_BIN: path.join(tempRoot, "nonexistent-devshell"),
    HOME: fakeHome,
    PATH: tempRoot,
  });

  const instances = await listDevshellInstances();
  assert.deepEqual(instances, []);
});

test("listDevshellInstances returns empty list when neither PATH devshell nor fallback exists", { skip: process.platform === "win32" }, async (t) => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "pi-web-devshell-none-"));
  t.after(() => rm(tempRoot, { recursive: true, force: true }));

  const emptyPath = path.join(tempRoot, "empty-path");
  await mkdir(emptyPath, { recursive: true });

  withEnv(t, {
    DEVSHELL_CLI_BIN: undefined,
    HOME: path.join(tempRoot, "empty-home"),
    PATH: emptyPath,
  });

  const instances = await listDevshellInstances();
  assert.deepEqual(instances, []);
});
