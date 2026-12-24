import assert from "node:assert/strict";
import test from "node:test";

import {
    buildFocusGraphForState,
    selectMainScreenModel,
    topTuiOverlay,
    TuiAppStore,
    TuiCommandDispatcher,
    TuiFocusManager,
} from "../../src/testing.ts";
import { TuiRuntimeControlOperations } from "../../src/app/operation/Control.ts";
import { TuiTestDomains } from "../support/DomainHarness.js";

function createDispatcher(
    domains: TuiTestDomains,
    store: TuiAppStore,
    overrides: Partial<ConstructorParameters<typeof TuiCommandDispatcher>[0]> = {},
) {
    const focusManager = new TuiFocusManager(store, {
        boxIdForLine: (lineId) =>
            selectMainScreenModel(store.getState(), domains.reader).boxes.find((box) =>
                box.expandedLines.some((line) => line.id === lineId),
            )?.id,
        currentPage: () => store.getState().ui.selectedPage,
        expandedKeyFor: (boxId) =>
            selectMainScreenModel(store.getState(), domains.reader).boxes.find(
                (box) => box.id === boxId,
            )?.expandedKey,
        graphFor: (page, mode) =>
            buildFocusGraphForState(
                {
                    ...store.getState(),
                    interaction: { ...store.getState().interaction, focusScope: mode },
                    ui: { ...store.getState().ui, selectedPage: page },
                },
                domains.reader,
            ),
        mode: () => store.getState().interaction.focusScope,
    });
    return new TuiCommandDispatcher({
        focusManager,
        mainViewportRows: () => 24,
        onApprovalDecision: async () => undefined,
        onInstanceAction: async () => undefined,
        onOpenTerminal: async () => undefined,
        onPageReload: async () => undefined,
        onQuit: async () => undefined,
        onRedraw: () => undefined,
        onToolCall: async () => true,
        projection: domains.projection,
        store,
        ...overrides,
    });
}

test("[Instance] Auth fields use instance. prefix and route edits to config:<instance> without mutating [Global] MCP", async () => {
    const domains = new TuiTestDomains();
    domains.setConfig({
        control: {},
        instances: [
            {
                enabled: true,
                mcp: { auth: "none", enabled: true, path: "/alpha/mcp" },
                name: "alpha",
                provider: "local",
                security: { mode: "disabled" },
            },
        ],
        mcp: { enabled: true, listenHost: "127.0.0.1", listenPort: 17890 },
        web: { auth: "none", enabled: true, listenHost: "127.0.0.1", listenPort: 17891 },
    } as never);
    const store = new TuiAppStore();
    store.setSelectedInstance("alpha");
    store.setSelectedPage("connections");
    store.pushRoute({ connectorId: "mcp", page: "connections", view: "connector" });

    const initialAuthBox = selectMainScreenModel(store.getState(), domains.reader).boxes.find(
        (b) => b.id === "auth",
    )!;
    store.toggleExpanded(initialAuthBox.expandedKey);
    const authBox = selectMainScreenModel(store.getState(), domains.reader).boxes.find(
        (b) => b.id === "auth",
    )!;
    assert.ok(
        authBox.expandedLines.some((line) => line.id === "auth:field:instance.mcp.auth"),
        "Expected instance.mcp.auth field id",
    );

    const dispatcher = createDispatcher(domains, store);
    store.setMainFocusId("auth");
    store.setSelectedDetailLine(authBox.expandedKey, "auth:field:instance.mcp.auth");
    store.setFocusScope("boxDetail");

    await dispatcher.dispatch({ type: "focus.activate" });
    await dispatcher.dispatch({ direction: "right", type: "editor.cursorMove" });

    assert.equal(store.getState().ui.dirtyForms["config:alpha"], true);
    assert.equal(store.getState().ui.dirtyForms["connector"], false);
    const instDraft = store.getState().ui.formDrafts["config:alpha"] as {
        mcp?: { auth?: string };
    };
    const globalDraft = store.getState().ui.formDrafts["connector"] as {
        mcp?: unknown;
    };
    assert.equal(instDraft.mcp?.auth, "token");
    assert.equal(globalDraft.mcp, undefined);
});

test("Show Share URL resolves redacted share URL via onArtifactShareUrl", async () => {
    const domains = new TuiTestDomains();
    domains.setInstances([
        {
            enabled: true,
            mcpEnabled: true,
            name: "alpha",
            provider: "local",
            snapshot: { connectionState: "connected", instance: "alpha", status: "ready" } as never,
        },
    ]);
    domains.setArtifacts({
        shares: [
            {
                downloadName: "report.txt",
                expiresAtMs: Date.now() + 60_000,
                shareId: "share-redacted",
                source: { instance: "alpha", path: "/tmp/report.txt", workspace: "/tmp" },
                state: "active",
                url: "[redacted]",
            } as never,
        ],
        transfers: [],
    });
    const store = new TuiAppStore();
    store.setSelectedInstance("alpha");
    store.setSelectedPage("instances");

    const resolvedIds: string[] = [];
    const dispatcher = createDispatcher(domains, store, {
        onArtifactShareUrl: async (shareId) => {
            resolvedIds.push(shareId);
            return `https://example.test/download/${shareId}`;
        },
    });
    const box = selectMainScreenModel(store.getState(), domains.reader).boxes.find(
        (b) => b.id === "instance:alpha",
    )!;
    store.toggleExpanded(box.expandedKey);
    store.setMainFocusId(box.id);
    store.setSelectedDetailLine(
        box.expandedKey,
        `${box.id}:button:artifact-share-url:share-redacted`,
    );
    store.setFocusScope("boxDetail");

    await dispatcher.dispatch({ type: "focus.activate" });
    assert.deepEqual(resolvedIds, ["share-redacted"]);
    const detail = topTuiOverlay(store.getState().interaction.overlays);
    assert.equal(detail?.kind, "text-detail");
    if (detail?.kind === "text-detail") {
        assert.equal(detail.body, "https://example.test/download/share-redacted");
    }
});

