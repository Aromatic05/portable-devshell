import assert from "node:assert/strict";
import test from "node:test";
import { normalizeConfigDraft, toConfigView, type JsonValue } from "@portable-devshell/shared";
import { TuiTestDomains } from "../../support/DomainHarness.ts";
import { TuiAppStore } from "../../../src/state/store/App.ts";
import { readConfigInstance } from "../../../src/view/page/Support.ts";
import { buildConfigPageBoxes } from "../../../src/view/page/instance/Config.ts";
import { buildConnectorPageBoxes } from "../../../src/view/page/instance/Connector.ts";

{
    function expandedWebBox(webDraft: Record<string, JsonValue>) {
        const domains = new TuiTestDomains();
        const store = new TuiAppStore();
        store.setSelectedPage("connections");
        store.setSelectedInstance("alpha");
        domains.setConfig({
            control: {},
            instances: [
                {
                    enabled: true,
                    mcp: {
                        auth: "none",
                        enabled: true,
                        path: "/alpha/mcp",
                    },
                    name: "alpha",
                    provider: "local",
                    security: {
                        effectiveMode: "disabled",
                        mode: "disabled",
                    },
                },
            ],
            mcp: {
                enabled: true,
                listenHost: "127.0.0.1",
                listenPort: 3210,
                publicBaseUrl: "http://127.0.0.1:3210",
            },
            web: webDraft,
        });
        store.setFormDraft("web", webDraft, true);

        const collapsed = buildConnectorPageBoxes(store.getState(), domains.reader, "alpha").find(
            (box) => box.id === "web",
        );
        assert.ok(collapsed);
        store.toggleExpanded(collapsed.expandedKey);

        const expanded = buildConnectorPageBoxes(store.getState(), domains.reader, "alpha").find(
            (box) => box.id === "web",
        );
        assert.ok(expanded?.expanded);
        return expanded;
    }

    test("Web token authentication exposes an editable secret before save", () => {
        const web = expandedWebBox({
            auth: "token",
            enabled: true,
            listenHost: "127.0.0.1",
            listenPort: 3211,
            publicBaseUrl: "http://127.0.0.1:3211",
            token: "new-secret-token",
        });

        const token = web.expandedLines.find((line) => line.id === "web:field:web.token");
        assert.ok(token);
        assert.equal(token.text.includes("new-secret-token"), false);
    });

    test("Config page renders description, tags, security.remote, pending diffs, and field errors", () => {
        const domains = new TuiTestDomains();
        const store = new TuiAppStore();
        store.setSelectedPage("config");
        store.setSelectedInstance("alpha-one");
        domains.setConfig({
            control: {},
            instances: [
                {
                    approvalPolicy: { mode: "disabled" },
                    description: "Build box",
                    enabled: true,
                    extensions: {},
                    mcp: {
                        auth: "none",
                        enabled: true,
                        path: "/alpha-one/mcp",
                    },
                    name: "alpha-one",
                    provider: "local",
                    security: {
                        effectiveMode: "disabled",
                        mode: "disabled",
                        remote: ["*"],
                    },
                    tags: ["gpu", "linux"],
                    workspace: { enabled: false },
                },
            ],
            mcp: {
                enabled: true,
                listenHost: "127.0.0.1",
                listenPort: 3210,
                modelOutput: { defaultTokens: 2048, maxTokens: 8192 },
                publicBaseUrl: "http://127.0.0.1:3210",
            },
            web: {
                auth: "none",
                enabled: false,
                listenHost: "127.0.0.1",
                listenPort: 3211,
                publicBaseUrl: "",
            },
        });
        store.setFormDraft(
            "config:alpha-one",
            {
                approvalPolicy: { mode: "disabled" },
                description: "Updated box",
                enabled: true,
                extensions: {},
                mcp: { auth: "none", enabled: true, path: "/alpha-one/mcp" },
                name: "alpha-one",
                provider: "local",
                security: { mode: "disabled", remote: "beta-one, gamma-two" },
                tags: "gpu, arm64",
                workspace: { enabled: false },
            },
            true,
        );
        store.setEditor({
            editing: false,
            error: "instances.0.tags.0: must be 1-64 characters",
            key: "config:alpha-one",
            kind: "config",
        });

        for (const id of ["configuration", "security", "configuration-actions"]) {
            const collapsed = buildConfigPageBoxes(
                store.getState(),
                domains.reader,
                "alpha-one",
            ).find((box) => box.id === id);
            assert.ok(collapsed);
            store.toggleExpanded(collapsed.expandedKey);
        }

        const boxes = buildConfigPageBoxes(store.getState(), domains.reader, "alpha-one");
        const general = boxes.find((box) => box.id === "configuration");
        const security = boxes.find((box) => box.id === "security");
        const actions = boxes.find((box) => box.id === "configuration-actions");
        assert.ok(general?.expanded);
        assert.ok(security?.expanded);
        assert.ok(actions?.expanded);

        assert.equal(general.status, "failed");
        assert.equal(
            general.expandedLines.some(
                (line) =>
                    line.id === "configuration:field:description" &&
                    line.editableValue?.value === "Updated box",
            ),
            true,
        );
        assert.equal(
            general.expandedLines.some(
                (line) =>
                    line.id === "configuration:field:tags" &&
                    line.editableValue?.value === "gpu, arm64",
            ),
            true,
        );
        assert.equal(
            general.expandedLines.some((line) => line.text.includes("instances.0.tags.0")),
            true,
        );
        assert.equal(
            security.expandedLines.some(
                (line) =>
                    line.id === "security:field:security.remote" &&
                    line.editableValue?.value === "beta-one, gamma-two",
            ),
            true,
        );
        assert.equal(
            actions.expandedLines.some((line) =>
                line.text.includes('~ description: "Build box" → "Updated box"'),
            ),
            true,
        );
        assert.equal(
            actions.expandedLines.some((line) =>
                line.text.includes('~ security.remote: ["*"] → ["beta-one","gamma-two"]'),
            ),
            true,
        );
        assert.equal(
            actions.expandedLines.some((line) =>
                line.text.includes('~ tags: ["gpu","linux"] → ["gpu","arm64"]'),
            ),
            true,
        );

        // Connector global MCP box exposes modelOutput.defaultTokens & maxTokens
        store.setSelectedPage("connections");
        const mcpCollapsed = buildConnectorPageBoxes(
            store.getState(),
            domains.reader,
            "alpha-one",
        ).find((box) => box.id === "public-base-url");
        assert.ok(mcpCollapsed);
        store.toggleExpanded(mcpCollapsed.expandedKey);
        const mcpExpanded = buildConnectorPageBoxes(
            store.getState(),
            domains.reader,
            "alpha-one",
        ).find((box) => box.id === "public-base-url");
        assert.ok(mcpExpanded?.expanded);
        assert.equal(
            mcpExpanded.expandedLines.some(
                (line) =>
                    line.id === "public-base-url:field:modelOutput.defaultTokens" &&
                    line.editableValue?.value === "2048",
            ),
            true,
        );
        assert.equal(
            mcpExpanded.expandedLines.some(
                (line) =>
                    line.id === "public-base-url:field:modelOutput.maxTokens" &&
                    line.editableValue?.value === "8192",
            ),
            true,
        );
    });

    test("readConfigInstance returns string mcp.auth mode from toConfigView", () => {
        const domains = new TuiTestDomains();
        const config = normalizeConfigDraft({
            instances: [
                {
                    mcp: {
                        auth: "token",
                        enabled: true,
                        token: "0123456789abcdef0123456789abcdef",
                    },
                    name: "alpha-one",
                    provider: "local",
                },
                {
                    mcp: {
                        auth: "none",
                        enabled: true,
                    },
                    name: "beta-two",
                    provider: "local",
                },
            ],
            mcp: {
                enabled: true,
                publicBaseUrl: "https://mcp.example.test",
            },
        });
        domains.setConfig(toConfigView(config) as unknown as Record<string, unknown>);

        assert.deepEqual(readConfigInstance(domains.reader, "alpha-one"), {
            authMode: "token",
            publicBaseUrl: "https://mcp.example.test",
        });
        assert.deepEqual(readConfigInstance(domains.reader, "beta-two"), {
            authMode: "none",
            publicBaseUrl: "https://mcp.example.test",
        });
    });
}
