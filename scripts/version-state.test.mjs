import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createTestTempDirectory } from "../test/TestTempDirectory.mjs";
import { compareVersions, parseVersion } from "./version-state.mjs";

const script = fileURLToPath(new URL("./version-state.mjs", import.meta.url));

const fixtureCrates = [
    "devshell-worker",
    "devshell-worker-core",
    "devshell-webrtc",
    "devshell-transport",
    "devshell-tools",
    "devshell-android-container",
];

function renderCargoLock(versionsByCrate) {
    return `${fixtureCrates
        .map((name) => `[[package]]\nname = "${name}"\nversion = "${versionsByCrate[name]}"`)
        .join("\n\n")}\n`;
}

async function createRepository(version, releaseTag) {
    const root = await createTestTempDirectory("version");
    for (const crate of fixtureCrates) {
        await mkdir(join(root, "crates", crate), { recursive: true });
    }
    await mkdir(join(root, "scripts"), { recursive: true });
    await writeFile(
        join(root, "package.json"),
        `${JSON.stringify({ name: "portable-devshell", version }, null, 4)}\n`,
    );
    for (const crate of fixtureCrates) {
        await writeFile(
            join(root, "crates", crate, "Cargo.toml"),
            `[package]\nname = "${crate}"\nversion = "${version}"\nedition = "2024"\n`,
        );
    }
    await writeFile(
        join(root, "Cargo.lock"),
        renderCargoLock(Object.fromEntries(fixtureCrates.map((crate) => [crate, version]))),
    );
    await writeFile(
        join(root, "scripts/install-local.test.mjs"),
        `const CURRENT_DEVELOPMENT_VERSION = "${version}"; // version-state:current-development\n`,
    );
    execFileSync("git", ["init", "-q"], { cwd: root });
    const hooksPath = join(root, ".git-hooks-empty");
    await mkdir(hooksPath);
    execFileSync("git", ["config", "core.hooksPath", hooksPath], { cwd: root });
    execFileSync("git", ["config", "user.email", "version-test@example.invalid"], { cwd: root });
    execFileSync("git", ["config", "user.name", "Version Test"], { cwd: root });
    execFileSync("git", ["add", "."], { cwd: root });
    execFileSync("git", ["commit", "-qm", "fixture"], { cwd: root });
    if (releaseTag !== undefined) execFileSync("git", ["tag", releaseTag], { cwd: root });
    return root;
}

function run(root, ...args) {
    return spawnSync(process.execPath, [script, ...args, "--root", root], {
        encoding: "utf8",
    });
}

test("development version must be newer than the latest release tag", async () => {
    const root = await createRepository("0.4.2", "v0.4.1");
    try {
        assert.equal(run(root, "check-development").status, 0);
        const stale = await createRepository("0.4.1", "v0.4.1");
        try {
            const result = run(stale, "check-development");
            assert.equal(result.status, 1);
        } finally {
            await rm(stale, { force: true, recursive: true });
        }
    } finally {
        await rm(root, { force: true, recursive: true });
    }
});

test("set keeps app and all workspace crate versions synchronized", async () => {
    const root = await createRepository("0.4.2", "v0.4.1");
    try {
        assert.equal(run(root, "set", "0.4.3").status, 0);
        assert.equal(
            JSON.parse(await readFile(join(root, "package.json"), "utf8")).version,
            "0.4.3",
        );
        const lockText = await readFile(join(root, "Cargo.lock"), "utf8");
        for (const crate of fixtureCrates) {
            assert.match(
                await readFile(join(root, "crates", crate, "Cargo.toml"), "utf8"),
                /version = "0\.4\.3"/u,
            );
            assert.match(
                lockText,
                new RegExp(`\\[\\[package\\]\\]\\nname = "${crate}"\\nversion = "0\\.4\\.3"`, "u"),
            );
        }
        assert.match(
            await readFile(join(root, "scripts/install-local.test.mjs"), "utf8"),
            /CURRENT_DEVELOPMENT_VERSION = "0\.4\.3"/u,
        );
    } finally {
        await rm(root, { force: true, recursive: true });
    }
});

test("version checks detect drift in workspace crate manifests or Cargo.lock", async () => {
    const root = await createRepository("0.4.2", "v0.4.1");
    try {
        await writeFile(
            join(root, "crates/devshell-android-container/Cargo.toml"),
            `[package]\nname = "devshell-android-container"\nversion = "0.4.1"\nedition = "2024"\n`,
            "utf8",
        );
        const manifestDrift = run(root, "check-development");
        assert.equal(manifestDrift.status, 1);
        assert.match(manifestDrift.stderr, /androidContainerManifest=0\.4\.1/u);
        assert.equal(run(root, "check-release", "v0.4.2").status, 1);

        await writeFile(
            join(root, "crates/devshell-android-container/Cargo.toml"),
            `[package]\nname = "devshell-android-container"\nversion = "0.4.2"\nedition = "2024"\n`,
            "utf8",
        );
        await writeFile(
            join(root, "crates/devshell-tools/Cargo.toml"),
            `[package]\nname = "devshell-tools"\nversion = "0.4.1"\nedition = "2024"\n`,
            "utf8",
        );
        const toolsDrift = run(root, "check-development");
        assert.equal(toolsDrift.status, 1);
        assert.match(toolsDrift.stderr, /toolsManifest=0\.4\.1/u);

        await writeFile(
            join(root, "crates/devshell-tools/Cargo.toml"),
            `[package]\nname = "devshell-tools"\nversion = "0.4.2"\nedition = "2024"\n`,
            "utf8",
        );
        await writeFile(
            join(root, "Cargo.lock"),
            renderCargoLock({
                "devshell-worker": "0.4.2",
                "devshell-worker-core": "0.4.2",
                "devshell-webrtc": "0.4.2",
                "devshell-transport": "0.4.2",
                "devshell-tools": "0.4.2",
                "devshell-android-container": "0.4.1",
            }),
            "utf8",
        );
        const lockDrift = run(root, "check-development");
        assert.equal(lockDrift.status, 1);
        assert.match(lockDrift.stderr, /androidContainerLock=0\.4\.1/u);
    } finally {
        await rm(root, { force: true, recursive: true });
    }
});