test("Restart Control button activates in form focus scope immediately after save", async () => {
    const domains = new TuiTestDomains();
    const store = new TuiAppStore();
    store.setSelectedInstance("alpha");
    store.setSelectedPage("connections");
    store.pushRoute({ connectorId: "mcp", page: "connections", view: "connector" });
    store.setControlRestartRequired(true);

    const dispatcher = createDispatcher(domains, store);
    const actionsBox = selectMainScreenModel(store.getState(), domains.reader).boxes.find(
        (b) => b.id === "connector-actions",
    )!;
    store.toggleExpanded(actionsBox.expandedKey);
    store.setMainFocusId("connector-actions");
    store.setEditor({ editing: false, key: "connector", kind: "connector" });
    store.setFocusScope("form");
    store.setSelectedDetailLine(actionsBox.expandedKey, "connector-actions:button:restart-control");

    await dispatcher.dispatch({ type: "focus.activate" });
    const confirm = topTuiOverlay(store.getState().interaction.overlays);
    assert.equal(confirm?.kind, "confirmation");
    if (confirm?.kind === "confirmation") {
        assert.deepEqual(confirm.confirmIntent, { type: "control.restart" });
    }
});

test("Extensions page supports reloadPage and clear-filter, and Create wizard hides Back on Step 1 and Next on Step 6", async () => {
    const domains = new TuiTestDomains();
    const store = new TuiAppStore();

    let catalogRefreshes = 0;
    domains.domains.extension.refreshCatalogs = async () => {
        catalogRefreshes += 1;
    };
    const controlOps = new TuiRuntimeControlOperations({
        clients: {} as never,
        domains: domains.domains,
        operationTimeoutMs: 5_000,
        reconnect: async () => undefined,
        reconnectDelayMs: 50,
        store,
    });
    store.setSelectedPage("extensions");
    await controlOps.reloadPage("extensions", undefined);
    assert.equal(catalogRefreshes, 1);

    // clear-filter works on extensions page
    domains.setExtension({
        extensions: [{ enabled: true, id: "browser", state: "ready", version: "1.0.0" }],
    });
    store.setSearchQuery("extensions", "nonexistent-ext-xyz");
    const dispatcher = createDispatcher(domains, store);
    const initialFilterBox = selectMainScreenModel(store.getState(), domains.reader).boxes.find(
        (b) => b.id === "extensions-filter-status",
    )!;
    store.toggleExpanded(initialFilterBox.expandedKey);
    const filterBox = selectMainScreenModel(store.getState(), domains.reader).boxes.find(
        (b) => b.id === "extensions-filter-status",
    )!;
    store.setMainFocusId(filterBox.id);
    const clearLine = filterBox.expandedLines.find((l) => l.id?.endsWith(":button:clear-filter"));
    assert.ok(clearLine?.id);
    store.setSelectedDetailLine(filterBox.expandedKey, clearLine.id);
    store.setFocusScope("boxDetail");
    await dispatcher.dispatch({ type: "focus.activate" });
    assert.equal(store.getState().ui.searchQueries["extensions"], "");

    // Create wizard hides Back on Step 1 and Next on Step 6
    store.setSelectedPage("instances");
    store.setEditor({ editing: false, key: "create", kind: "create", step: 1 });
    const step1Initial = selectMainScreenModel(store.getState(), domains.reader).boxes[0]!;
    store.toggleExpanded(step1Initial.expandedKey);
    const step1Box = selectMainScreenModel(store.getState(), domains.reader).boxes[0]!;
    assert.equal(
        step1Box.expandedLines.some((l) => l.id?.endsWith(":button:back")),
        false,
    );
    assert.equal(
        step1Box.expandedLines.some((l) => l.id?.endsWith(":button:next")),
        true,
    );

    store.setEditor({ editing: false, key: "create", kind: "create", step: 6 });
    const step6Box = selectMainScreenModel(store.getState(), domains.reader).boxes[0]!;
    assert.equal(
        step6Box.expandedLines.some((l) => l.id?.endsWith(":button:back")),
        true,
    );
    assert.equal(
        step6Box.expandedLines.some((l) => l.id?.endsWith(":button:next")),
        false,
    );
});
