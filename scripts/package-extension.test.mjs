import assert from "node:assert/strict";
import { readFile, rm, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { createTestTempDirectory } from "../test/TestTempDirectory.mjs";
import { packageOfficialExtensions } from "./package-extension.mjs";
import { sha256File } from "./sha256-file.mjs";

const repoRoot = fileURLToPath(new URL("../", import.meta.url));

test("packageOfficialExtensions archives browser, computer, and web .dsext bundles with checksums", async () => {
    const tempRoot = await createTestTempDirectory("package-extension");
    const outputDir = join(tempRoot, "release-assets");
    const extractDir = join(tempRoot, "extracted-browser");
    try {
        const results = await packageOfficialExtensions({
            extension: "all",
            outputDirectory: outputDir,
            skipBuild: false,
        });
        assert.deepEqual(
            results.map((item) => item.id).sort(),
            ["browser", "computer", "web"],
        );
        for (const item of results) {
            const actualSha = await sha256File(item.extensionAsset);
            const recorded = (await readFile(item.checksumPath, "utf8"))
                .trim()
                .split(/\s+/u)[0];
            assert.equal(actualSha, recorded, item.id);
        }

        const browserResult = results.find((item) => item.id === "browser");
        assert.ok(browserResult !== undefined);
        const archiveModule = await import(
            pathToFileURL(
                resolve(repoRoot, "packages/control/dist/artifact/Archive.js"),
            ).href
        );
        await archiveModule.extractArtifactDirectoryArchive(
            browserResult.extensionAsset,
            extractDir,
        );
        const runtimeManifest = JSON.parse(
            await readFile(join(extractDir, "runtime", "manifest.json"), "utf8"),
        );
        assert.ok(typeof runtimeManifest.playwrightCliVersion === "string");
        assert.ok(typeof runtimeManifest.playwrightCoreVersion === "string");
        for (const file of runtimeManifest.helperFiles) {
            const meta = await stat(join(extractDir, "runtime", file));
            assert.equal(meta.isFile(), true, file);
        }
        assert.equal(
            (await stat(join(extractDir, "Wire.js"))).isFile(),
            true,
        );
    } finally {
        await rm(tempRoot, { force: true, recursive: true });
    }
});
