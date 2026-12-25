import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { versionManagedFiles } from "./version-state.mjs";

const releaseWorkflowPath = fileURLToPath(
    new URL("../.github/workflows/release.yml", import.meta.url),
);

async function readReleaseWorkflow() {
    return (await readFile(releaseWorkflowPath, "utf8")).replaceAll("\r\n", "\n");
}

test("release asset jobs install the frozen dependency graph before building", async () => {
    const workflow = await readReleaseWorkflow();
    const buildStart = workflow.indexOf("    build-worker:\n");
    const publishStart = workflow.indexOf("    publish:\n", buildStart);
    assert.ok(buildStart >= 0 && publishStart > buildStart, "release build-worker job must exist");
    const buildJob = workflow.slice(buildStart, publishStart);
    const install = buildJob.indexOf("pnpm install --frozen-lockfile");
    const build = buildJob.indexOf("pnpm build");
    assert.ok(
        install >= 0,
        "release build-worker must install dependencies from the frozen lockfile",
    );
    assert.ok(build > install, "release build-worker must install dependencies before pnpm build");
});

test("release matrix publishes platform-neutral official Extensions, web runtimes, and no Provider artifacts", async () => {
    const workflow = await readReleaseWorkflow();
    const buildStart = workflow.indexOf("    build-worker:\n");
    const publishStart = workflow.indexOf("    publish:\n", buildStart);
    const buildJob = workflow.slice(buildStart, publishStart);
    assert.match(
        buildJob,
        /pnpm package:web-runtime -- --target "\$\{\{ matrix\.target \}\}" --output-dir \.\/release-assets/u,
    );
    assert.match(
        buildJob,
        /if: matrix\.target == 'linux-x64'[\s\S]*?pnpm package:agent -- --output-dir \.\/release-assets[\s\S]*?pnpm package:extensions -- --extension all --no-build --output-dir \.\/release-assets/u,
    );
    assert.doesNotMatch(buildJob, /\.dsprovider/u);
});

test("release Windows x64 job runs installer contracts and the real release smoke", async () => {
    const workflow = await readReleaseWorkflow();
    const buildStart = workflow.indexOf("    build-worker:\n");
    const publishStart = workflow.indexOf("    publish:\n", buildStart);
    const buildJob = workflow.slice(buildStart, publishStart);
    assert.match(
        buildJob,
        /if: matrix\.target == 'windows-x64'[\s\S]*?node --test \.\/scripts\/install-release\.test\.mjs/u,
    );
    assert.match(
        buildJob,
        /if: matrix\.target == 'windows-x64'[\s\S]*?node \.\/scripts\/smoke-install-release-windows\.mjs \.\/release-assets\/portable-devshell-app-windows-x64\.tar\.gz/u,
    );
});

test("release verifies the tagged commit belongs to the default branch before asset jobs", async () => {
    const workflow = await readReleaseWorkflow();
    const verifyStart = workflow.indexOf("    verify-development-ci:\n");
    const buildStart = workflow.indexOf("    build-worker:\n", verifyStart);
    assert.ok(
        verifyStart >= 0 && buildStart > verifyStart,
        "release verification job must precede asset jobs",
    );
    const verifyJob = workflow.slice(verifyStart, buildStart);
    assert.match(verifyJob, /fetch-depth: 0/u);
    assert.match(
        verifyJob,
        /git merge-base --is-ancestor "\$GITHUB_SHA" "origin\/\$DEFAULT_BRANCH"/u,
    );
});

test("release build-worker runs cross-platform packaging commands in separate fail-fast steps", async () => {
    const workflow = await readReleaseWorkflow();
    const buildStart = workflow.indexOf("    build-worker:\n");
    const publishStart = workflow.indexOf("    publish:\n", buildStart);
    assert.ok(buildStart >= 0 && publishStart > buildStart, "release build-worker job must exist");
    const buildJob = workflow.slice(buildStart, publishStart);
    for (const command of [
        'pnpm build:worker "${{ matrix.target }}" --output-dir ./release-assets',
        'pnpm package:app -- --target "${{ matrix.target }}" --output-dir ./release-assets',
        'pnpm package:computer-runtime -- --target "${{ matrix.target }}" --output-dir ./release-assets',
        'pnpm package:web-runtime -- --target "${{ matrix.target }}" --output-dir ./release-assets',
    ]) {
        assert.ok(
            buildJob.includes(`run: ${command}\n`),
            `release build-worker must run ${command} as a standalone step so Windows pwsh fails fast`,
        );
    }
});

