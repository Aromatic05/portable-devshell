import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";

import { createTestTempDirectory } from "../test/TestTempDirectory.mjs";
import {
    assertReleaseAbsent,
    expectedReleaseAssetNames,
    publishRelease,
    verifyReleaseAssets,
} from "./publish-release.mjs";

test("release preflight permits a missing tag and rejects an already published tag", async () => {
    const requests = [];
    await assertReleaseAbsent({
        repository: "owner/project",
        tag: "v1.2.3",
        token: "test-token",
        async fetchImpl(url, options) {
            requests.push({ options, url });
            return { ok: false, status: 404 };
        },
    });
    assert.equal(requests.length, 1);
    assert.match(
        requests[0].url,
        /\/owner\/project\/releases\/tags\/v1\.2\.3$/u,
    );
    assert.equal(
        requests[0].options.headers.Authorization,
        "Bearer test-token",
    );

    await assert.rejects(
        assertReleaseAbsent({
            repository: "owner/project",
            tag: "v1.2.3",
            token: "test-token",
            async fetchImpl() {
                return { ok: true, status: 200 };
            },
        }),
        /already exists; rebuilding published assets is forbidden/u,
    );
});

test("release preflight fails closed when GitHub cannot determine tag publication state", async () => {
    await assert.rejects(
        assertReleaseAbsent({
            repository: "owner/project",
            tag: "v1.2.3",
            token: "test-token",
            async fetchImpl() {
                return { ok: false, status: 503 };
            },
        }),
        /lookup failed for v1\.2\.3 with HTTP 503/u,
    );
});

test("Core release assets include the platform-neutral Agent Extension and no Provider artifacts", () => {
    const names = expectedReleaseAssetNames();
    for (const target of [
        "linux-x64",
        "linux-arm64",
        "darwin-x64",
        "darwin-arm64",
        "windows-x64",
        "windows-arm64",
    ]) {
        const application = `portable-devshell-app-${target}.tar.gz`;
        const computerRuntime = `portable-devshell-computer-runtime-${target}.tar.gz`;
        const webRuntime = `portable-devshell-web-runtime-${target}.tar.gz`;
        const worker = target.startsWith("windows-")
            ? `devshell-worker-${target}.exe`
            : `devshell-worker-${target}`;
        assert.equal(names.includes(application), true, application);
        assert.equal(
            names.includes(`${application}.sha256`),
            true,
            `${application}.sha256`,
        );
        assert.equal(names.includes(computerRuntime), true, computerRuntime);
        assert.equal(
            names.includes(`${computerRuntime}.sha256`),
            true,
            `${computerRuntime}.sha256`,
        );
        assert.equal(names.includes(webRuntime), true, webRuntime);
        assert.equal(
            names.includes(`${webRuntime}.sha256`),
            true,
            `${webRuntime}.sha256`,
        );
        assert.equal(names.includes(worker), true, worker);
        assert.equal(names.includes(`${worker}.sha256`), true, `${worker}.sha256`);
    }
    for (const target of ["android-x64", "android-arm64"]) {
        const worker = `devshell-worker-${target}`;
        assert.equal(names.includes(worker), true, worker);
        assert.equal(names.includes(`${worker}.sha256`), true, `${worker}.sha256`);
        const apk = `portable-devshell-${target}.apk`;
        assert.equal(names.includes(apk), true, apk);
        assert.equal(names.includes(`${apk}.sha256`), true, `${apk}.sha256`);
    }
    assert.equal(names.includes("portable-devshell-android.apk"), false);
    for (const extensionAsset of [
        "portable-devshell-agent.dsext",
        "portable-devshell-browser.dsext",
        "portable-devshell-computer.dsext",
        "portable-devshell-web.dsext",
    ]) {
        assert.equal(names.includes(extensionAsset), true, extensionAsset);
        assert.equal(
            names.includes(`${extensionAsset}.sha256`),
            true,
            `${extensionAsset}.sha256`,
        );
    }
    assert.equal(names.some((name) => name.endsWith(".dsprovider")), false);
});

