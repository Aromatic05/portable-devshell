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
import { TuiTestDomains } from "../support/DomainHarness.js";

test("TUI extensions page shows installed and official catalog items and routes lifecycle actions", async () => {
    const domains = new TuiTestDomains();
    domains.setExtension({
        extensions: [
            {
                enabled: true,
                id: "web",
                name: "Web Research",
                state: "installed",
                version: "0.1.0",
            },
            {
                enabled: false,
                id: "computer",
                name: "Computer Use",
                state: "disabled",
                version: "0.1.0",
            },
            {
                enabled: true,
                id: "skill",
                name: "Skill",
                state: "active",
                version: "0.1.0",
            },
        ],
    });
    const store = new TuiAppStore();
    store.setSelectedPage("extensions");

    const model = selectMainScreenModel(store.getState(), domains.reader);
    const ids = model.boxes.map((box) => box.id);
    assert.ok(ids.includes("ext-manage:web"));
    assert.ok(ids.includes("ext-manage:computer"));
    assert.ok(ids.includes("ext-manage:skill"));
    assert.ok(ids.includes("ext-catalog:browser"));
    assert.ok(ids.includes("ext-catalog:agent"));
    assert.ok(!ids.includes("ext-catalog:web"));

    const webBox = model.boxes.find((box) => box.id === "ext-manage:web")!;
    assert.match(webBox.collapsedLines[0]!.text, /optional.*ready \(lazy\)/u);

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
                    interaction: {
                        ...store.getState().interaction,
                        focusScope: mode,
                    },
                    ui: {
                        ...store.getState().ui,
                        selectedPage: page,
                    },
                },
                domains.reader,
            ),
        mode: () => store.getState().interaction.focusScope,
    });

    const actions: Array<{ action: string; extensionId: string }> = [];
    const dispatcher = new TuiCommandDispatcher({
        focusManager,
        mainBoxInnerColumns: () => 80,
        mainContentColumns: () => 84,
        mainViewportRows: () => 24,
        onApprovalDecision: async () => undefined,
        onExtensionManage: async (action, extensionId) => {
            actions.push({ action, extensionId });
            if (action === "install" && extensionId === "web") {
                return 'Installed "web", but runtime was skipped (worker offline). Run "devshell extension install web" once the target instance is ready.';
            }
            return undefined;
        },
        onInstanceAction: async () => undefined,
        onOpenTerminal: async () => undefined,
        onPageReload: async () => undefined,
        onQuit: async () => undefined,
        onRedraw: () => undefined,
        onTerminalKill: async () => undefined,
        onToolCall: async () => true,
        projection: domains.projection,
        store,
    });

    // Enable disabled extension directly.
    await dispatcher.dispatch({
        action: "enable",
        extensionId: "computer",
        type: "extension.manage",
    });
    assert.deepEqual(actions, [{ action: "enable", extensionId: "computer" }]);
    assert.match(
        store.getState().interaction.screenStatusByPage.extensions ?? "",
        /computer.*enabled/iu,
    );

    // Partial-success catalog install surfaces runtime failure reason and retry hint in status.
    await dispatcher.dispatch({
        action: "install",
        extensionId: "web",
        type: "extension.manage",
    });
    assert.match(
        store.getState().interaction.screenStatusByPage.extensions ?? "",
        /runtime was skipped \(worker offline\)/iu,
    );

    // Activating Purge button opens confirmation overlay instead of immediately purging.
    store.setFocusScope("boxDetail");
    store.setMainFocusId("ext-manage:web");
    store.toggleExpanded(webBox.expandedKey);
    store.setSelectedDetailLine(webBox.expandedKey, "ext-manage:web:button:ext.manage:purge:web");
    await dispatcher.dispatch({ type: "focus.activate" });
    const overlay = topTuiOverlay(store.getState().interaction.overlays);
    assert.equal(overlay?.kind, "confirmation");
    if (overlay?.kind === "confirmation") {
        assert.deepEqual(overlay.confirmIntent, {
            action: "purge",
            extensionId: "web",
            type: "extension.manage",
        });
    }
    assert.equal(actions.length, 2);
    domains.dispose();
});

test("TUI keeps an installed alias separate from the official Browser catalog entry", () => {
    const domains = new TuiTestDomains();
    domains.setExtension({
        extensions: [
            { enabled: true, id: "playwright", name: "Local package", state: "installed" },
        ],
    });
    const store = new TuiAppStore();
    store.setSelectedPage("extensions");
    const { boxes } = selectMainScreenModel(store.getState(), domains.reader);
    const local = boxes.find((box) => box.id === "ext-manage:playwright");
    assert.ok(local);
    assert.doesNotMatch(
        local.expandedLines.map((line) => line.text).join("\n"),
        /browser runtime prepare/u,
    );
    assert.ok(boxes.some((box) => box.id === "ext-catalog:browser"));
});
