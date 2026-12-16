import assert from "node:assert/strict";
import test from "node:test";

import { defineExtensionPoint } from "../../src/index.ts";
import { objects as capabilityObjects } from "../../src/domain/capability.ts";
import * as cliApi from "../../src/domain/cli.ts";
import { modelCommands, nativeCommands } from "../../src/domain/cli.ts";
import * as codeApi from "../../src/domain/code.ts";
import { objects as codeObjects, projectCodeObjectToCli } from "../../src/domain/code.ts";
import * as serviceApi from "../../src/domain/service.ts";
import { provides as serviceProvides } from "../../src/domain/service.ts";
import * as toolcallApi from "../../src/domain/toolcall.ts";
import { review, rewrite } from "../../src/domain/toolcall.ts";
import * as tuiApi from "../../src/domain/tui.ts";
import { pages as tuiPages } from "../../src/domain/tui.ts";
import * as webApi from "../../src/domain/web.ts";
import { applications, pages as webPages } from "../../src/domain/web.ts";

test("domain Extension Point descriptors use stable string identity", () => {
    assert.equal(nativeCommands.id, "cli.native-commands");
    assert.equal(modelCommands.id, "cli.model-commands");
    assert.equal(codeObjects.id, "code.objects");
    assert.equal(capabilityObjects.id, "capability.objects");
    assert.equal(applications.id, "web.applications");
    assert.equal(webPages.id, "web.pages");
    assert.equal(tuiPages.id, "tui.pages");
    assert.equal(review.id, "toolcall.review");
    assert.equal(rewrite.id, "toolcall.rewrite");
    assert.equal(serviceProvides.id, "services.provides");
    assert.notEqual(
        nativeCommands,
        defineExtensionPoint("cli.native-commands"),
    );
    assert.equal(
        defineExtensionPoint("cli.native-commands").id,
        nativeCommands.id,
    );
    assert.notEqual(nativeCommands, modelCommands);
});

test("domain leaf runtime exports contain only author-facing point descriptors", () => {
    assert.deepEqual(Object.keys(cliApi).sort(), [
        "extractGnuOptions",
        "modelCommands",
        "nativeCommands",
        "parseGnuArgs",
        "resolveCliInstance",
    ]);
    assert.deepEqual(Object.keys(serviceApi), ["provides"]);
    assert.deepEqual(Object.keys(toolcallApi), ["review", "rewrite"]);
    assert.deepEqual(Object.keys(tuiApi), ["pages"]);
    assert.deepEqual(Object.keys(webApi), ["applications", "pages"]);
    assert.deepEqual(Object.keys(codeApi).sort(), ["objects", "projectCodeObjectToCli"]);
    assert.equal(typeof projectCodeObjectToCli, "function");
});