async function createReleaseAssets() {
    const root = await createTestTempDirectory("publish-release");
    const directory = resolve(root, "assets");
    await mkdir(directory, { recursive: true });
    for (const name of expectedReleaseAssetNames().filter(
        (candidate) => !candidate.endsWith(".sha256"),
    )) {
        const content = Buffer.from(`release asset ${name}\n`, "utf8");
        await writeFile(resolve(directory, name), content);
        const sha256 = createHash("sha256").update(content).digest("hex");
        await writeFile(
            resolve(directory, `${name}.sha256`),
            `${sha256}  ${name}\n`,
            "utf8",
        );
    }
    return { directory, root };
}

test("release asset validation rejects bytes that do not match the published checksum", async () => {
    const fixture = await createReleaseAssets();
    try {
        const asset = resolve(
            fixture.directory,
            "portable-devshell-app-linux-x64.tar.gz",
        );
        await writeFile(
            asset,
            `${await readFile(asset, "utf8")}corrupted`,
            "utf8",
        );
        await assert.rejects(
            verifyReleaseAssets(fixture.directory),
            /release checksum mismatch for portable-devshell-app-linux-x64\.tar\.gz/u,
        );
    } finally {
        await rm(fixture.root, { force: true, recursive: true });
    }
});

test("publishing creates one immutable release and has no upload or clobber fallback", async () => {
    const fixture = await createReleaseAssets();
    const calls = [];
    try {
        await publishRelease({
            assetDirectory: fixture.directory,
            tag: "v1.2.3",
            runCommand(command, args) {
                calls.push({ args, command });
                return { status: 0, stderr: "", stdout: "" };
            },
        });
        assert.equal(calls.length, 1);
        assert.equal(calls[0].command, "gh");
        assert.deepEqual(calls[0].args.slice(0, 3), [
            "release",
            "create",
            "v1.2.3",
        ]);
        assert.equal(calls[0].args.includes("upload"), false);
        assert.equal(calls[0].args.includes("--clobber"), false);
        assert.equal(calls[0].args.includes("--verify-tag"), true);
        assert.equal(calls[0].args.includes("--prerelease"), false);
        assert.equal(calls[0].args.includes("--notes"), false);
    } finally {
        await rm(fixture.root, { force: true, recursive: true });
    }
});

test("publishing marks alpha releases as prereleases rather than stable latest", async () => {
    const fixture = await createReleaseAssets();
    const calls = [];
    try {
        await publishRelease({
            assetDirectory: fixture.directory,
            tag: "v1.0.0-alpha.0",
            runCommand(command, args) {
                calls.push({ command, args });
                return { status: 0, stderr: "", stdout: "" };
            },
        });
        assert.equal(calls.length, 1);
        assert.equal(calls[0].command, "gh");
        assert.equal(calls[0].args.includes("--prerelease"), true);
        assert.equal(calls[0].args.includes("--verify-tag"), true);
    } finally {
        await rm(fixture.root, { force: true, recursive: true });
    }
});

test("publishing prepends curated migration notes before generated release notes", async () => {
    const fixture = await createReleaseAssets();
    const calls = [];
    try {
        await publishRelease({
            assetDirectory: fixture.directory,
            notes: "Breaking changes\n\nRead the migration guide.",
            tag: "v1.2.3",
            runCommand(command, args) {
                calls.push({ args, command });
                return { status: 0, stderr: "", stdout: "" };
            },
        });
        assert.equal(calls.length, 1);
        const notesIndex = calls[0].args.indexOf("--notes");
        assert.notEqual(notesIndex, -1);
        assert.equal(
            calls[0].args[notesIndex + 1],
            "Breaking changes\n\nRead the migration guide.",
        );
        assert.equal(calls[0].args.includes("--generate-notes"), true);
    } finally {
        await rm(fixture.root, { force: true, recursive: true });
    }
});

test("an existing release or any other gh failure stops publishing without a mutation fallback", async () => {
    const fixture = await createReleaseAssets();
    let calls = 0;
    try {
        await assert.rejects(
            publishRelease({
                assetDirectory: fixture.directory,
                tag: "v1.2.3",
                runCommand() {
                    calls += 1;
                    return {
                        status: 1,
                        stderr: "release already exists",
                        stdout: "",
                    };
                },
            }),
            /GitHub Release creation failed for v1\.2\.3/u,
        );
        assert.equal(calls, 1);
    } finally {
        await rm(fixture.root, { force: true, recursive: true });
    }
});
