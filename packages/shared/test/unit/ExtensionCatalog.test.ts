import assert from "node:assert/strict";
import test from "node:test";

import {
    BUILTIN_EXTENSION_IDS,
    DEFAULT_OFFICIAL_RELEASE_REPOSITORY,
    findOfficialExtension,
    findOfficialExtensionById,
    isBuiltinExtensionId,
    normalizeReleaseTag,
    OFFICIAL_EXTENSION_CATALOG,
    officialExtensionBundleAssetUrl,
    officialExtensionRuntimeAssetUrl,
    resolveOfficialReleaseBaseUrl,
    resolveOfficialReleaseTarget,
} from "@portable-devshell/shared";

test("official extension catalog resolves canonical ids and aliases", () => {
    assert.deepEqual(
        OFFICIAL_EXTENSION_CATALOG.map((entry) => entry.id),
        ["agent", "web", "computer", "browser"],
    );
    assert.equal(findOfficialExtension("web")?.id, "web");
    assert.equal(findOfficialExtension("web-research")?.id, "web");
    assert.equal(findOfficialExtension("computer-use")?.id, "computer");
    assert.equal(findOfficialExtension("playwright")?.id, "browser");
    assert.equal(findOfficialExtension("AGENT")?.id, "agent");
    assert.equal(findOfficialExtension("unknown-ext"), undefined);

    // Strict canonical ID lookup never matches aliases or wrong casing.
    assert.equal(findOfficialExtensionById("browser")?.id, "browser");
    assert.equal(findOfficialExtensionById("playwright"), undefined);
    assert.equal(findOfficialExtensionById("web-research"), undefined);
    assert.equal(findOfficialExtensionById("computer-use"), undefined);
    assert.equal(findOfficialExtensionById("WEB"), undefined);
});

test("builtin extension classification matches shipped builtin ids", () => {
    for (const id of BUILTIN_EXTENSION_IDS) {
        assert.equal(isBuiltinExtensionId(id), true, id);
    }
    assert.equal(isBuiltinExtensionId("web"), false);
    assert.equal(isBuiltinExtensionId("computer"), false);
    assert.equal(isBuiltinExtensionId("browser"), false);
    assert.equal(isBuiltinExtensionId("agent"), false);
});

test("official release target and asset URL resolution honor repository, version, and baseUrl overrides", () => {
    assert.equal(resolveOfficialReleaseTarget("linux", "x64"), "linux-x64");
    assert.equal(resolveOfficialReleaseTarget("darwin", "arm64"), "darwin-arm64");
    assert.equal(resolveOfficialReleaseTarget("win32", "x64"), "windows-x64");
    assert.equal(resolveOfficialReleaseTarget("freebsd", "x64"), undefined);

    assert.equal(normalizeReleaseTag("1.4.0"), "v1.4.0");
    assert.equal(normalizeReleaseTag("v1.4.0"), "v1.4.0");
    assert.equal(normalizeReleaseTag("latest"), "latest");

    assert.equal(
        resolveOfficialReleaseBaseUrl({ version: "1.4.0" }),
        `https://github.com/${DEFAULT_OFFICIAL_RELEASE_REPOSITORY}/releases/download/v1.4.0`,
    );
    assert.equal(
        resolveOfficialReleaseBaseUrl({
            repository: "example/fork",
            version: "latest",
        }),
        "https://github.com/example/fork/releases/latest/download",
    );
    assert.equal(
        resolveOfficialReleaseBaseUrl({
            baseUrl: "https://mirror.example.com/releases/v1.4.0/",
            version: "1.4.0",
        }),
        "https://mirror.example.com/releases/v1.4.0",
    );

    const web = findOfficialExtension("web")!;
    assert.deepEqual(
        officialExtensionBundleAssetUrl(web, { version: "1.4.0" }),
        {
            assetName: "portable-devshell-web.dsext",
            checksumUrl:
                `https://github.com/${DEFAULT_OFFICIAL_RELEASE_REPOSITORY}/releases/download/v1.4.0/portable-devshell-web.dsext.sha256`,
            url: `https://github.com/${DEFAULT_OFFICIAL_RELEASE_REPOSITORY}/releases/download/v1.4.0/portable-devshell-web.dsext`,
        },
    );
    assert.deepEqual(
        officialExtensionRuntimeAssetUrl(web, "linux-x64", { version: "1.4.0" }),
        {
            assetName: "portable-devshell-web-runtime-linux-x64.tar.gz",
            checksumUrl:
                `https://github.com/${DEFAULT_OFFICIAL_RELEASE_REPOSITORY}/releases/download/v1.4.0/portable-devshell-web-runtime-linux-x64.tar.gz.sha256`,
            url: `https://github.com/${DEFAULT_OFFICIAL_RELEASE_REPOSITORY}/releases/download/v1.4.0/portable-devshell-web-runtime-linux-x64.tar.gz`,
        },
    );

    const browser = findOfficialExtension("browser")!;
    assert.equal(
        officialExtensionRuntimeAssetUrl(browser, "linux-x64", {
            version: "1.4.0",
        }),
        undefined,
    );
});