test("version checks accept a CRLF Cargo lockfile", async () => {
    const root = await createRepository("0.4.2", "v0.4.1");
    try {
        const lockPath = join(root, "Cargo.lock");
        await writeFile(
            lockPath,
            (await readFile(lockPath, "utf8")).replaceAll("\n", "\r\n"),
            "utf8",
        );
        assert.equal(run(root, "check-development").status, 0);
    } finally {
        await rm(root, { force: true, recursive: true });
    }
});

test("release check requires an exact tag and post-release advance bumps one minor", async () => {
    const root = await createRepository("0.4.2", "v0.4.1");
    try {
        assert.equal(run(root, "check-release", "v0.4.2").status, 0);
        assert.equal(run(root, "check-release", "v0.4.3").status, 1);
        assert.equal(run(root, "advance-after-release", "v0.4.2").status, 0);
        assert.equal(
            JSON.parse(await readFile(resolve(root, "package.json"), "utf8")).version,
            "0.5.0",
        );
        assert.match(
            await readFile(join(root, "crates/devshell-android-container/Cargo.toml"), "utf8"),
            /version = "0\.5\.0"/u,
        );
        assert.match(
            await readFile(join(root, "Cargo.lock"), "utf8"),
            /\[\[package\]\]\nname = "devshell-android-container"\nversion = "0\.5\.0"/u,
        );
        assert.equal(run(root, "advance-after-release", "v0.4.2").status, 0);
        assert.equal(
            JSON.parse(await readFile(resolve(root, "package.json"), "utf8")).version,
            "0.5.0",
        );
    } finally {
        await rm(root, { force: true, recursive: true });
    }
});

test("prerelease ordering follows SemVer precedence without treating alpha as stable", () => {
    const ordered = [
        "0.7.10",
        "1.0.0-alpha",
        "1.0.0-alpha.1",
        "1.0.0-alpha.2",
        "1.0.0-alpha.10",
        "1.0.0-beta",
        "1.0.0-rc.1",
        "1.0.0",
    ];
    for (let index = 1; index < ordered.length; index += 1) {
        assert.equal(compareVersions(ordered[index - 1], ordered[index]), -1);
        assert.equal(compareVersions(ordered[index], ordered[index - 1]), 1);
    }
    assert.equal(compareVersions("1.0.0-alpha.1", "1.0.0-alpha.1"), 0);
    for (const invalid of [
        "v1.0.0-alpha",
        "1.0.0-alpha.01",
        "1.0.0-",
        "1.0.0+meta",
        "1.0.0-alpha..2",
    ]) {
        assert.throws(() => parseVersion(invalid));
    }
});

test("prerelease release advances its own numeric identifier without skipping to stable", async () => {
    const root = await createRepository("1.0.0-alpha.0", "v0.7.8");
    try {
        assert.equal(run(root, "check-development").status, 0);
        assert.equal(run(root, "check-release", "v1.0.0-alpha.0").status, 0);
        assert.equal(run(root, "check-release", "v1.0.0").status, 1);
        assert.equal(run(root, "advance-after-release", "v1.0.0-alpha.0").status, 0);
        assert.equal(
            JSON.parse(await readFile(join(root, "package.json"), "utf8")).version,
            "1.0.0-alpha.1",
        );
        assert.equal(run(root, "check-development").status, 0);
        assert.equal(run(root, "advance-after-release", "v1.0.0-alpha.0").status, 0);
        assert.equal(
            JSON.parse(await readFile(join(root, "package.json"), "utf8")).version,
            "1.0.0-alpha.1",
        );
    } finally {
        await rm(root, { force: true, recursive: true });
    }
});

test("maintenance branch advances patch versions and checks against same minor line", async () => {
    const root = await createRepository("1.1.1", "v1.1.0");
    try {
        assert.equal(run(root, "advance-after-release", "v1.1.1", "--patch").status, 0);
        assert.equal(
            JSON.parse(await readFile(join(root, "package.json"), "utf8")).version,
            "1.1.2",
        );
        assert.equal(run(root, "check-development").status, 0);
    } finally {
        await rm(root, { force: true, recursive: true });
    }
});
