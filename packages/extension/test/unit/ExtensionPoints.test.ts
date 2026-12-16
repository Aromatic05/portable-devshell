import assert from "node:assert/strict";
import test from "node:test";

import { defineExtensionPoint } from "../../src/index.ts";
import { objects as capabilityObjects } from "../../src/domain/capability.ts";
import * as cliApi from "../../src/domain/cli.ts";
import * as codeApi from "../../src/domain/code.ts";
import * as mcpApi from "../../src/domain/mcp.ts";
import * as serviceApi from "../../src/domain/service.ts";
import { provides as serviceProvides } from "../../src/domain/service.ts";
import * as toolcallApi from "../../src/domain/toolcall.ts";
import { review, rewrite } from "../../src/domain/toolcall.ts";
import * as tuiApi from "../../src/domain/tui.ts";
import { pages as tuiPages } from "../../src/domain/tui.ts";
import * as webApi from "../../src/domain/web.ts";
import { applications, pages as webPages } from "../../src/domain/web.ts";

test("domain Extension Point descriptors use stable string identity", () => {
    assert.equal(capabilityObjects.id, "capability.objects");
    assert.equal(applications.id, "web.applications");
    assert.equal(webPages.id, "web.pages");
    assert.equal(tuiPages.id, "tui.pages");
    assert.equal(review.id, "toolcall.review");
    assert.equal(rewrite.id, "toolcall.rewrite");
    assert.equal(serviceProvides.id, "services.provides");
    assert.notEqual(
        capabilityObjects,
        defineExtensionPoint("capability.objects"),
    );
    assert.equal(
        defineExtensionPoint("capability.objects").id,
        capabilityObjects.id,
    );
    assert.notEqual(review, rewrite);
});

test("domain leaf runtime exports contain only author-facing point descriptors", () => {
    assert.deepEqual(Object.keys(cliApi).sort(), ["resolveCliInstance"]);
    assert.deepEqual(Object.keys(codeApi), []);
    assert.deepEqual(Object.keys(mcpApi), []);
    assert.deepEqual(Object.keys(serviceApi), ["provides"]);
    assert.deepEqual(Object.keys(toolcallApi), ["review", "rewrite"]);
    assert.deepEqual(Object.keys(tuiApi), ["pages"]);
    assert.deepEqual(Object.keys(webApi), ["applications", "pages"]);
});