test("release automation writes a scoped conventional version bump commit for all version-managed files", async () => {
    const workflow = await readReleaseWorkflow();
    const bumpStart = workflow.indexOf("    bump-next-development-version:\n");
    assert.ok(bumpStart > 0, "release workflow must include bump-next-development-version");
    const bumpJob = workflow.slice(bumpStart);
    const arrayMatch = /VERSION_FILES=\(([\s\S]*?)\)/u.exec(bumpJob);
    assert.ok(arrayMatch !== null, "bump-next-development-version must define VERSION_FILES");
    const workflowFiles = arrayMatch[1].trim().split(/\s+/u).filter(Boolean);
    assert.deepEqual(
        workflowFiles,
        versionManagedFiles,
        "release workflow VERSION_FILES must stay synchronized with scripts/version-state.mjs",
    );
    assert.match(bumpJob, /git diff --quiet -- "\$\{VERSION_FILES\[@\]\}"/u);
    assert.match(bumpJob, /git add "\$\{VERSION_FILES\[@\]\}"/u);
    assert.match(bumpJob, /git commit -m "chore\(release\): bump version to \$next_version"/u);
});

test("release publish hashes installer scripts using bare filenames inside release-assets", async () => {
    const workflow = await readReleaseWorkflow();
    const publishStart = workflow.indexOf("    publish:\n");
    const bumpStart = workflow.indexOf("    bump-next-development-version:\n", publishStart);
    assert.ok(
        publishStart > 0 && bumpStart > publishStart,
        "release workflow must include publish before bump-next-development-version",
    );
    const publishJob = workflow.slice(publishStart, bumpStart);
    assert.match(
        publishJob,
        /\(cd \.\/release-assets && sha256sum install-release\.sh > install-release\.sh\.sha256\)/u,
    );
    assert.match(
        publishJob,
        /\(cd \.\/release-assets && sha256sum install-release\.ps1 > install-release\.ps1\.sha256\)/u,
    );
    assert.doesNotMatch(publishJob, /sha256sum \.\/release-assets\/install-release\.(?:sh|ps1)/u);
});

test("release workflow builds Android workers, verifies 16KB ELF alignment, and publishes split APKs", async () => {
    const workflow = await readReleaseWorkflow();
    const androidWorkerStart = workflow.indexOf("    build-android-worker:\n");
    const androidAppStart = workflow.indexOf("    build-android-app:\n");
    const publishStart = workflow.indexOf("    publish:\n");
    assert.ok(
        androidWorkerStart > 0 &&
            androidAppStart > androidWorkerStart &&
            publishStart > androidAppStart,
        "release workflow must include build-android-worker and build-android-app before publish",
    );
    const androidWorkerJob = workflow.slice(androidWorkerStart, androidAppStart);
    assert.match(androidWorkerJob, /target: android-arm64/u);
    assert.match(androidWorkerJob, /target: android-x64/u);
    assert.match(androidWorkerJob, /--verify-elf/u);

    const androidAppJob = workflow.slice(androidAppStart, publishStart);
    assert.match(androidAppJob, /pnpm build:android-container android-arm64 --verify-elf/u);
    assert.match(androidAppJob, /pnpm build:android-container android-x64 --verify-elf/u);
    assert.match(androidAppJob, /pattern: release-assets-@\(linux\|android\)-@\(arm64\|x64\)/u);
    assert.match(androidAppJob, /-PnativeAssetsDir="\$PWD\/native-assets"/u);
    assert.match(
        androidAppJob,
        /testArm64DebugUnitTest testX64DebugUnitTest lintArm64Debug lintX64Debug assembleRelease/u,
    );
    assert.match(
        androidAppJob,
        /bash \.\/scripts\/package-android-apks\.sh release \.\/release-assets/u,
    );

    const publishJob = workflow.slice(publishStart);
    assert.match(publishJob, /- build-android-worker/u);
    assert.match(publishJob, /- build-android-app/u);
});
