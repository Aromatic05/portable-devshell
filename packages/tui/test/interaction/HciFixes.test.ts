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

const findBox = (store: TuiAppStore, domains: TuiTestDomains, id?: string) => {
    const boxes = selectMainScreenModel(store.getState(), domains.reader).boxes;
    return id ? boxes.find((b) => b.id === id)! : boxes[0]!;
};
const expandBox = (store: TuiAppStore, domains: TuiTestDomains, id?: string) => {
    const initial = findBox(store, domains, id);
    store.toggleExpanded(initial.expandedKey);
    return findBox(store, domains, id);
};
const focusDetailLine = (
    store: TuiAppStore,
    box: ReturnType<typeof findBox>,
    lineId: string,
    scope: "boxDetail" | "form" = "boxDetail",
) => {
    store.setMainFocusId(box.id);
    store.setSelectedDetailLine(box.expandedKey, lineId);
    store.setFocusScope(scope);
};

function createDispatcher(
    domains: TuiTestDomains,
    store: TuiAppStore,
    overrides: Partial<ConstructorParameters<typeof TuiCommandDispatcher>[0]> = {},
) {
    const boxes = () => selectMainScreenModel(store.getState(), domains.reader).boxes;
    const focusManager = new TuiFocusManager(store, {
        boxIdForLine: (lineId) =>
            boxes().find((b) => b.expandedLines.some((l) => l.id === lineId))?.id,
        currentPage: () => store.getState().ui.selectedPage,
        expandedKeyFor: (boxId) => boxes().find((b) => b.id === boxId)?.expandedKey,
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
    const noop = async () => undefined;
    return new TuiCommandDispatcher({
        focusManager,
        mainViewportRows: () => 24,
        onApprovalDecision: noop,
        onInstanceAction: noop,
        onOpenTerminal: noop,
        onPageReload: noop,
        onQuit: noop,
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

    const authBox = expandBox(store, domains, "auth");
    assert.ok(
        authBox.expandedLines.some((l) => l.id === "auth:field:instance.mcp.auth"),
        "Expected instance.mcp.auth field id",
    );
    const dispatcher = createDispatcher(domains, store);
    focusDetailLine(store, authBox, "auth:field:instance.mcp.auth");
    await dispatcher.dispatch({ type: "focus.activate" });
    await dispatcher.dispatch({ direction: "right", type: "editor.cursorMove" });

    const { dirtyForms, formDrafts } = store.getState().ui;
    assert.deepEqual([dirtyForms["config:alpha"], dirtyForms["connector"]], [true, false]);
    assert.equal((formDrafts["config:alpha"] as { mcp?: { auth?: string } }).mcp?.auth, "token");
    assert.equal((formDrafts["connector"] as { mcp?: unknown }).mcp, undefined);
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
    const box = expandBox(store, domains, "instance:alpha");
    focusDetailLine(store, box, `${box.id}:button:artifact-share-url:share-redacted`);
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
    const actionsBox = expandBox(store, domains, "connector-actions");
    store.setEditor({ editing: false, key: "connector", kind: "connector" });
    focusDetailLine(store, actionsBox, "connector-actions:button:restart-control", "form");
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

    domains.setExtension({
        extensions: [{ enabled: true, id: "browser", state: "ready", version: "1.0.0" }],
    });
    store.setSearchQuery("extensions", "nonexistent-ext-xyz");
    const dispatcher = createDispatcher(domains, store);
    const filterBox = expandBox(store, domains, "extensions-filter-status");
    const clearLine = filterBox.expandedLines.find((l) => l.id?.endsWith(":button:clear-filter"));
    assert.ok(clearLine?.id);
    focusDetailLine(store, filterBox, clearLine.id);
    await dispatcher.dispatch({ type: "focus.activate" });
    assert.equal(store.getState().ui.searchQueries["extensions"], "");

    store.setSelectedPage("instances");
    store.setEditor({ editing: false, key: "create", kind: "create", step: 1 });
    const step1Box = expandBox(store, domains);
    assert.deepEqual(
        [
            step1Box.expandedLines.some((l) => l.id?.endsWith(":button:back")),
            step1Box.expandedLines.some((l) => l.id?.endsWith(":button:next")),
        ],
        [false, true],
    );
    store.setEditor({ editing: false, key: "create", kind: "create", step: 6 });
    const step6Box = findBox(store, domains);
    assert.deepEqual(
        [
            step6Box.expandedLines.some((l) => l.id?.endsWith(":button:back")),
            step6Box.expandedLines.some((l) => l.id?.endsWith(":button:next")),
        ],
        [true, false],
    );
});
