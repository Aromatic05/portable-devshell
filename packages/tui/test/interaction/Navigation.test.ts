import assert from "node:assert/strict";
import test from "node:test";
import {
    asInstanceName,
    statelessMcpContextId,
    type MessagePreferencesPatch,
    createRemoteError,
    type ContextMessageRecord,
    type InstanceCreateDraft,
    type InstanceCreateSummary,
    type JsonValue,
    type OAuthApprovalRequest,
    type ToolCallRecord,
} from "@portable-devshell/shared";
import {
    currentTuiRoute,
    selectMainScreenModel,
    topTuiOverlay,
    TuiAppStore,
    TuiCommandDispatcherFocus,
    TuiCommandDispatcherNavigation,
    buildTuiHitRegions,
    TuiCommandDispatcher,
    TuiKeyDispatcher,
    selectSidebarModel,
    hitTargetAt,
    isTerminalSizeSupported,
    mainBoxInnerWidth,
    renderExpandableBoxLines,
    readContextMessageDraft,
    type TuiHitTarget,
    selectMainScrollKey,
    tuiPageEntries,
    tuiLayoutMetrics,
    tuiMainLayoutMetrics,
    wrapTerminalText,
} from "../../src/testing.ts";
import { choiceLine, fieldLine } from "../../src/view/component/Editor.ts";
import { tuiMessagesHistoryRows } from "../../src/view/page/activity/messages/Projection.ts";
import { tuiTextDetailBodyRows } from "../../src/view/component/content/Detail.tsx";
import { TuiTestDomains } from "../support/DomainHarness.js";
import { createTuiFocusManager, makeContextRecord } from "../support/TuiTestHarness.ts";
import { selectFooterShortcuts, selectHeaderSummary } from "../../src/view/projection/View.ts";

{
    test("TUI header tolerates instances before their runtime snapshots arrive", () => {
        const store = new TuiAppStore();
        const domains = new TuiTestDomains();
        const inst = {
            enabled: true,
            homeDirectory: "/workspace/new",
            mcpEnabled: true,
            name: "new",
            provider: "local",
        };
        domains.setInstances([inst]);
        assert.equal(
            selectHeaderSummary(store.getState(), domains.reader),
            "instances 1 | live 0 | approvals 0",
        );
        domains.setInstances([{ ...inst, snapshot: { ready: true } }]);
        assert.equal(
            selectHeaderSummary(store.getState(), domains.reader),
            "instances 1 | live 1 | approvals 0",
        );
        domains.dispose();
    });

    function createNavHarness() {
        const store = new TuiAppStore();
        const domains = new TuiTestDomains();
        const projection = domains.projection;
        domains.setInstances([
            {
                homeDirectory: "/workspace/alpha",
                enabled: true,
                mcpEnabled: false,
                name: "alpha",
                provider: "local",
            },
            {
                homeDirectory: "/workspace/beta",
                enabled: true,
                mcpEnabled: true,
                name: "beta",
                provider: "ssh",
            },
        ]);
        store.setSelectedInstance("alpha");
        domains.setRuntime("alpha", {
            snapshot: {
                connectionState: "connected",
                daemonState: "running",
                lastSeq: 1,
                name: asInstanceName("alpha"),
                ready: true,
                status: "ready",
            },
        });
        const focusManager = createTuiFocusManager(store, domains);
        const focus = new TuiCommandDispatcherFocus({
            mainViewportRows: () => 30,
            projection,
            store,
        });
        const reloads: Array<{ instance?: string; page: string }> = [];
        let redraws = 0;
        const navigation = new TuiCommandDispatcherNavigation({
            focus,
            focusManager,
            onPageReload: async (page, instance) => {
                reloads.push({ instance, page });
            },
            onRedraw: () => {
                redraws += 1;
            },
            projection,
            store,
        });
        focusManager.syncPanel(
            store.getState().ui.selectedPage,
            store.getState().interaction.focusScope,
        );
        return {
            domains,
            focus,
            focusManager,
            navigation,
            projection,
            redraws: () => redraws,
            reloads,
            store,
        };
    }

    test("navigation controller owns page selection and the two-stage sidebar/main cycle", async () => {
        const harness = createNavHarness();
        assert.equal(harness.store.getState().interaction.focusScope, "sidebarContext");
        assert.equal(
            await harness.navigation.dispatch({ direction: "next", type: "focus.move" }),
            true,
        );
        assert.equal(harness.store.getState().interaction.focusScope, "mainBoxes");
        assert.equal(harness.store.getState().ui.mainFocusId, "create-instance");

        assert.equal(
            await harness.navigation.dispatch({ direction: "previous", type: "focus.move" }),
            true,
        );
        assert.equal(harness.store.getState().interaction.focusScope, "sidebarContext");

        assert.equal(
            await harness.navigation.dispatch({ page: "config", type: "page.select" }),
            true,
        );
        assert.equal(harness.store.getState().ui.selectedPage, "config");
        assert.deepEqual(harness.store.getState().interaction.sidebarCursor, {
            id: "config",
            kind: "context",
        });

        assert.equal(
            await harness.navigation.dispatch({ page: "audit", type: "page.select" }),
            true,
        );
        assert.deepEqual(harness.reloads, []);

        assert.equal(
            await harness.navigation.dispatch({ index: 1, type: "instance.selectIndex" }),
            true,
        );
        assert.equal(harness.store.getState().ui.selectedInstance, "beta");
        assert.deepEqual(harness.store.getState().interaction.sidebarCursor, {
            id: "beta",
            kind: "instance",
        });
    });

    test("sidebar wheel moves viewport focus without activating the Context or Instance", async () => {
        const harness = createNavHarness();
        harness.store.setSelectedPage("instances");
        harness.store.setSidebarCursor({ id: "instances", kind: "context" });
        harness.store.setFocusScope("sidebarContext");
        assert.equal(
            await harness.navigation.dispatch({
                delta: 1,
                section: "context",
                type: "sidebar.scroll",
            }),
            true,
        );
        assert.equal(harness.store.getState().ui.selectedPage, "instances");
        assert.deepEqual(harness.store.getState().interaction.sidebarCursor, {
            id: "config",
            kind: "context",
        });

        harness.store.setSelectedInstance("alpha");
        harness.store.setSidebarCursor({ id: "alpha", kind: "instance" });
        harness.store.setFocusScope("sidebarInstances");
        assert.equal(
            await harness.navigation.dispatch({
                delta: 1,
                section: "instances",
                type: "sidebar.scroll",
            }),
            true,
        );
        assert.equal(harness.store.getState().ui.selectedInstance, "alpha");
        assert.deepEqual(harness.store.getState().interaction.sidebarCursor, {
            id: "beta",
            kind: "instance",
        });
    });

    test("navigation controller preserves and restores focus around search and confirm overlays", async () => {
        const harness = createNavHarness();
        await harness.navigation.dispatch({ page: "audit", type: "page.select" });
        assert.equal(await harness.navigation.dispatch({ type: "search.open" }), true);
        assert.equal(harness.store.getState().interaction.focusScope, "search");
        await harness.navigation.dispatch({ text: "error", type: "search.append" });
        assert.equal(harness.store.getState().ui.searchQueries.audit, "error");
        assert.equal(await harness.navigation.dispatch({ type: "search.submit" }), true);
        assert.equal(harness.store.getState().interaction.focusScope, "sidebarContext");

        assert.equal(
            await harness.navigation.dispatch({
                body: "Delete alpha?",
                confirmIntent: { instance: "alpha", type: "instance.delete" },
                title: "Confirm",
                type: "overlay.openConfirm",
            }),
            true,
        );
        assert.equal(harness.store.getState().interaction.focusScope, "confirm");
        let overlay = topTuiOverlay(harness.store.getState().interaction.overlays);
        assert.equal(overlay?.kind, "confirmation");
        await harness.navigation.dispatch({ button: "confirm", type: "confirm.focus" });
        overlay = topTuiOverlay(harness.store.getState().interaction.overlays);
        assert.equal(
            overlay?.kind === "confirmation" ? overlay.selectedAction : undefined,
            "confirm",
        );
        assert.equal(await harness.navigation.dispatch({ type: "confirm.cancel" }), true);
        assert.equal(topTuiOverlay(harness.store.getState().interaction.overlays), undefined);
        assert.equal(harness.store.getState().interaction.focusScope, "sidebarContext");
    });

    test("contextual help opens as an overlay and restores the exact page context", async () => {
        const harness = createNavHarness();
        await harness.navigation.dispatch({ page: "audit", type: "page.select" });
        harness.store.setSidebarCursor({ id: "audit:back", kind: "context" });
        const routeBefore = currentTuiRoute(harness.store.getState());
        const cursorBefore = harness.store.getState().interaction.sidebarCursor;

        assert.equal(await harness.navigation.dispatch({ type: "ui.help" }), true);
        assert.equal(harness.store.getState().ui.selectedPage, "audit");
        assert.deepEqual(currentTuiRoute(harness.store.getState()), routeBefore);
        const overlay = topTuiOverlay(harness.store.getState().interaction.overlays);
        assert.equal(overlay?.kind, "text-detail");
        assert.match(overlay?.kind === "text-detail" ? overlay.body : "", /Page: audit/u);
        assert.equal(harness.store.getState().interaction.focusScope, "textDetail");

        assert.equal(await harness.navigation.dispatch({ type: "textDetail.close" }), true);
        assert.equal(harness.store.getState().ui.selectedPage, "audit");
        assert.deepEqual(currentTuiRoute(harness.store.getState()), routeBefore);
        assert.deepEqual(harness.store.getState().interaction.sidebarCursor, cursorBefore);
        assert.equal(harness.store.getState().interaction.focusScope, "sidebarContext");
    });

    test("Messages scope rows switch between Current, History, and Hidden without leaving the feature", async () => {
        const harness = createNavHarness();
        await harness.navigation.dispatch({ page: "messages", type: "page.select" });
        for (const [id, expected] of [
            ["messages:scope:history", "history"],
            ["messages:scope:hidden", "hidden"],
            ["messages:scope:active", "active"],
        ] as const) {
            harness.store.setSidebarCursor({ id, kind: "context" });
            assert.equal(await harness.navigation.activateSidebarSelection(), true);
            assert.equal(harness.store.getState().ui.messageScope, expected);
            if (expected === "history") {
                assert.deepEqual(currentTuiRoute(harness.store.getState()), {
                    page: "messages",
                    view: "contexts",
                });
            }
        }
    });

    test("navigation controller owns box expansion, scrolling, reload, and redraw", async () => {
        const harness = createNavHarness();
        await harness.navigation.dispatch({ direction: "next", type: "focus.move" });
        harness.store.setMainFocusId("instance:alpha");
        assert.equal(await harness.navigation.dispatch({ type: "screen.toggle" }), true);
        assert.equal(harness.store.getState().ui.expandedBoxes["instances:alpha:instance"], true);
        assert.equal(await harness.navigation.dispatch({ type: "screen.pageDown" }), true);
        assert.equal(await harness.navigation.dispatch({ type: "screen.home" }), true);
        assert.deepEqual(harness.reloads, []);
        assert.equal(await harness.navigation.dispatch({ type: "page.reload" }), true);
        assert.deepEqual(harness.reloads.at(-1), { instance: "alpha", page: "instances" });
        assert.equal(await harness.navigation.dispatch({ type: "ui.redraw" }), true);
        assert.equal(harness.redraws(), 1);
    });
}

{
    test("Prompt 3 urgent fix uses page + instance coordinates with a two-stage Tab cycle", async () => {
        const harness = createHarness();

        await harness.press("", { tab: true });
        assert.equal(harness.store.getState().interaction.focusScope, "mainBoxes");
        await harness.press("", { leftArrow: true });
        assert.equal(harness.store.getState().interaction.focusScope, "sidebarContext");
        await harness.press("", { rightArrow: true });
        assert.equal(harness.store.getState().interaction.focusScope, "mainBoxes");

        harness.store.setFocusScope("sidebarContext");
        await harness.dispatch({ page: "audit", type: "page.select" });
        assert.equal(harness.store.getState().ui.selectedPage, "audit");
        assert.equal(harness.store.getState().ui.selectedInstance, "alpha");

        assert.equal(harness.focusManager.setFocus({ id: "beta", kind: "instance" }), true);
        await harness.press("", { return: true });
        assert.equal(harness.store.getState().ui.selectedInstance, "beta");
    });

    test("Audit replaces upper Context navigation with workspace sessions while Instances stays fixed", async () => {
        const harness = createHarness();
        const rootSidebar = sidebarOf(harness);
        const rootInstances = rootSidebar.instances.map((entry) => entry.id);

        assert.equal(rootSidebar.context.kind, "pages");
        await harness.dispatch({ page: "audit", type: "page.select" });

        const auditSidebar = sidebarOf(harness);
        assert.equal(auditSidebar.context.kind, "audit");
        assert.equal(auditSidebar.context.items[0]?.id, "audit:back");
        assert.deepEqual(
            auditSidebar.instances.map((entry) => entry.id),
            rootInstances,
        );

        const session = auditSidebar.context.items.find(
            (entry) => entry.id === "audit:context:ctx-alpha",
        );
        assert.ok(session);
        assert.equal(session.label, "alpha");
        assert.equal(harness.focusManager.setFocus({ id: session.id, kind: "context" }), true);
        await harness.dispatch({ type: "focus.activate" });
        assert.deepEqual(routeOf(harness), {
            ctxId: "ctx-alpha",
            page: "audit",
            scope: "context",
            view: "context",
        });
        assert.equal(harness.store.getState().interaction.focusScope, "sidebarContext");

        assert.equal(harness.focusManager.setFocus({ id: "audit:back", kind: "context" }), true);
        await harness.dispatch({ type: "focus.activate" });
        assert.equal(sidebarOf(harness).context.kind, "pages");
        assert.equal(harness.store.getState().ui.selectedPage, "audit");

        assert.equal(harness.focusManager.setFocus({ id: "audit", kind: "context" }), true);
        await harness.dispatch({ type: "focus.activate" });
        assert.equal(sidebarOf(harness).context.kind, "audit");
        assert.equal(harness.store.getState().ui.sidebarLevel, "section");
    });

    test("reload works on every current page", async () => {
        const harness = createHarness();
        const pages = tuiPageEntries.map((entry) => entry.id);
        for (const page of pages) {
            harness.store.setSelectedPage(page);
            await harness.press("r");
        }
        const reloaded = new Set(harness.pageReloads().map((entry) => entry.page));
        for (const page of pages)
            assert.equal(reloaded.has(page), true, `missing reload for ${page}`);
    });

    test("Overview instance rows open the matching instance page", async () => {
        const harness = createHarness();
        harness.domains.setOverview({
            activity: [
                {
                    callId: "call-1",
                    instance: asInstanceName("alpha"),
                    source: "mcp",
                    startedAt: "2026-07-31T00:00:00.000Z",
                    status: "failed",
                    toolName: "bash_run",
                },
            ],
            alerts: [],
            controller: { pid: 1, uptimeSeconds: 60 },
            counts: {
                failedCalls24h: 1,
                instancesAttention: 0,
                instancesCritical: 0,
                instancesReady: 1,
                instancesTotal: 1,
                pendingApprovals: 0,
            },
            generatedAt: "2026-07-31T00:00:00.000Z",
            health: "healthy",
            instances: [
                {
                    mcpEnabled: true,
                    name: asInstanceName("alpha"),
                    pendingApprovals: 0,
                    provider: "local",
                    snapshot: {
                        connectionState: "connected",
                        daemonState: "running",
                        lastSeq: 1,
                        name: asInstanceName("alpha"),
                        ready: true,
                        status: "ready",
                    },
                },
            ],
        });
        await harness.dispatch({ page: "overview", type: "page.select" });
        harness.store.setFocusScope("mainBoxes");
        harness.store.setMainFocusId("overview-instance:alpha");
        await harness.dispatch({ type: "focus.activate" });
        assert.equal(harness.store.getState().ui.selectedPage, "instances");
        assert.equal(harness.store.getState().ui.selectedInstance, "alpha");
        assert.equal(harness.store.getState().ui.mainFocusId, "instance:alpha");
    });

    test("search filters instances, config, messages, and audit", async () => {
        const harness = createHarness();
        const search = async (text: string) => {
            await harness.dispatch({ type: "search.open" });
            await harness.dispatch({ text, type: "search.append" });
        };

        harness.store.setSelectedPage("instances");
        await search("alpha");
        assert.deepEqual(boxIdsOf(harness), ["instances-filter-status", "instance:alpha"]);
        await harness.dispatch({ type: "search.submit" });

        harness.store.setSelectedPage("config");
        await search("local");
        assert.equal(boxOf(harness, "configuration") !== undefined, true);
        await harness.dispatch({ type: "search.submit" });

        const now = new Date().toISOString();
        harness.domains.setContexts([
            {
                ...makeContextRecord("ctx-message-search", "active"),
                createdAt: now,
                environments: [{ instance: "alpha", workspace: "/workspace/message-search" }],
                expiresAt: "2099-01-01T00:00:00.000Z",
                lastAccessedAt: now,
                principal: "client",
            },
        ]);
        harness.store.setSelectedPage("messages");
        harness.store.setSidebarLevel("section");
        await search("message-search");
        assert.equal(
            sidebarOf(harness).context.items.some(
                (entry) =>
                    entry.target.kind === "messageSession" &&
                    entry.target.route.ctxId === "ctx-message-search",
            ),
            true,
        );
        await harness.dispatch({ type: "search.submit" });

        harness.store.setSelectedPage("audit");
        await search("bash_run");
        assert.deepEqual(boxIdsOf(harness), ["audit-filter-status", "audit-context:ctx-alpha"]);
        await harness.dispatch({ type: "search.submit" });

        harness.store.setSelectedPage("connections");
        assert.equal(await dispatchResult(harness, { type: "search.open" }), false);
        assert.equal(overlayOf(harness), undefined);
    });

    test("audit structured filters and persistent filter controls work", async () => {
        const harness = createHarness();
        harness.store.setSelectedPage("audit");
        await harness.dispatch({ type: "search.open" });
        await harness.dispatch({ text: "risk:high tool:bash_run", type: "search.append" });
        await harness.dispatch({ type: "search.submit" });

        assert.deepEqual(boxIdsOf(harness), ["audit-filter-status", "audit-context:ctx-alpha"]);
        harness.store.setSearchQuery("audit", "workspace:/projects/alpha");
        assert.deepEqual(boxIdsOf(harness), ["audit-filter-status", "audit-context:ctx-alpha"]);
        await activateDetail(
            harness,
            "audit-filter-status",
            "audit-filter-status:button:clear-filter",
        );
        assert.equal(harness.store.getState().ui.searchQueries.audit, "");
        assert.deepEqual(boxIdsOf(harness), [
            "audit-context:ctx-alpha",
            `audit-context:${statelessMcpContextId}`,
        ]);
    });

    test("Audit opens Comment message only from a concrete context route", async () => {
        const root = createHarness();
        root.store.setSelectedPage("audit");
        await root.press("m");
        assert.deepEqual(routeOf(root), { page: "audit", view: "contexts" });
        assert.equal(overlayOf(root), undefined);

        const unscoped = createHarness();
        enableContextMessageMcp(unscoped);
        unscoped.store.setSelectedPage("audit");
        unscoped.store.replaceRoute({ page: "audit", scope: "unscoped", view: "context" });
        await unscoped.press("m");
        assert.deepEqual(routeOf(unscoped), { page: "audit", scope: "unscoped", view: "context" });
        assert.equal(overlayOf(unscoped), undefined);

        const stateless = createHarness();
        enableContextMessageMcp(stateless);
        enterAuditContext(stateless, statelessMcpContextId);
        await stateless.press("m");
        assert.deepEqual(routeOf(stateless), {
            ctxId: statelessMcpContextId,
            page: "audit",
            scope: "context",
            view: "context",
        });

        const context = createHarness();
        enableContextMessageMcp(context);
        enterAuditContext(context, "ctx-alpha");
        await context.press("m");
        assert.deepEqual(routeOf(context), {
            ctxId: "ctx-alpha",
            page: "audit",
            scope: "context",
            view: "message",
        } as never);
        assert.equal(overlayOf(context), undefined);
        await context.dispatch({ type: "ui.cancel" });
        assert.deepEqual(routeOf(context), {
            ctxId: "ctx-alpha",
            page: "audit",
            scope: "context",
            view: "context",
        });
    });

    test("Audit requires confirmation before disabling a Context", async () => {
        const disabled: Array<{ ctxId: string; instance: string }> = [];
        const harness = createHarness({
            onContextDisable: async (instance, ctxId) => {
                disabled.push({ ctxId, instance });
            },
        });
        harness.domains.setContexts([
            { ...tuiContextRecord("ctx-alpha", "active"), expiresAt: "2026-08-02T01:00:00.000Z" },
        ]);
        harness.store.setSelectedPage("audit");
        const context = await activateDetail(
            harness,
            "audit-context:ctx-alpha",
            (line) => line.id?.endsWith(":context.disable") === true,
        );
        assert.equal(context.title, "alpha");
        assert.equal(
            context.expandedLines.some((line) => line.text.includes("/workspace/alpha")),
            true,
        );
        assert.equal(
            context.expandedLines.some((line) => line.text.includes("ctx-alpha")),
            true,
        );

        assert.deepEqual(disabled, []);
        const overlay = overlayOf(harness);
        assert.equal(overlay?.kind, "confirmation");
        if (overlay?.kind !== "confirmation") throw new Error("confirmation overlay missing");
        assert.match(overlay.body, /\/workspace\/alpha/u);
        assert.equal(overlay.selectedAction, "cancel");

        await acceptConfirm(harness);
        assert.deepEqual(disabled, [{ ctxId: "ctx-alpha", instance: "alpha" }]);
    });

    test("Comment message shows exact history and keeps the route open after send", async () => {
        const sent: string[] = [];
        const harness = createHarness({
            onContextMessage: async (instance, ctxId, text) => {
                sent.push(text);
                const pending: ContextMessageRecord = {
                    createdAt: "2026-08-02T00:03:00.000Z",
                    ctxId,
                    id: "message-new",
                    instance,
                    status: "pending",
                    text,
                };
                harness.domains.setMessages(instance, [pending]);
            },
        });
        enableContextMessageMcp(harness);
        harness.domains.setContexts([tuiContextRecord("ctx-alpha", "active")]);
        harness.domains.setToolCalls("alpha", [
            makeCall({
                callId: "call-comment",
                completedAt: "2026-08-02T00:01:30.000Z",
                input: { command: "pwd" },
                inputSummary: '{"command":"pwd"}',
                output: {
                    comment: ["first comment"],
                    exitCode: 0,
                    stderr: "",
                    stdout: "/workspace\n",
                },
                startedAt: "2026-08-02T00:01:00.000Z",
                toolName: "bash_run",
            }),
        ]);
        harness.domains.setMessageHistory("alpha", [
            {
                callId: "call-comment",
                createdAt: "2026-08-02T00:01:00.000Z",
                ctxId: "ctx-alpha",
                deliveredAt: "2026-08-02T00:01:30.000Z",
                id: "comment-call-comment",
                kind: "comment",
                status: "delivered",
                text: "first comment",
            },
        ]);
        assert.equal(harness.domains.messages.state.instances.alpha?.entries?.length, 1);
        harness.domains.setMessages("alpha", [
            {
                createdAt: "2026-08-02T00:02:00.000Z",
                ctxId: "ctx-alpha",
                error: "delivery failed",
                failedAt: "2026-08-02T00:02:30.000Z",
                id: "message-failed",
                instance: "alpha",
                status: "failed",
                text: "second comment",
            },
            {
                createdAt: "2026-08-02T00:00:00.000Z",
                ctxId: "ctx-other",
                id: "message-other",
                instance: "alpha",
                status: "pending",
                text: "other context comment",
            },
        ]);
        enterAuditContext(harness, "ctx-alpha");
        await harness.press("m");

        let text = messageScreenText(harness);
        assert.equal(text.includes("other context comment"), false);
        assert.ok(text.indexOf("first comment") < text.indexOf("second comment"));
        for (const pattern of [
            /call-comment/i,
            /bash_run/i,
            /failed/i,
            /delivery failed/i,
            /2026-08-02T00:01:30.000Z/,
        ]) {
            assert.match(text, pattern);
        }

        await harness.dispatch({ type: "contextMessage.edit" });
        await harness.press("new guidance");
        await harness.press("", { return: true });
        assert.deepEqual(sent, ["new guidance"]);
        assert.deepEqual(routeOf(harness), {
            ctxId: "ctx-alpha",
            page: "audit",
            scope: "context",
            view: "message",
        } as never);
        text = messageScreenText(harness);
        assert.match(text, /new guidance/);
        assert.match(text, /next call/i);

        await harness.press("", { return: true });
        assert.deepEqual(sent, ["new guidance"], "successful send must clear the draft");
    });

    test("Comment editor moves and deletes whole grapheme clusters", async () => {
        const harness = createHarness();
        enableContextMessageMcp(harness);
        harness.domains.setContexts([tuiContextRecord("ctx-alpha", "active")]);
        enterAuditContext(harness, "ctx-alpha");
        await harness.press("m");
        await harness.dispatch({ type: "contextMessage.edit" });
        await harness.press("A👩‍💻éB");
        await harness.press("", { leftArrow: true });
        await harness.press("", { backspace: true });
        assert.equal(
            readContextMessageDraft(harness.store.getState(), "alpha", "ctx-alpha"),
            "A👩‍💻B",
        );
        await harness.press("", { backspace: true });
        assert.equal(readContextMessageDraft(harness.store.getState(), "alpha", "ctx-alpha"), "AB");
    });

    test("Audit lists the newest Tool Calls first", () => {
        const harness = createHarness();
        harness.domains.setToolCalls("alpha", [
            makeCall({
                callId: "old-call",
                ctxId: "ctx-order",
                startedAt: "2026-08-06T11:39:00.000Z",
            }),
            makeCall({
                callId: "new-call",
                ctxId: "ctx-order",
                startedAt: "2026-08-06T11:52:00.000Z",
            }),
        ]);
        enterAuditContext(harness, "ctx-order");
        assert.deepEqual(
            boxIdsOf(harness).filter((id) => id.startsWith("audit-call:")),
            ["audit-call:new-call", "audit-call:old-call"],
        );
    });

    test("Comment message can queue to any active Context on the selected instance", async () => {
        const sent: Array<{ ctxId: string; text: string }> = [];
        const harness = createHarness({
            onContextMessage: async (_i, ctxId, text) => {
                sent.push({ ctxId, text });
            },
        });
        enableContextMessageMcp(harness);
        harness.domains.setContexts([
            tuiContextRecord("ctx-old", "active"),
            tuiContextRecord("ctx-current", "active"),
        ]);
        harness.domains.setToolCalls("alpha", [
            makeCall({
                callId: "call-old",
                completedAt: "2026-08-06T11:40:00.000Z",
                ctxId: "ctx-old",
                input: { path: "./old" },
                inputSummary: '{"path":"./old"}',
                output: {},
                startedAt: "2026-08-06T11:39:00.000Z",
            }),
            makeCall({
                callId: "call-current",
                completedAt: "2026-08-06T11:53:00.000Z",
                ctxId: "ctx-current",
                input: { path: "./current" },
                inputSummary: '{"path":"./current"}',
                output: {},
                startedAt: "2026-08-06T11:52:00.000Z",
            }),
        ]);
        enterAuditContext(harness, "ctx-old");
        await harness.press("m");
        await harness.dispatch({ type: "contextMessage.edit" });
        await harness.press("must reach this active chat");
        await harness.press("", { return: true });

        assert.deepEqual(sent, [{ ctxId: "ctx-old", text: "must reach this active chat" }]);
        assert.equal(readContextMessageDraft(harness.store.getState(), "alpha", "ctx-old"), "");
        assert.equal(
            harness.store.getState().interaction.screenStatusByPage.audit,
            "Comment queued.",
        );
        assert.equal(boxOf(harness, "message-composer")?.status, "normal");
    });

    test("Comment message remains writable for a disabled Context", async () => {
        const sent: Array<{ ctxId: string; text: string }> = [];
        const harness = createHarness({
            onContextMessage: async (_i, ctxId, text) => {
                sent.push({ ctxId, text });
            },
        });
        enableContextMessageMcp(harness);
        harness.domains.setContexts([tuiContextRecord("ctx-disabled", "disabled")]);
        harness.domains.setToolCalls("alpha", [
            makeCall({ callId: "call-disabled", ctxId: "ctx-disabled" }),
        ]);
        enterAuditContext(harness, "ctx-disabled");
        await harness.press("m");

        assert.notEqual(boxOf(harness, "message-composer")?.status, "disabled");
        assert.doesNotMatch(messageScreenText(harness), /blocked|read-only|unavailable/iu);
        await harness.dispatch({ type: "contextMessage.edit" });
        assert.equal(harness.store.getState().interaction.focusScope, "contextMessage");
        await harness.press("message after disable");
        await harness.press("", { return: true });
        assert.deepEqual(sent, [{ ctxId: "ctx-disabled", text: "message after disable" }]);
    });

    test("Messages history-only session keeps its route instance when selected Instance changes", async () => {
        const sent: Array<{ ctxId: string; instance: string; text: string }> = [];
        const harness = createHarness({
            onContextMessage: async (instance, ctxId, text) => {
                sent.push({ ctxId, instance, text });
            },
        });
        harness.domains.setContexts([]);
        harness.domains.setMessages("alpha", [
            {
                createdAt: "2026-08-06T12:00:00.000Z",
                ctxId: "ctx-history-only",
                id: "message-history",
                instance: "alpha",
                status: "delivered",
                text: "older message",
            },
        ]);
        harness.store.setSelectedPage("messages");
        harness.store.replaceRoute({
            ctxId: "ctx-history-only",
            instance: "alpha",
            page: "messages",
            view: "thread",
        });
        harness.store.setSelectedInstance("beta");

        await harness.dispatch({ type: "contextMessage.edit" });
        assert.equal(harness.store.getState().interaction.focusScope, "contextMessage");
        await harness.press("continue this message");
        await harness.press("", { return: true });

        assert.deepEqual(sent, [
            { ctxId: "ctx-history-only", instance: "alpha", text: "continue this message" },
        ]);
        assert.doesNotMatch(
            harness.store.getState().interaction.screenStatusByPage.messages ?? "",
            /not active|read-only|unavailable/iu,
        );
    });

    test("Messages project soft hide and restore patch every current ctxId across instances", async () => {
        const patches: MessagePreferencesPatch[] = [];
        const harness = createHarness({
            onMessagePreferencesUpdate: async (patch) => {
                patches.push(patch);
            },
        });
        const now = new Date().toISOString();
        harness.domains.setContexts([
            {
                ...makeContextRecord("ctx-project-a", "active", "alpha"),
                createdAt: now,
                environments: [{ instance: "alpha", workspace: "/workspace/project" }],
                expiresAt: "2099-01-01T00:00:00.000Z",
                lastAccessedAt: now,
                principal: "client",
            },
            {
                ...makeContextRecord("ctx-project-b", "active", "beta"),
                createdAt: now,
                environments: [{ instance: "beta", workspace: "/workspace/project" }],
                expiresAt: "2099-01-01T00:00:00.000Z",
                lastAccessedAt: now,
                principal: "client",
            },
        ]);
        harness.store.setSelectedPage("messages");
        harness.store.setSidebarLevel("section");
        harness.store.setFocusScope("sidebarContext");

        const project = sidebarOf(harness).context.items.find(
            (entry) => entry.target.kind === "messageProject",
        );
        assert.equal(project?.target.kind, "messageProject");
        if (project?.target.kind !== "messageProject") return;
        assert.deepEqual(project.target.ctxIds.sort(), ["ctx-project-a", "ctx-project-b"]);
        harness.store.setSidebarCursor({ id: project.id, kind: "context" });

        assert.equal(
            await harness.commandDispatcher.dispatch({ type: "messages.hideFocused" }),
            true,
        );
        assert.deepEqual(patches, [
            { hiddenContexts: { "ctx-project-a": true, "ctx-project-b": true } },
        ]);

        harness.domains.setMessagePreferences({
            ...harness.domains.messagePreferences.state.preferences,
            hiddenContexts: { "ctx-project-a": true, "ctx-project-b": true },
        });
        harness.store.setMessageScope("hidden");
        const hiddenProject = sidebarOf(harness).context.items.find(
            (entry) => entry.target.kind === "messageProject",
        );
        assert.equal(hiddenProject?.target.kind, "messageProject");
        if (hiddenProject?.target.kind !== "messageProject") return;
        harness.store.setSidebarCursor({ id: hiddenProject.id, kind: "context" });

        assert.equal(
            await harness.commandDispatcher.dispatch({ type: "messages.restoreFocused" }),
            true,
        );
        assert.deepEqual(patches[1], {
            hiddenContexts: { "ctx-project-a": null, "ctx-project-b": null },
        });
    });

    test("Comment submit remains writable when Context becomes disabled after editing starts", async () => {
        const sent: Array<{ ctxId: string; text: string }> = [];
        const harness = createHarness({
            onContextMessage: async (_i, ctxId, text) => {
                sent.push({ ctxId, text });
            },
        });
        enableContextMessageMcp(harness);
        harness.domains.setContexts([tuiContextRecord("ctx-race", "active")]);
        harness.domains.setMessages("alpha", [
            {
                createdAt: "2026-08-06T12:00:00.000Z",
                ctxId: "ctx-race",
                id: "message-race-history",
                instance: "alpha",
                status: "delivered",
                text: "existing message",
            },
        ]);
        enterAuditContext(harness, "ctx-race");
        await harness.press("m");
        await harness.dispatch({ type: "contextMessage.edit" });
        await harness.press("send across lifecycle change");

        harness.domains.setContexts([tuiContextRecord("ctx-race", "disabled")]);
        await harness.press("", { return: true });

        assert.deepEqual(sent, [{ ctxId: "ctx-race", text: "send across lifecycle change" }]);
        assert.equal(readContextMessageDraft(harness.store.getState(), "alpha", "ctx-race"), "");
        assert.equal(
            harness.store.getState().interaction.screenStatusByPage.audit,
            "Comment queued.",
        );
    });

    test("Goals owns final objective presentation and does not leak it into Instances", async () => {
        const harness = createHarness();
        harness.domains.setGoals("alpha", [
            {
                goalId: "goal-visible",
                objective: "Ship Workspace recovery",
                status: "active",
                revision: 4,
            },
        ]);
        harness.store.setSelectedPage("instances");
        assert.equal(
            boxIdsOf(harness).some((id) => id.startsWith("goal:")),
            false,
        );
        harness.store.setSelectedPage("goals");
        assert.deepEqual(boxIdsOf(harness), ["goal:goal-visible"]);
    });

    test("shifted number shortcuts switch the selected instance without coupling Instances box focus", async () => {
        const harness = createHarness();
        await harness.press("@", { shift: true });
        assert.equal(harness.store.getState().ui.selectedInstance, "beta");
        assert.equal(harness.store.getState().interaction.sidebarCursor?.kind, "instance");
        assert.equal(harness.store.getState().interaction.sidebarCursor?.id, "beta");

        await harness.press("1");
        await harness.press("", { tab: true });
        await harness.press("", { downArrow: true });
        assert.equal(harness.store.getState().ui.mainFocusId, "instance:alpha");
        assert.equal(harness.store.getState().ui.selectedInstance, "beta");
    });

    test("instance lifecycle buttons are disabled from runtime and command state", async () => {
        const harness = createHarness();
        await harness.press("", { tab: true });
        await harness.press("", { downArrow: true });
        await harness.press(" ");
        let alpha = boxOf(harness, "instance:alpha")!;
        assert.notEqual(
            alpha.expandedLines.find((line) => line.id?.endsWith(":button:restart"))?.disabled,
            true,
        );
        assert.notEqual(
            alpha.expandedLines.find((line) => line.id?.endsWith(":button:stop"))?.disabled,
            true,
        );

        harness.store.upsertCommand({
            commandId: "busy-alpha",
            sourcePanel: "instances",
            startedAt: "2026-07-10T00:00:00.000Z",
            status: "running",
            targetInstance: "alpha",
            title: "Restart Worker: alpha",
        });
        alpha = boxOf(harness, "instance:alpha")!;
        assert.equal(
            alpha.expandedLines.find((line) => line.id?.endsWith(":button:restart"))?.disabled,
            true,
        );
        assert.equal(
            alpha.expandedLines.find((line) => line.id?.endsWith(":button:stop"))?.disabled,
            true,
        );

        harness.store.setSelectedDetailLine(
            "instances:alpha:instance",
            "instance:alpha:button:restart",
        );
        await harness.dispatch({ type: "focus.activate" });
        assert.deepEqual(harness.instanceActions(), []);
    });

    test("instance stop confirmation targets the focused instance when another is selected", async () => {
        const harness = createHarness();
        harness.domains.setRuntime("beta", {
            snapshot: {
                connectionState: "connected",
                daemonState: "running",
                lastSeq: 14,
                name: "beta",
                ready: true,
                status: "ready",
            },
        });
        harness.store.setSelectedInstance("beta");
        harness.store.setSelectedInstance("alpha");
        await activateDetail(harness, "instance:beta", "instance:beta:button:stop");
        assert.equal(overlayOf(harness)?.kind, "confirmation");
        assert.deepEqual(harness.instanceActions(), []);
        await acceptConfirm(harness);
        assert.deepEqual(harness.instanceActions(), [{ action: "stop", instance: "beta" }]);
        assert.equal(harness.store.getState().ui.selectedInstance, "alpha");
    });

    test("mouse hit regions follow the rendered sidebar, boxes, and overlays", () => {
        const harness = createHarness();
        const viewport = { columns: 120, rows: 40 };
        const initialRegions = buildTuiHitRegions(
            harness.store.getState(),
            harness.domains.reader,
            viewport,
        );
        const pageRegion = initialRegions.find(
            (region) => region.target.kind === "context" && region.target.id === "config",
        )!;
        const instanceRegion = initialRegions.find(
            (region) => region.target.kind === "instance" && region.target.id === "alpha",
        )!;
        const boxRegion = initialRegions.find(
            (region) =>
                region.target.kind === "boxTitle" && region.target.boxId === "create-instance",
        )!;
        const scrollRegion = initialRegions.find(
            (region) => region.target.kind === "scrollViewport",
        )!;

        assert.deepEqual(
            hitTargetAt(initialRegions, pageRegion.x, pageRegion.y),
            pageRegion.target,
        );
        assert.deepEqual(
            hitTargetAt(initialRegions, instanceRegion.x, instanceRegion.y),
            instanceRegion.target,
        );
        assert.deepEqual(hitTargetAt(initialRegions, boxRegion.x, boxRegion.y), boxRegion.target);
        assert.equal(
            boxRegion.width,
            tuiMainLayoutMetrics(viewport.columns, viewport.rows).contentWidth,
        );

        harness.store.setPanelError(
            "instances:alpha",
            createRemoteError({
                code: "control.failed",
                message: "rendered error",
                retryable: false,
            }),
        );
        const erroredRegions = buildTuiHitRegions(
            harness.store.getState(),
            harness.domains.reader,
            viewport,
        );
        const shiftedBoxRegion = erroredRegions.find(
            (region) =>
                region.target.kind === "boxTitle" && region.target.boxId === "create-instance",
        )!;
        const erroredScrollRegion = erroredRegions.find(
            (region) => region.target.kind === "scrollViewport",
        )!;
        assert.equal(shiftedBoxRegion.y, boxRegion.y + 4);
        assert.equal(erroredScrollRegion.height, scrollRegion.height - 4);

        harness.store.pushOverlay({
            body: "Proceed with this operation?",
            cancelLabel: "Cancel",
            confirmIntent: { type: "screen.toggle" },
            confirmLabel: "Proceed",
            kind: "confirmation",
            selectedAction: "cancel",
            title: "Confirm operation",
        });
        const confirmationRegions = buildTuiHitRegions(
            harness.store.getState(),
            harness.domains.reader,
            viewport,
        );
        assert.deepEqual(
            confirmationRegions
                .filter((region) => region.target.kind === "overlayAction")
                .map((region) =>
                    region.target.kind === "overlayAction"
                        ? `${region.target.overlay}:${region.target.action}`
                        : "",
                ),
            ["confirmation:cancel", "confirmation:confirm"],
        );

        harness.store.popOverlay();
        harness.store.pushOverlay({
            approvalId: "approval-1",
            instance: "alpha",
            kind: "approval",
            selectedAction: "back",
        });
        const approvalRegions = buildTuiHitRegions(
            harness.store.getState(),
            harness.domains.reader,
            viewport,
        );
        assert.deepEqual(
            approvalRegions
                .filter((region) => region.target.kind === "overlayAction")
                .map((region) =>
                    region.target.kind === "overlayAction"
                        ? `${region.target.overlay}:${region.target.action}`
                        : "",
                ),
            ["approval:back", "approval:input", "approval:deny", "approval:approve"],
        );
    });

    test("expanded box hit regions follow wrapped line ids", () => {
        const harness = createHarness();
        harness.store.setSelectedPage("help");
        const navigation = selectMainScreenModel(
            harness.store.getState(),
            harness.domains.reader,
        ).boxes.find((box) => box.id === "help-navigation")!;
        harness.store.toggleExpanded(navigation.expandedKey);
        const expanded = selectMainScreenModel(
            harness.store.getState(),
            harness.domains.reader,
        ).boxes.find((box) => box.id === "help-navigation")!;
        assert.equal(expanded.expanded, true);
        assert.equal(
            expanded.expandedLines.some((line) => line.text.includes("1-9 open feature pages")),
            true,
        );

        const bodyTargets = buildTuiHitRegions(harness.store.getState(), harness.domains.reader, {
            columns: 70,
            rows: 40,
        })
            .filter(
                (region) =>
                    region.target.kind === "boxBody" && region.target.boxId === "help-navigation",
            )
            .sort((left, right) => left.y - right.y)
            .map((region) => region.target as Extract<TuiHitTarget, { kind: "boxBody" }>);

        assert.ok(bodyTargets.length > 0);
        const knownLineIds = new Set(expanded.expandedLines.map((line) => line.id));
        for (const target of bodyTargets) {
            assert.notEqual(target.lineId, undefined);
            assert.equal(knownLineIds.has(target.lineId!), true);
        }

        const orderedLineIds = bodyTargets
            .map((target) => target.lineId)
            .filter((lineId, index, all) => lineId !== all[index - 1]);
        assert.deepEqual(
            orderedLineIds,
            expanded.expandedLines.slice(0, orderedLineIds.length).map((line) => line.id),
        );
    });

    test("space expands a box without blocking main box navigation", async () => {
        const harness = createHarness();
        harness.store.setFocusScope("mainBoxes");
        harness.store.setMainFocusId("instance:alpha");

        await harness.press(" ");
        assert.equal(
            selectMainScreenModel(harness.store.getState(), harness.domains.reader).boxes.find(
                (box) => box.id === "instance:alpha",
            )?.expanded,
            true,
        );

        await harness.press(" ");
        await harness.press("", { downArrow: true });
        assert.equal(harness.store.getState().ui.mainFocusId, "instance:beta");
    });
    test("box rendering wraps Unicode text by terminal display width", () => {
        assert.deepEqual(wrapTerminalText("配置 😀 long-value", 8), ["配置 😀", "long-val", "ue"]);

        const lines = renderExpandableBoxLines(
            {
                collapsedLines: [{ text: "01234567890123456789012345" }],
                enterable: false,
                expandable: true,
                expanded: false,
                expandedKey: "test",
                expandedLines: [],
                focused: false,
                id: "test",
                status: "normal",
                title: "测试",
            },
            24,
        );

        assert.equal(lines.length, 4);
        assert.equal(lines[1]?.text, "│ 012345678901234567890123 │");
        assert.equal(lines[2]?.text, "│ 45                       │");
    });

    test("only real editable fields render with the shared underline affordance", () => {
        const editable = fieldLine("workspace", "Workspace", "/workspace");
        const lines = renderExpandableBoxLines(
            {
                collapsedLines: [{ text: "summary" }],
                enterable: false,
                expandable: true,
                expanded: true,
                expandedKey: "editor",
                expandedLines: [editable, { id: "runtime", text: "Runtime            running" }],
                focused: true,
                id: "editor",
                selectedDetailLineId: "field:workspace",
                status: "normal",
                title: "Configuration",
            },
            80,
        );

        const editableLine = lines.find((line) => line.key.includes("field:workspace"));
        const readOnlyLine = lines.find((line) => line.key.includes("runtime"));
        assert.equal(
            editableLine?.segments?.some(
                (segment) => segment.text.includes("/workspace") && segment.underline === true,
            ),
            true,
        );
        assert.equal(
            editableLine?.segments?.some(
                (segment) => segment.text.includes("Workspace") && segment.underline === true,
            ),
            false,
        );
        assert.equal(
            readOnlyLine?.segments?.some((segment) => segment.underline === true) ?? false,
            false,
        );
    });

    test("choice fields underline the whole selector and blink it while editing", () => {
        const choice = choiceLine("enabled", "enabled", true);
        const base = {
            collapsedLines: [{ text: "summary" }] as const,
            enterable: false,
            expandable: true,
            expanded: true,
            expandedKey: "choice-editor",
            focused: true,
            id: "choice-editor",
            selectedDetailLineId: "field:enabled",
            status: "normal" as const,
            title: "Configuration",
        };

        const browsing = renderExpandableBoxLines({ ...base, expandedLines: [choice] }, 80).find(
            (line) => line.key.includes("field:enabled"),
        );
        assert.equal(
            browsing?.segments?.some(
                (segment) => segment.text === "<true>" && segment.underline === true,
            ),
            true,
        );

        const visible = renderExpandableBoxLines(
            {
                ...base,
                expandedLines: [{ ...choice, editing: true, cursorVisible: true }],
            },
            80,
        ).find((line) => line.key.includes("field:enabled"));
        assert.deepEqual(
            visible?.segments
                ?.filter((segment) => segment.underline === true)
                .map((segment) => segment.text),
            ["<true>"],
        );

        const hidden = renderExpandableBoxLines(
            {
                ...base,
                expandedLines: [{ ...choice, editing: true, cursorVisible: false }],
            },
            80,
        ).find((line) => line.key.includes("field:enabled"));
        assert.equal(
            hidden?.segments?.some((segment) => segment.underline === true) ?? false,
            false,
        );
    });

    test("box borders encode result status and retain severity while focused", () => {
        const base = {
            collapsedLines: [{ text: "summary" }] as const,
            enterable: false,
            expandable: true,
            expanded: false,
            expandedKey: "test",
            expandedLines: [],
            id: "test",
            title: "Result",
        };

        const ready = renderExpandableBoxLines({ ...base, focused: false, status: "ready" }, 24)[0];
        const failed = renderExpandableBoxLines(
            { ...base, focused: false, status: "failed" },
            24,
        )[0];
        assert.notEqual(ready?.color, failed?.color);
        const focused = renderExpandableBoxLines(
            { ...base, focused: true, severity: "danger", status: "pending" },
            24,
        )[0]!;
        assert.notEqual(focused.backgroundColor, undefined);
        assert.notEqual(focused.color, undefined);
        assert.equal(
            renderExpandableBoxLines(
                {
                    ...base,
                    focused: true,
                    severity: "danger",
                    status: "pending",
                },
                24,
            )[1]?.backgroundColor,
            focused.backgroundColor,
        );
    });

    test("narrow terminals use compact navigation and reject unsupported sizes", () => {
        const fullLayout = tuiLayoutMetrics(120);
        const fullGeometry = tuiMainLayoutMetrics(120, 20);
        assert.equal(fullLayout.mode, "full");
        assert.equal(fullGeometry.contentWidth, fullLayout.mainPanelWidth - 4);
        assert.equal(mainBoxInnerWidth(120) + 4, fullGeometry.contentWidth);
        const boxLines = renderExpandableBoxLines(
            {
                collapsedLines: [{ text: "summary" }],
                enterable: false,
                expandable: true,
                expanded: false,
                expandedKey: "width-contract",
                expandedLines: [],
                focused: false,
                id: "width-contract",
                status: "ready",
                title: "Width contract",
            },
            mainBoxInnerWidth(120),
        );
        assert.ok(boxLines.every((line) => line.text.length === fullGeometry.contentWidth));
        assert.equal(tuiLayoutMetrics(80).mode, "compact");
        assert.equal(mainBoxInnerWidth(80), 72);
        assert.equal(isTerminalSizeSupported(80, 20), true);
        assert.equal(isTerminalSizeSupported(59, 20), false);
        assert.equal(isTerminalSizeSupported(80, 13), false);

        const harness = createHarness();
        assert.deepEqual(
            buildTuiHitRegions(harness.store.getState(), harness.domains.reader, {
                columns: 59,
                rows: 20,
            }),
            [],
        );
        const compactRegions = buildTuiHitRegions(
            harness.store.getState(),
            harness.domains.reader,
            {
                columns: 80,
                rows: 20,
            },
        );
        assert.ok(
            compactRegions.some(
                (region) => region.target.kind === "context" && region.target.id === "overview",
            ),
        );
        assert.ok(compactRegions.some((region) => region.target.kind === "instance"));
    });

    test("main box focus activates the main panel from the sidebar", () => {
        const harness = createHarness();

        const moved = harness.focusManager.setFocus({
            id: "instance:alpha",
            kind: "box",
        });

        assert.equal(moved, true);
        assert.equal(harness.store.getState().interaction.focusScope, "mainBoxes");
        assert.equal(harness.store.getState().ui.mainFocusId, "instance:alpha");
    });

    test("left and right arrows switch between the sidebar and main panel", async () => {
        const harness = createHarness();

        await harness.press("", { rightArrow: true });
        assert.equal(harness.store.getState().interaction.focusScope, "mainBoxes");

        await harness.press("", { leftArrow: true });
        assert.equal(harness.store.getState().interaction.focusScope, "sidebarContext");
    });

    test("Create flow uses a wizard with focusable fields and command buttons", async () => {
        const harness = createHarness();

        await openCreateWizard(harness);

        assert.equal(harness.store.getState().interaction.focusScope, "wizard");
        assert.equal(harness.store.getState().ui.mainFocusId, "create-wizard");
        const wizard = selectMainScreenModel(harness.store.getState(), harness.domains.reader)
            .boxes[0];
        assert.equal(
            harness.store.getState().interaction.selectedDetailLineIds[
                "instances:all:create-wizard"
            ],
            wizard?.expandedLines[2]?.id,
        );
        await harness.press("", { upArrow: true });
        assert.equal(
            harness.store.getState().interaction.selectedDetailLineIds[
                "instances:all:create-wizard"
            ],
            wizard?.expandedLines[1]?.id,
        );
        await harness.press("", { upArrow: true });
        assert.equal(
            harness.store.getState().interaction.selectedDetailLineIds[
                "instances:all:create-wizard"
            ],
            wizard?.expandedLines[0]?.id,
        );
        assert.equal(
            wizard?.expandedLines.some((line) => line.id?.includes(":field:name")),
            true,
        );
        assert.equal(
            wizard?.expandedLines.some((line) => line.id?.includes(":button:validate")),
            true,
        );
        assert.equal(
            wizard?.expandedLines.some((line) => line.id?.includes(":button:create")),
            true,
        );
        assert.equal(
            wizard?.expandedLines.some((line) => line.id?.includes(":button:cancel")),
            true,
        );
    });

    test("create wizard provider and container choices replace incompatible fields", async () => {
        const harness = createHarness();
        await openCreateWizard(harness);
        const expandedKey = "instances:all:create-wizard";
        harness.store.setFormDraft(
            "create",
            {
                approvalPolicy: { mode: "disabled" },
                container: {
                    containerName: "stale",
                    image: "stale",
                    mode: "existingImage",
                },
                enabled: true,
                extensions: {},
                mcp: { auth: "none", enabled: true },
                name: "choice-test",
                provider: "local",
                security: { mode: "disabled" },
                ssh: { command: "stale" },
            },
            true,
        );
        harness.store.setSelectedDetailLine(expandedKey, "create-wizard:field:provider");

        await harness.dispatch({
            direction: "right",
            type: "editor.cursorMove",
        });
        let draft = harness.store.getState().ui.formDrafts.create as Record<string, JsonValue>;
        assert.equal(draft.provider, "ssh");
        assert.deepEqual(draft.ssh, { command: "" });
        assert.equal(draft.container, undefined);

        await harness.dispatch({
            direction: "right",
            type: "editor.cursorMove",
        });
        draft = harness.store.getState().ui.formDrafts.create as Record<string, JsonValue>;
        assert.equal(draft.provider, "docker");
        assert.equal(draft.ssh, undefined);
        assert.deepEqual(draft.container, {
            containerName: "devshell-choice-test",
            image: "",
            mode: "preset",
            preset: "",
        });

        harness.store.setEditor({
            ...harness.store.getState().interaction.editor!,
            step: 2,
        });
        harness.store.setSelectedDetailLine(expandedKey, "create-wizard:field:container.mode");
        await harness.dispatch({
            direction: "right",
            type: "editor.cursorMove",
        });
        draft = harness.store.getState().ui.formDrafts.create as Record<string, JsonValue>;
        assert.deepEqual(draft.container, {
            build: { context: "", tag: "devshell-choice-test:latest" },
            containerName: "devshell-choice-test",
            mode: "dockerfile",
        });
    });

    test("wizard validation keeps the draft and reports the control error", async () => {
        const harness = createHarness({
            onValidateInstanceCreateDraft: async () => {
                throw new Error("name is required");
            },
        });

        await openCreateWizard(harness);
        harness.store.setFormDraft("create", {
            enabled: true,
            mcp: { enabled: true },
            name: "alpha",
            provider: "reverse",
            security: { mode: "disabled" },
        });
        await harness.dispatch({ type: "editor.validate" });

        assert.equal(harness.store.getState().interaction.focusScope, "wizard");
        assert.equal(harness.store.getState().interaction.editor?.error, "name is required");
        assert.notEqual(harness.store.getState().ui.formDrafts.create, undefined);
    });

    test("editing a field supports backspace, cursor movement, and inline cursor rendering", async () => {
        const harness = createHarness();

        await openCreateWizard(harness);
        await harness.press("", { return: true });
        await harness.press("a");
        await harness.press("b");
        await harness.press("c");
        await harness.press("d");
        await harness.press("", { leftArrow: true });
        await harness.press("", { leftArrow: true });
        await harness.press("", { backspace: true });
        await harness.press("", { delete: true });
        await harness.press("", { leftArrow: true });
        await harness.press("z");

        assert.equal(
            (
                harness.store.getState().ui.formDrafts.create as {
                    name?: unknown;
                }
            ).name,
            "zad",
        );
        const wizard = selectMainScreenModel(harness.store.getState(), harness.domains.reader)
            .boxes[0];
        const selectedLine = renderExpandableBoxLines(wizard!, 80).find((line) =>
            line.key.includes(wizard?.selectedDetailLineId ?? "missing"),
        );
        const cursors =
            selectedLine?.segments?.filter((segment) => segment.underline === true) ?? [];
        assert.equal(cursors.length, 1);
        assert.equal(cursors[0]?.text.length, 1);
        assert.equal(
            wizard?.expandedLines.some((line) => line.text.includes("█")),
            false,
        );
    });

    test("wizard normalizes friendly container mode labels before control validation", async () => {
        let validatedMode: unknown;
        const harness = createHarness({
            onValidateInstanceCreateDraft: async (draft) => {
                validatedMode = draft.container?.mode;
                return instanceCreateSummary(draft);
            },
        });

        await openCreateWizard(harness);
        harness.store.setFormDraft("create", {
            container: {
                containerName: "alpha-container",
                mode: "Existing stopped container",
            },
            name: "alpha",
            provider: "docker",
        });
        await harness.dispatch({ type: "editor.validate" });

        assert.equal(validatedMode, "existingStoppedContainer");
        assert.equal(
            (
                harness.store.getState().ui.formDrafts.create as {
                    container?: { mode?: unknown };
                }
            ).container?.mode,
            "existingStoppedContainer",
        );
    });

    test("config validation errors render in the active field box", async () => {
        const harness = createHarness({
            onValidateConfigDraft: async () => {
                throw new Error("provider configuration is invalid");
            },
        });

        await harness.press("2");
        await harness.press("", { tab: true });
        await harness.press(" ");
        await harness.press("", { downArrow: true });
        await harness.press("", { return: true });
        await harness.press("s", { ctrl: true });

        const configuration = selectMainScreenModel(
            harness.store.getState(),
            harness.domains.reader,
        ).boxes.find((box) => box.id === "configuration");
        assert.equal(
            configuration?.expandedLines.some(
                (line) => line.text === "error: provider configuration is invalid",
            ),
            true,
        );
        assert.equal(configuration?.status, "failed");

        harness.store.setMainFocusId("configuration-actions");
        const actions = expandBox(harness, "configuration-actions");
        assert.equal(
            actions.expandedLines.some(
                (line) => line.text === "error: provider configuration is invalid",
            ),
            true,
        );
        assert.equal(actions.status, "failed");
    });

    test("config choices use angle selectors and replace incompatible provider fields", async () => {
        const harness = createHarness();
        harness.store.setSelectedPage("config");
        openEditorForBox(harness, "config", "configuration");
        harness.store.setFormDraft("config:alpha", {
            approvalPolicy: { mode: "ask" },
            enabled: true,
            mcp: { enabled: true, path: "/alpha/mcp" },
            name: "alpha",
            provider: "ssh",
            security: { mode: "disabled" },
            ssh: { command: "ssh alpha.example" },
        });

        const general = expandBox(harness, "configuration");
        const security = expandBox(harness, "security");
        assert.equal(
            general.expandedLines.some((line) => line.editableValue?.value === "ssh"),
            true,
        );
        assert.equal(
            security.expandedLines.some((line) => line.editableValue?.value === "disabled"),
            true,
        );
        assert.equal(
            security.expandedLines.some((line) => line.editableValue?.value === "ask"),
            true,
        );

        const provider = general.expandedLines.find((line) => line.editableValue?.value === "ssh");
        assert.ok(provider?.id);
        harness.store.setMainFocusId(general.id);
        harness.store.setFocusScope("form");
        harness.store.setSelectedDetailLine(general.expandedKey, provider.id);
        await harness.press("", { leftArrow: true });
        const switched = harness.store.getState().ui.formDrafts["config:alpha"] as {
            container?: unknown;
            dockerBinary?: unknown;
            provider?: unknown;
            ssh?: { command?: unknown };
        };
        assert.equal(switched.provider, "local");
        assert.equal(switched.container, undefined);
        assert.equal(switched.dockerBinary, undefined);
        assert.equal(switched.ssh, undefined);
    });
    test("config exposes reload, save-only, and save-and-restart semantics", () => {
        const harness = createHarness();
        harness.store.setSelectedPage("config");
        openEditorForBox(harness, "config", "configuration");

        let actions = expandBox(harness, "configuration-actions");
        assert.notEqual(actions.status, "failed");
        assert.equal(
            actions.expandedLines.some((line) => line.id?.endsWith(":button:reload")),
            true,
        );
        assert.equal(
            actions.expandedLines.some((line) => line.id?.endsWith(":button:save")),
            true,
        );
        assert.equal(
            actions.expandedLines.some((line) => line.id?.endsWith(":button:save-restart")),
            true,
        );

        harness.store.setFormDraft("config:alpha", {
            ...(harness.store.getState().ui.formDrafts["config:alpha"] as Record<string, unknown>),
            provider: "ssh",
        });
        actions = expandBox(harness, "configuration-actions");
        assert.equal(actions.status, "warning");
        assert.equal(
            actions.expandedLines.find((line) => line.id?.endsWith(":button:save"))?.disabled,
            true,
        );
    });
    test("config keyboard focus reaches Save & Restart from an edited Logs box", async () => {
        const updates: Array<Record<string, unknown>> = [];
        const harness = createHarness({
            onConfigUpdate: async (value) => {
                updates.push(value);
                return {};
            },
        });
        const view = harness.domains.config.state.view!;
        harness.domains.setConfig({
            ...view,
            restartControlRequired: false,
            instances: (view.instances as JsonValue[]).map((entry) => {
                const record = entry as Record<string, JsonValue>;
                return record.name === "alpha"
                    ? {
                          ...record,
                          logs: {
                              eventBufferSize: 500,
                              maxBytes: 16_777_216,
                              retentionDays: 7,
                          },
                          security: {
                              effectiveMode: "workspace",
                              mode: "workspace",
                          },
                      }
                    : entry;
            }),
        });
        harness.store.setSelectedPage("config");
        const logs = expandBox(harness, "logs");
        const retention = logs.expandedLines.find(
            (line) => line.id === "logs:field:logs.retentionDays",
        );
        assert.ok(retention?.id);
        harness.store.setMainFocusId(logs.id);
        harness.store.setFocusScope("boxDetail");
        harness.store.setSelectedDetailLine(logs.expandedKey, retention.id);

        await harness.dispatch({ type: "focus.activate" });
        assert.equal(harness.store.getState().interaction.focusScope, "form");
        const actions = selectMainScreenModel(
            harness.store.getState(),
            harness.domains.reader,
        ).boxes.find((box) => box.id === "configuration-actions");
        assert.equal(actions?.expanded, true);

        await harness.press("", { return: true });
        await harness.press("", { backspace: true });
        await harness.press("7");
        assert.equal(harness.store.getState().ui.dirtyForms["config:alpha"], false);
        const actionsView = selectMainScreenModel(
            harness.store.getState(),
            harness.domains.reader,
        ).boxes.find((box) => box.id === "configuration-actions");

        await harness.press("", { backspace: true });
        await harness.press("8");
        assert.equal(
            selectMainScreenModel(harness.store.getState(), harness.domains.reader)
                .boxes.find((box) => box.id === "configuration-actions")
                ?.expandedLines.some((line) => line.text.includes("effectiveMode")),
            false,
        );

        for (let index = 0; index < 4; index += 1) {
            await harness.press("", { tab: true });
        }
        assert.equal(harness.store.getState().ui.mainFocusId, "configuration-actions");
        assert.equal(
            harness.store.getState().interaction.selectedDetailLineIds[actions!.expandedKey],
            "configuration-actions:button:save-restart",
        );

        await harness.press("", { return: true });
        assert.equal(updates.length, 1);
        assert.equal(JSON.stringify(updates[0]).includes("effectiveMode"), false);
        assert.equal(JSON.stringify(updates[0]).includes("restartControlRequired"), false);
        assert.deepEqual(harness.instanceActions(), [
            { action: "stop", instance: "alpha" },
            { action: "start", instance: "alpha" },
        ]);
        assert.equal(harness.store.getState().ui.dirtyForms["config:alpha"], false);
    });
    test("failed Save & Restart restores a previously running instance", async () => {
        const harness = createHarness({
            onConfigUpdate: async () => {
                throw new Error("configuration transaction failed");
            },
        });
        harness.store.setSelectedPage("config");
        openEditorForBox(harness, "config", "configuration");
        harness.store.setFormDraft("config:alpha", {
            ...(harness.store.getState().ui.formDrafts["config:alpha"] as Record<
                string,
                JsonValue
            >),
            provider: "ssh",
            ssh: { command: "ssh alpha" },
        });

        const actions = expandBox(harness, "configuration-actions");
        harness.store.setMainFocusId(actions.id);
        harness.store.setFocusScope("form");
        harness.store.setSelectedDetailLine(
            actions.expandedKey,
            "configuration-actions:button:save-restart",
        );
        await harness.dispatch({ type: "focus.activate" });

        assert.deepEqual(harness.instanceActions(), [
            { action: "stop", instance: "alpha" },
            { action: "start", instance: "alpha" },
        ]);
        assert.match(
            harness.store.getState().interaction.editor?.error ?? "",
            /configuration transaction failed/u,
        );
        assert.equal(harness.store.getState().ui.dirtyForms["config:alpha"], true);
    });

    test("config omits the retired model-extensions allowlist box", () => {
        const harness = createHarness();
        harness.store.setSelectedPage("config");
        const boxes = selectMainScreenModel(harness.store.getState(), harness.domains.reader).boxes;
        assert.equal(
            boxes.some((box) => box.id === "model-extensions"),
            false,
        );
    });

    for (const tc of [
        {
            name: "config exposes Workspace enablement as a hot-applied choice",
            field: ":field:workspace.enabled",
            initial: "true",
            read: (w?: { enabled?: boolean; inlineToolCalls?: boolean }) => w?.enabled,
            after: false,
        },
        {
            name: "config exposes Inline ToolCall UI as an explicit disabled-by-default choice",
            field: ":field:workspace.inlineToolCalls",
            initial: "false",
            read: (w?: { enabled?: boolean; inlineToolCalls?: boolean }) => w?.inlineToolCalls,
            after: true,
        },
    ]) {
        test(tc.name, async () => {
            const harness = createHarness();
            harness.store.setSelectedPage("config");
            openEditorForBox(harness, "config", "workspace");
            const workspace = expandBox(harness, "workspace");
            const line = workspace.expandedLines.find((entry) => entry.id?.includes(tc.field));
            assert.equal(line?.editableValue?.value, tc.initial);
            assert.ok(line?.id);
            harness.store.setMainFocusId("workspace");
            harness.store.setFocusScope("form");
            harness.store.setSelectedDetailLine(workspace.expandedKey, line.id);
            await harness.dispatch({ direction: "right", type: "editor.cursorMove" });
            const draft = harness.store.getState().ui.formDrafts["config:alpha"] as {
                workspace?: { enabled?: boolean; inlineToolCalls?: boolean };
            };
            assert.equal(tc.read(draft.workspace), tc.after);
        });
    }

    test("self-managed reverse hides Control lifecycle actions and requires remote restart for rebuild changes", () => {
        const harness = createHarness();
        const configView = harness.domains.config.state.view!;
        const reverseSnapshot = {
            connectionState: "connected",
            daemonState: "running",
            lastSeq: 1,
            name: "reverse-mac",
            ready: true,
            reverse: {
                availability: "online",
                enrollmentState: "enrolled",
                managementMode: "selfManaged",
                transport: "sse",
            },
            status: "ready",
        };
        harness.domains.setInstances([
            {
                enabled: true,
                homeDirectory: undefined,
                mcpEnabled: true,
                name: "reverse-mac",
                snapshot: reverseSnapshot,
            },
        ]);
        harness.domains.setConfig({
            ...configView,
            instances: [
                ...((configView.instances as JsonValue[]) ?? []),
                {
                    enabled: true,
                    extensions: {},
                    logs: { retentionDays: 7 },
                    mcp: {
                        auth: "none",
                        enabled: true,
                        path: "/reverse-mac/mcp",
                    },
                    name: "reverse-mac",
                    provider: "reverse",
                    security: { mode: "disabled" },
                },
            ],
        });
        harness.domains.setRuntime("reverse-mac", {
            snapshot: reverseSnapshot,
        });
        harness.store.setSelectedInstance("reverse-mac");

        harness.store.setSelectedPage("instances");
        const instanceBox = expandBox(harness, "instance:reverse-mac");
        assert.equal(
            instanceBox.expandedLines.some((line) => line.id?.endsWith(":button:stop")),
            false,
        );
        assert.equal(
            instanceBox.expandedLines.some((line) => line.id?.endsWith(":button:restart")),
            false,
        );
        assert.equal(
            instanceBox.expandedLines.some((line) => /lifecycle.*remote machine/iu.test(line.text)),
            true,
        );

        harness.store.setSelectedPage("config");
        openEditorForBox(harness, "config", "logs");
        harness.store.setFormDraft("config:reverse-mac", {
            ...(harness.store.getState().ui.formDrafts["config:reverse-mac"] as Record<
                string,
                JsonValue
            >),
            logs: { retentionDays: 8 },
        });
        const actions = expandBox(harness, "configuration-actions");
        assert.equal(
            actions.expandedLines.find((line) => line.id?.endsWith(":button:save"))?.disabled,
            true,
        );
        assert.equal(
            actions.expandedLines.find((line) => line.id?.endsWith(":button:save-restart"))
                ?.disabled,
            true,
        );
        assert.equal(
            actions.expandedLines.some((line) =>
                /stop.*remote.*save.*start.*remote/iu.test(line.text),
            ),
            true,
        );
    });
    test("config exposes container and tool scheduler settings", () => {
        const harness = createHarness();
        harness.store.setSelectedPage("config");
        harness.store.setFormDraft("config:alpha", {
            container: {
                build: {
                    context: "/workspace/alpha",
                    dockerfile: "Dockerfile.dev",
                },
                env: { API_TOKEN: "secret" },
                mode: "dockerfile",
                mounts: [{ source: "/host", target: "/container" }],
            },
            dockerBinary: "/usr/bin/docker",
            enabled: true,
            extensions: {},
            logs: {
                eventBufferSize: 100,
                maxBytes: 67_108_864,
                retentionDays: 7,
            },
            mcp: {
                enabled: true,
                path: "/alpha/mcp",
            },
            name: "alpha",
            provider: "docker",
            security: { mode: "disabled" },
            tools: {
                scheduler: {
                    maxRunning: 2,
                    queueDepth: 8,
                    queueTimeoutMs: 3000,
                },
            },
        });

        const provider = expandBox(harness, "provider");
        const runtime = expandBox(harness, "tool-runtime");
        const logs = expandBox(harness, "logs");
        assert.equal(
            provider.expandedLines.some((line) => line.text.includes("Dockerfile.dev")),
            true,
        );
        assert.equal(
            provider.expandedLines.some((line) => line.text.includes("/workspace/alpha")),
            true,
        );
        assert.equal(
            provider.expandedLines.some((line) => line.editableValue?.value === "dockerfile"),
            true,
        );
        assert.equal(
            provider.expandedLines.some((line) => line.text.includes("/usr/bin/docker")),
            true,
        );
        assert.equal(
            provider.expandedLines.some((line) => line.text.includes("podmanBinary")),
            false,
        );
        assert.equal(
            provider.expandedLines.some((line) =>
                line.text.includes('[{"source":"/host","target":"/container"}]'),
            ),
            true,
        );
        assert.equal(
            provider.expandedLines.some((line) => line.text.includes("API_TOKEN=secret")),
            false,
        );
        const mcp = expandBox(harness, "mcp");
        assert.equal(
            mcp.expandedLines.some((line) => line.id?.includes(":field:mcp.path")),
            false,
        );
        assert.equal(
            mcp.expandedLines.some((line) => line.text.includes("/alpha/mcp")),
            true,
        );
        assert.equal(
            runtime.expandedLines.some((line) => line.text.includes("3000")),
            true,
        );
        assert.equal(
            logs.expandedLines.some((line) => line.text.includes("67108864")),
            true,
        );
        assert.equal(
            logs.expandedLines.some((line) => line.text.includes("retentionDays")),
            true,
        );
    });
    test("audit truncates input and output previews while opening complete structured details", async () => {
        const harness = createHarness();
        const patch =
            "*** Begin Patch\n*** Update File: src/example.ts\n" +
            "-old\n+new\n".repeat(40) +
            "*** End Patch";
        const output = {
            complete: true,
            files: [{ path: "src/example.ts", diff: "+new\n".repeat(40) }],
        };
        harness.domains.setToolCalls("alpha", [
            makeCall({
                callId: "live-patch",
                completedAt: "2026-07-14T00:00:01.000Z",
                ctxId: "ctx-live-patch",
                input: { input: patch },
                inputSummary: JSON.stringify({ input: patch }),
                output,
                startedAt: "2026-07-14T00:00:00.000Z",
                toolName: "file_edit",
            }),
        ]);
        enterAuditContext(harness, "ctx-live-patch");
        const audit = expandBox(harness, "audit-call:live-patch");
        assert.equal(audit.enterable, false);
        assert.equal(audit.primaryAction, undefined);
        const inputLine = audit.expandedLines.find(
            (line) => line.id === "audit-call:live-patch:input",
        );
        const outputLine = audit.expandedLines.find(
            (line) => line.id === "audit-call:live-patch:output",
        );
        assert.ok(inputLine?.id && outputLine?.id);
        for (const line of [inputLine, outputLine]) {
            assert.equal(line.text.length <= 96, true);
            assert.equal(line.text.endsWith("…"), true);
        }

        await activateDetail(harness, audit.id, inputLine.id);
        let overlay = overlayOf(harness);
        assert.equal(overlay?.kind, "text-detail");
        assert.equal(
            overlay?.kind === "text-detail" && overlay.body.includes("*** Begin Patch"),
            true,
        );

        await harness.dispatch({ type: "textDetail.close" });
        harness.store.setSelectedDetailLine(audit.expandedKey, outputLine.id);
        await harness.dispatch({ type: "focus.activate" });
        overlay = overlayOf(harness);
        assert.equal(
            overlay?.kind === "text-detail" && overlay.body.includes("complete: true"),
            true,
        );
        assert.equal(
            overlay?.kind === "text-detail" && overlay.body.includes("src/example.ts"),
            true,
        );
    });
    test("artifact_viewImage audit output loads an image into the detail panel", async () => {
        const calls: Array<{ input: unknown; instance: string }> = [];
        const blake3 = "b".repeat(64);
        const png =
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
        const harness = createHarness({
            onArtifactViewImage: async (instance, input) => {
                calls.push({ input, instance });
                return {
                    blake3,
                    bytes: 68,
                    content: png,
                    encoding: "base64",
                    imageRef: `${blake3}.png`,
                    mediaType: "image/png",
                    name: "preview.png",
                    source: { instance, path: "./preview.png", type: "file" },
                };
            },
        });
        const source = {
            instance: "alpha",
            path: "./preview.png",
            type: "file",
            workspace: "/projects/image",
        };
        harness.domains.setToolCalls("alpha", [
            makeCall({
                callId: "image-call",
                completedAt: "2026-07-18T00:00:01.000Z",
                ctxId: "ctx-image",
                input: { path: "./preview.png" },
                inputSummary: '{"path":"./preview.png"}',
                output: {
                    blake3,
                    bytes: 68,
                    imageRef: `${blake3}.png`,
                    mediaType: "image/png",
                    name: "preview.png",
                    source,
                },
                startedAt: "2026-07-18T00:00:00.000Z",
                toolName: "artifact_viewImage",
            }),
        ]);
        enterAuditContext(harness, "ctx-image");
        await activateDetail(harness, "audit-call:image-call", "audit-call:image-call:output");

        const overlay = overlayOf(harness);
        assert.deepEqual(calls, [
            {
                input: { imageRef: `${blake3}.png`, name: "preview.png", source },
                instance: "alpha",
            },
        ]);
        assert.equal(overlay?.kind, "text-detail");
        assert.equal(overlay?.kind === "text-detail" ? overlay.image?.content : undefined, png);
        assert.equal(
            overlay?.kind === "text-detail" ? overlay.image?.mediaType : undefined,
            "image/png",
        );
        assert.equal(overlay?.kind === "text-detail" && overlay.body.includes("preview.png"), true);
    });
    test("file_read multi-image audit output supports cycling, caching, and per-image fallback", async () => {
        const calls: Array<{ input: unknown; instance: string }> = [];
        const img1 =
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
        const img3 =
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+uCPEAAAAASUVORK5CYII=";
        const harness = createHarness({
            onArtifactViewImage: async (instance, input) => {
                calls.push({ input, instance });
                const ref =
                    typeof input === "object" && input !== null && "imageRef" in input
                        ? String((input as { imageRef: string }).imageRef)
                        : "";
                if (ref === "page-2.png") throw new Error("stored image expired");
                const name =
                    typeof input === "object" && input !== null && "name" in input
                        ? String((input as { name: string }).name)
                        : ref;
                return {
                    blake3: (ref === "page-1.png" ? "1" : "3").repeat(64),
                    bytes: ref === "page-1.png" ? 68 : 72,
                    content: ref === "page-1.png" ? img1 : img3,
                    encoding: "base64",
                    imageRef: ref,
                    mediaType: "image/png",
                    name,
                    source: { instance, path: "./report.pdf", type: "file" },
                };
            },
        });
        harness.domains.setToolCalls("alpha", [
            makeCall({
                callId: "read-pdf-call",
                completedAt: "2026-07-18T00:00:02.000Z",
                ctxId: "ctx-pdf",
                input: { files: [{ path: "./report.pdf" }, { path: "./chart.png" }] },
                inputSummary: '{"files":["./report.pdf","./chart.png"]}',
                output: {
                    files: [
                        {
                            path: "./report.pdf",
                            view: "content",
                            mediaType: "application/pdf",
                            images: [
                                {
                                    page: 1,
                                    imageRef: "page-1.png",
                                    mediaType: "image/png",
                                    bytes: 68,
                                },
                                {
                                    page: 2,
                                    imageRef: "page-2.png",
                                    mediaType: "image/png",
                                    bytes: 70,
                                },
                            ],
                        },
                        {
                            path: "./chart.png",
                            view: "image",
                            mediaType: "image/png",
                            images: [
                                { imageRef: "chart-3.png", mediaType: "image/png", bytes: 72 },
                            ],
                        },
                    ],
                },
                startedAt: "2026-07-18T00:00:00.000Z",
            }),
        ]);
        enterAuditContext(harness, "ctx-pdf");
        await activateDetail(
            harness,
            "audit-call:read-pdf-call",
            "audit-call:read-pdf-call:output",
        );

        const keys = new TuiKeyDispatcher();
        const step = async (input: string, key: Record<string, boolean> = {}) => {
            for (const intent of keys.dispatch("textDetail", { input, key }))
                await harness.dispatch(intent);
            return overlayOf(harness);
        };
        let overlay = overlayOf(harness);
        assert.equal(overlay?.kind, "text-detail");
        assert.equal(
            overlay?.kind === "text-detail" ? overlay.image?.imageRef : undefined,
            "page-1.png",
        );
        assert.equal(
            overlay?.kind === "text-detail" ? overlay.image?.name : undefined,
            "./report.pdf · page 1",
        );
        assert.deepEqual(overlay?.kind === "text-detail" ? overlay.imageGallery : undefined, {
            activeIndex: 0,
            count: 3,
        });
        assert.equal(selectFooterShortcuts(harness.store.getState()).includes("←→/pn image"), true);

        overlay = await step("", { rightArrow: true });
        assert.equal(overlay?.kind, "text-detail");
        assert.equal(overlay?.kind === "text-detail" ? overlay.image : "unexpected", undefined);
        assert.equal(
            overlay?.kind === "text-detail" &&
                overlay.body.includes("Image preview [2/3] unavailable: stored image expired"),
            true,
        );
        assert.deepEqual(overlay?.kind === "text-detail" ? overlay.imageGallery : undefined, {
            activeIndex: 1,
            count: 3,
            error: "stored image expired",
        });

        overlay = await step("n");
        assert.equal(
            overlay?.kind === "text-detail" ? overlay.image?.imageRef : undefined,
            "chart-3.png",
        );
        assert.equal(
            overlay?.kind === "text-detail" ? overlay.image?.name : undefined,
            "./chart.png",
        );
        assert.deepEqual(overlay?.kind === "text-detail" ? overlay.imageGallery : undefined, {
            activeIndex: 2,
            count: 3,
        });
        assert.equal(calls.length, 3);

        overlay = await step("", { rightArrow: true });
        assert.equal(
            overlay?.kind === "text-detail" ? overlay.image?.imageRef : undefined,
            "page-1.png",
        );
        assert.deepEqual(overlay?.kind === "text-detail" ? overlay.imageGallery : undefined, {
            activeIndex: 0,
            count: 3,
        });
        assert.equal(calls.length, 3);

        overlay = await step("p");
        assert.equal(
            overlay?.kind === "text-detail" ? overlay.image?.imageRef : undefined,
            "chart-3.png",
        );
        assert.deepEqual(overlay?.kind === "text-detail" ? overlay.imageGallery : undefined, {
            activeIndex: 2,
            count: 3,
        });
        assert.equal(calls.length, 3);
    });
    test("single-image file_read audit output keeps single-image overlay without gallery chrome", async () => {
        const harness = createHarness({
            onArtifactViewImage: async (instance) => ({
                blake3: "a".repeat(64),
                bytes: 68,
                content:
                    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
                encoding: "base64",
                imageRef: "single.png",
                mediaType: "image/png",
                name: "./single.png",
                source: { instance, path: "./single.png", type: "file" },
            }),
        });
        harness.domains.setToolCalls("alpha", [
            makeCall({
                callId: "read-single-call",
                completedAt: "2026-07-18T00:00:02.000Z",
                ctxId: "ctx-single",
                input: { files: [{ path: "./single.png" }] },
                inputSummary: '{"files":["./single.png"]}',
                output: {
                    files: [
                        {
                            path: "./single.png",
                            view: "image",
                            mediaType: "image/png",
                            images: [{ imageRef: "single.png", mediaType: "image/png", bytes: 68 }],
                        },
                    ],
                },
                startedAt: "2026-07-18T00:00:00.000Z",
            }),
        ]);
        enterAuditContext(harness, "ctx-single");
        await activateDetail(
            harness,
            "audit-call:read-single-call",
            "audit-call:read-single-call:output",
        );

        const overlay = overlayOf(harness);
        assert.equal(overlay?.kind, "text-detail");
        assert.equal(
            overlay?.kind === "text-detail" ? overlay.imageGallery : "unexpected",
            undefined,
        );
        assert.equal(
            selectFooterShortcuts(harness.store.getState()).includes("←→/pn image"),
            false,
        );
        assert.equal(
            await harness.commandDispatcher.dispatch({ delta: 1, type: "textDetail.stepImage" }),
            false,
        );
    });
    test("audit renders legacy records without an input summary", () => {
        const harness = createHarness();
        harness.domains.setToolCalls("alpha", [
            {
                callId: "legacy-call",
                instance: "alpha",
                source: "mcp",
                startedAt: "2026-07-14T00:00:00.000Z",
                status: "completed",
                toolName: "bash_run",
            } as never,
        ]);
        harness.domains.setRuntime("alpha", {
            logs: [
                {
                    at: "2026-07-14T00:00:01.000Z",
                    callId: "legacy-call",
                    ctxId: "ctx-legacy",
                    instanceName: "alpha",
                    message: "legacy output\n",
                    seq: 1,
                    source: "mcp",
                    stream: "stdout",
                    toolName: "bash_run",
                },
            ],
        });
        enterAuditUnscoped(harness);
        const audit = expandBox(harness, "audit-call:legacy-call");
        assert.equal(
            audit.expandedLines.some(
                (line) =>
                    line.id === "audit-call:legacy-call:input" && line.text.trimEnd().endsWith("-"),
            ),
            true,
        );
        assert.equal(
            audit.expandedLines.some((line) => line.text.includes("legacy output")),
            true,
        );
    });
    test("connector discard confirms and clears its per-instance MCP draft", async () => {
        const harness = createHarness();
        enterConnectionsRoute(harness, "connector");
        harness.store.setFormDraft(
            "connector:alpha",
            { enabled: true, listenHost: "0.0.0.0", listenPort: 3210 },
            true,
        );
        harness.store.setEditor({ editing: false, key: "connector:alpha", kind: "connector" });

        await harness.dispatch({ type: "editor.discard" });
        const overlay = overlayOf(harness);
        assert.equal(overlay?.kind, "confirmation");
        assert.equal(
            overlay?.kind === "confirmation" ? overlay.selectedAction : undefined,
            "cancel",
        );
        await acceptConfirm(harness);
        assert.equal(harness.store.getState().interaction.editor, undefined);
        assert.equal(harness.store.getState().ui.formDrafts["connector:alpha"], undefined);
    });
    test("instances collection does not append a start command box", () => {
        const harness = createHarness();
        harness.store.upsertCommand({
            commandId: "start-alpha",
            sourcePanel: "instances",
            startedAt: "2026-07-10T00:00:00.000Z",
            status: "succeeded",
            targetInstance: "alpha",
            title: "Start Worker: alpha",
        });
        assert.deepEqual(boxIdsOf(harness), ["create-instance", "instance:alpha", "instance:beta"]);
    });

    test("connector editor presents only live endpoints and scopes unsaved feedback", () => {
        const harness = createHarness();
        enterConnectionsRoute(harness, "connector");
        assert.deepEqual(
            modelOf(harness).boxes.map((b) => b.title),
            [
                "Connection Endpoints",
                "[Instance] MCP Endpoint",
                "[Global] Public Base URL",
                "[Global] Web UI",
                "[Instance] Auth",
                "Page Actions",
            ],
        );
        const endpoint = expandBox(harness, "connection-endpoints");
        assert.equal(
            endpoint.expandedLines.some((line) => line.text === "Runtime            stopped"),
            true,
        );
        assert.deepEqual(
            boxOf(harness, "connection-endpoints")?.collapsedLines.map((l) => l.text),
            ["local=unavailable", "public=unavailable"],
        );

        harness.domains.setConfig({
            instances: [
                {
                    mcp: { auth: "none", enabled: true, path: "/alpha/custom-mcp" },
                    name: "alpha",
                    provider: "local",
                },
            ],
            mcp: {
                enabled: true,
                listenHost: "127.0.0.1",
                listenPort: 3210,
                publicBaseUrl: "https://example.test/tunnel",
            },
            web: {
                auth: "none",
                enabled: true,
                listenHost: "127.0.0.1",
                listenPort: 3211,
                publicBaseUrl: "https://example.test/controller",
            },
        });
        let ep = boxOf(harness, "connection-endpoints");
        assert.deepEqual(
            ep?.collapsedLines.map((l) => l.text),
            ["local=unavailable", "public=unavailable"],
        );
        assert.equal(
            ep?.expandedLines.some(
                (l) => l.text === "Web UI             https://example.test/controller/web",
            ),
            true,
        );

        harness.domains.setMcp({ status: { authMode: "none", running: true } });
        ep = boxOf(harness, "connection-endpoints");
        assert.deepEqual(
            ep?.collapsedLines.map((l) => l.text),
            [
                "local=http://127.0.0.1:3210/alpha/custom-mcp",
                "public=https://example.test/tunnel/alpha/custom-mcp",
            ],
        );
        for (const suffix of ["/explicit", "/agy-session", "/stateless"]) {
            for (const base of [
                "http://127.0.0.1:3210/alpha/custom-mcp",
                "https://example.test/tunnel/alpha/custom-mcp",
            ]) {
                assert.ok(ep?.expandedLines.some((l) => l.text.endsWith(base + suffix)));
            }
        }

        harness.store.setFormDraft(
            "web",
            {
                auth: "none",
                enabled: true,
                listenHost: "127.0.0.1",
                listenPort: 9000,
                publicBaseUrl: "https://draft.example/preview",
            },
            true,
        );
        assert.equal(
            boxOf(harness, "connection-endpoints")?.expandedLines.some(
                (l) => l.text === "Web UI             https://example.test/controller/web",
            ),
            true,
        );
        assert.deepEqual(
            modelOf(harness)
                .boxes.slice(1, 5)
                .map((b) => b.title),
            [
                "[Instance] MCP Endpoint",
                "[Global] Public Base URL",
                "[Global] Web UI [UNSAVED]",
                "[Instance] Auth",
            ],
        );

        harness.store.setFormDraft(
            "config:alpha",
            {
                mcp: {
                    auth: "oauth2",
                    enabled: true,
                    oauth2: { requiredScopes: ["mcp"], resourceName: "alpha" },
                    path: "/alpha/custom-mcp",
                },
                name: "alpha",
                provider: "local",
            },
            true,
        );
        assert.equal(
            boxOf(harness, "connection-endpoints")?.expandedLines.some(
                (l) => l.text.startsWith("Auth") && l.text.includes("none"),
            ),
            true,
        );
        assert.deepEqual(
            modelOf(harness)
                .boxes.slice(1, 5)
                .map((b) => b.title),
            [
                "[Instance] MCP Endpoint [UNSAVED]",
                "[Global] Public Base URL",
                "[Global] Web UI [UNSAVED]",
                "[Instance] Auth [UNSAVED]",
            ],
        );

        harness.store.setControlRestartRequired(true);
        const restartPending = boxOf(harness, "connection-endpoints");
        assert.equal(restartPending?.title, "Connection Endpoints [RESTART REQUIRED]");
        assert.deepEqual(
            restartPending?.collapsedLines.map((l) => l.text),
            ["saved configuration pending Control restart"],
        );
        assert.equal(
            restartPending?.expandedLines.some(
                (l) => l.text === "State              saved configuration is not live",
            ),
            true,
        );
    });

    test("connections overview hides reverse-only navigation and shows the usable MCP endpoint", () => {
        const harness = createHarness();
        const setAuthConfig = (auth: "oauth2" | "none") =>
            harness.domains.setConfig({
                instances: [
                    {
                        enabled: true,
                        mcp:
                            auth === "oauth2"
                                ? {
                                      auth: "oauth2",
                                      oauth2: { requiredScopes: [], resourceName: "alpha" },
                                      enabled: true,
                                      path: "/alpha/mcp",
                                  }
                                : { auth: "none", enabled: true, path: "/alpha/mcp" },
                        name: "alpha",
                        provider: "local",
                    },
                ],
                mcp: {
                    enabled: true,
                    listenHost: "127.0.0.1",
                    listenPort: 3210,
                    publicBaseUrl: "https://example.test/tunnel",
                },
            });
        setAuthConfig("oauth2");
        harness.domains.setMcp({ status: { authMode: "oauth2", oauthReady: true, running: true } });
        harness.store.setSelectedPage("connections");

        assert.deepEqual(
            modelOf(harness).boxes.map((b) => b.title),
            ["Connector", "OAuth Provider"],
        );
        const connector = expandBox(harness, "connections:connector:mcp");
        assert.equal(connector.status, "ready");
        assert.equal(
            connector.expandedLines.some(
                (l) =>
                    l.text.startsWith("Public MCP") &&
                    l.text.includes("https://example.test/tunnel/alpha/mcp"),
            ),
            true,
        );
        const oauth = expandBox(harness, "connections:oauth:default");
        assert.equal(
            oauth.expandedLines.some(
                (l) => l.text.startsWith("Provider") && l.text.includes("oauth2"),
            ),
            true,
        );

        harness.domains.setMcp({
            status: { authMode: "oauth2", oauthReady: false, running: true },
        });
        assert.equal(boxOf(harness, "connections:connector:mcp")?.status, "warning");
        assert.equal(
            boxOf(harness, "connections:connector:mcp")?.expandedLines.some(
                (l) => l.text.startsWith("Public MCP") && l.text.includes("unavailable"),
            ),
            true,
        );
        assert.equal(boxOf(harness, "connections:oauth:default")?.status, "failed");

        harness.store.setControlRestartRequired(true);
        const restartConnector = boxOf(harness, "connections:connector:mcp");
        assert.equal(restartConnector?.status, "warning");
        assert.equal(
            restartConnector?.expandedLines.some(
                (l) => l.text.startsWith("Runtime") && l.text.includes("restart required"),
            ),
            true,
        );
        assert.equal(
            restartConnector?.expandedLines.some(
                (l) =>
                    l.text.startsWith("Public MCP") && l.text.includes("pending Control restart"),
            ),
            true,
        );
        const restartOAuth = boxOf(harness, "connections:oauth:default");
        assert.equal(restartOAuth?.status, "warning");
        assert.equal(
            restartOAuth?.expandedLines.some(
                (l) => l.text.startsWith("Ready") && l.text.includes("pending Control restart"),
            ),
            true,
        );
        harness.store.setControlRestartRequired(false);

        setAuthConfig("none");
        harness.domains.setMcp({ status: { authMode: "none", oauthReady: false, running: true } });
        assert.deepEqual(
            modelOf(harness).boxes.map((b) => b.title),
            ["Connector"],
        );
    });

    test("connections keeps global controls editable without a selected instance", async () => {
        const updates: Array<Record<string, unknown>> = [];
        const harness = createHarness({
            onConfigUpdate: async (value) => {
                updates.push(value);
                return {};
            },
        });
        harness.domains.setConfig({
            instances: [],
            mcp: {
                enabled: true,
                listenHost: "127.0.0.1",
                listenPort: 3210,
                publicBaseUrl: "https://example.test/mcp",
            },
            web: {
                auth: "none",
                enabled: true,
                listenHost: "127.0.0.1",
                listenPort: 3211,
                publicBaseUrl: "https://example.test/web",
            },
        });
        harness.domains.setInstances([]);
        harness.domains.setMcp({ status: { authMode: "oauth2", oauthReady: true, running: true } });
        harness.store.setSelectedInstance(undefined);
        harness.store.setSelectedPage("connections");

        assert.equal(modelOf(harness).emptyState, undefined);
        assert.deepEqual(
            modelOf(harness).boxes.map((b) => b.title),
            ["Global Connector", "OAuth Provider"],
        );

        enterConnectionsRoute(harness, "connector");
        assert.equal(
            modelOf(harness).boxes.some((b) => b.title.startsWith("[Instance]")),
            false,
        );
        assert.equal(
            modelOf(harness).boxes.some((b) => b.title.startsWith("[Global] Web UI")),
            true,
        );
        harness.store.setFormDraft(
            "connector",
            {
                enabled: true,
                listenHost: "127.0.0.1",
                listenPort: 3220,
                publicBaseUrl: "https://example.test/mcp",
            },
            true,
        );
        harness.store.setFormDraft(
            "web",
            {
                auth: "none",
                enabled: true,
                listenHost: "127.0.0.1",
                listenPort: 3211,
                publicBaseUrl: "https://example.test/web",
            },
            false,
        );
        harness.store.setEditor({ editing: false, key: "connector", kind: "connector" });
        await activateDetail(harness, "connector-actions", "connector-actions:button:save");

        assert.equal(updates.length, 1);
        assert.equal(updates[0]?.instance, undefined);
        assert.deepEqual(updates[0]?.mcp, {
            enabled: true,
            listenHost: "127.0.0.1",
            listenPort: 3220,
            publicBaseUrl: "https://example.test/mcp",
        });
    });

    test("connector page actions send all affected scopes in one configuration transaction", async () => {
        const updates: Array<Record<string, unknown>> = [];
        const harness = createHarness({
            onConfigUpdate: async (value) => {
                updates.push(value);
                return {};
            },
        });
        enterConnectionsRoute(harness, "connector");
        harness.store.setFormDraft(
            "connector",
            { enabled: true, listenHost: "127.0.0.1", listenPort: 3210 },
            true,
        );
        harness.store.setFormDraft(
            "web",
            {
                auth: "none",
                enabled: true,
                listenHost: "127.0.0.1",
                listenPort: 3211,
                publicBaseUrl: "127.0.0.1",
            },
            true,
        );
        harness.store.setEditor({ editing: false, key: "connector", kind: "connector" });
        const actions = await activateDetail(
            harness,
            "connector-actions",
            "connector-actions:button:save",
        );
        assert.equal(
            actions.expandedLines.some((line) => line.text === "Affected scopes    mcp + web"),
            true,
        );
        assert.equal(updates.length, 1);
        assert.equal(updates[0]?.instance, undefined);
        assert.deepEqual(updates[0]?.mcp, {
            enabled: true,
            listenHost: "127.0.0.1",
            listenPort: 3210,
        });
        assert.deepEqual(updates[0]?.web, {
            auth: "none",
            enabled: true,
            listenHost: "127.0.0.1",
            listenPort: 3211,
            publicBaseUrl: "127.0.0.1",
        });
    });

    test("long detail lines open a wrapped full-text viewer", async () => {
        const harness = createHarness();
        harness.domains.setMcp({
            approvals: [
                makeOAuthApproval({
                    approvalId: "oauth-long",
                    clientId: "client-long",
                    clientName: "Long Client",
                    redirectUris: [
                        "https://example.test/callback/with/a/very/long/path/that/does/not/fit/in/a/single/terminal/line",
                    ],
                    requestedResources: [],
                    status: "approved",
                }),
            ],
        });
        enterConnectionsRoute(harness, "oauth");
        await activateDetail(harness, "oauth-approval-oauth-long", (line) =>
            line.text.startsWith("redirectUris "),
        );
        const overlay = overlayOf(harness);
        assert.equal(overlay?.kind, "text-detail");
        assert.equal(
            overlay?.kind === "text-detail" && /very\/long\/path/u.test(overlay.body),
            true,
        );
        await harness.press("", { return: true });
        assert.equal(overlayOf(harness), undefined);
    });

    test("OAuth runtime switches approval mode and exposes a rotated token once", async () => {
        const updates: Array<Record<string, unknown>> = [];
        const harness = createHarness({
            onConfigUpdate: async (value) => {
                updates.push(value);
                return {};
            },
        });
        const current = harness.domains.config.state.view!;
        const setOAuth = (oauth2: Record<string, unknown>) =>
            harness.domains.setConfig({
                ...current,
                mcp: { ...(current.mcp as Record<string, unknown>), oauth2 },
            } as never);
        setOAuth({ approval: "tui" });
        enterConnectionsRoute(harness, "oauth");

        const runtime = await activateDetail(
            harness,
            "oauth-runtime",
            "oauth-runtime:oauth.approval.token",
        );
        assert.equal(
            runtime.expandedLines.some((line) => line.text === "Approval mode      tui"),
            true,
        );
        assert.equal(updates.length, 1);
        const first = updates[0] as { mcp?: { oauth2?: { approval?: string; token?: string } } };
        assert.equal(first.mcp?.oauth2?.approval, "token");
        assert.match(first.mcp?.oauth2?.token ?? "", /^ds_[0-9a-f]{64}$/u);
        const overlay = overlayOf(harness);
        assert.equal(overlay?.kind, "text-detail");
        if (overlay?.kind !== "text-detail") throw new Error("token detail missing");
        assert.match(overlay.body, /^ds_[0-9a-f]{64}/u);
        await harness.press("", { return: true });

        setOAuth({ approval: "token", token: "********" });
        await activateDetail(harness, "oauth-runtime", "oauth-runtime:oauth.approval.rotate");
        assert.equal(updates.length, 2);
        const rotated = updates[1] as { mcp?: { oauth2?: { approval?: string; token?: string } } };
        assert.equal(rotated.mcp?.oauth2?.approval, "token");
        assert.match(rotated.mcp?.oauth2?.token ?? "", /^ds_[0-9a-f]{64}$/u);
        assert.notEqual(rotated.mcp?.oauth2?.token, first.mcp?.oauth2?.token);
    });

    for (const tc of [
        {
            name: "OAuth panel approves pending registration requests",
            approvalId: "oauth-1",
            kind: "registration" as const,
            action: "approve" as const,
            lineId: "oauth-approval-oauth-1:oauth.approve:oauth-1",
        },
        {
            name: "OAuth denial requires the same reviewed request confirmation",
            approvalId: "oauth-deny",
            kind: "authorization" as const,
            action: "deny" as const,
            lineId: "oauth-approval-oauth-deny:oauth.deny:oauth-deny",
        },
    ]) {
        test(tc.name, async () => {
            const harness = createHarness();
            harness.domains.setMcp({
                approvals: [makeOAuthApproval({ approvalId: tc.approvalId, kind: tc.kind })],
            });
            enterConnectionsRoute(harness, "oauth");
            await activateDetail(harness, `oauth-approval-${tc.approvalId}`, tc.lineId);
            const overlay = overlayOf(harness);
            assert.equal(overlay?.kind, "confirmation");
            if (overlay?.kind !== "confirmation") throw new Error("confirmation overlay missing");
            for (const pattern of [
                /ChatGPT/u,
                new RegExp(tc.kind, "u"),
                /mcp/u,
                /devshell\.example\/alpha\/mcp/u,
                /chatgpt\.com\/callback/u,
            ]) {
                assert.match(overlay.body, pattern);
            }
            assert.deepEqual(harness.oauthApprovalDecisions(), []);
            await acceptConfirm(harness);
            assert.deepEqual(harness.oauthApprovalDecisions(), [
                { approvalId: tc.approvalId, decision: tc.action },
            ]);
        });
    }
    test("OAuth detail keeps static rows selectable after expanding a completed approval", async () => {
        const harness = createHarness();
        harness.domains.setMcp({
            approvals: [
                makeOAuthApproval({
                    approvalId: "oauth-completed",
                    clientId: "completed-client",
                    clientName: "Completed Client",
                    redirectUris: ["http://localhost:53242/callback"],
                    requestedResources: ["https://example.test/mcp"],
                    status: "approved",
                }),
            ],
        });
        enterConnectionsRoute(harness, "oauth");
        harness.store.setFocusScope("mainBoxes");
        harness.store.setMainFocusId("oauth-approval-oauth-completed");
        await harness.press(" ");
        const approval = boxOf(harness, "oauth-approval-oauth-completed")!;
        assert.equal(approval.selectedDetailLineId, "oauth-approval-oauth-completed:kind");
        assert.deepEqual(harness.focusManager.currentFocus(), {
            boxId: approval.id,
            id: "oauth-approval-oauth-completed:kind",
            kind: "line",
        });
        assert.equal(harness.focusManager.move("down"), true);
        assert.equal(
            boxOf(harness, approval.id)?.selectedDetailLineId,
            "oauth-approval-oauth-completed:client",
        );
    });
    test("Messages scrolling measures wrapped history with the actual main viewport width", async () => {
        const harness = createHarness({ mainContentColumns: 20 });
        const longText = "wrapped message ".repeat(24);
        harness.domains.setMessageHistory("alpha", [
            {
                createdAt: "2026-09-10T10:00:00.000Z",
                ctxId: "ctx-alpha",
                id: "long-message",
                kind: "comment",
                status: "delivered",
                text: longText,
            },
        ]);
        harness.domains.setMessages("alpha", [
            {
                createdAt: "2026-09-10T10:00:00.000Z",
                ctxId: "ctx-alpha",
                id: "long-message",
                instance: "alpha",
                status: "delivered",
                text: longText,
            },
        ]);
        harness.store.setSelectedPage("messages");
        harness.store.replaceRoute({
            ctxId: "ctx-alpha",
            instance: "alpha",
            page: "messages",
            view: "thread",
        });
        const key = selectMainScrollKey(harness.store.getState());

        await harness.dispatch({ type: "screen.end" });
        const state = harness.store.getState();
        const actualMax = Math.max(
            0,
            harness.domains.projection.selectMainBoxFlowMetrics(state, 20).totalLines -
                tuiMessagesHistoryRows(12),
        );
        const legacyWidthMax = Math.max(
            0,
            harness.domains.projection.selectMainBoxFlowMetrics(state, 80).totalLines -
                tuiMessagesHistoryRows(12),
        );
        assert.equal(
            state.ui.scrollOffsets[key],
            Number.MAX_SAFE_INTEGER,
            "End explicitly restores sticky-bottom follow instead of freezing the current numeric max",
        );
        assert.notEqual(actualMax, legacyWidthMax);

        await harness.dispatch({ delta: -1, type: "screen.scroll" });
        assert.equal(
            harness.store.getState().ui.scrollOffsets[key],
            Math.max(0, actualMax - 1),
            "scrolling up from the sticky bottom must leave follow mode and preserve a concrete offset",
        );
    });

    test("scrolling at main viewport boundaries is a true no-op", async () => {
        const harness = createHarness({ mainContentColumns: 20 });
        harness.domains.setMessageHistory("alpha", [
            {
                createdAt: "2026-09-10T10:00:00.000Z",
                ctxId: "ctx-alpha",
                id: "long-message",
                kind: "comment",
                status: "delivered",
                text: "wrapped message ".repeat(24),
            },
        ]);
        harness.store.setSelectedPage("messages");
        harness.store.replaceRoute({
            ctxId: "ctx-alpha",
            instance: "alpha",
            page: "messages",
            view: "thread",
        });
        const key = selectMainScrollKey(harness.store.getState());
        harness.store.setScrollOffset(key, 0);

        let notifications = 0;
        const countNotifications = () => {
            notifications += 1;
        };
        let unsubscribe = harness.store.subscribe(countNotifications);
        await harness.dispatch({ delta: -3, type: "screen.scroll" });
        assert.equal(notifications, 0);
        unsubscribe();

        await harness.dispatch({ type: "screen.end" });
        notifications = 0;
        unsubscribe = harness.store.subscribe(countNotifications);
        await harness.dispatch({ delta: 3, type: "screen.scroll" });
        assert.equal(notifications, 0);
        unsubscribe();
    });

    test("sidebar wheel input at the first item is a true no-op", async () => {
        const harness = createHarness();
        harness.store.setFocusScope("sidebarContext");
        harness.store.setSidebarCursor({ id: "overview", kind: "context" });
        let notifications = 0;
        const unsubscribe = harness.store.subscribe(() => {
            notifications += 1;
        });
        await harness.dispatch({ delta: -3, section: "context", type: "sidebar.scroll" });
        assert.equal(notifications, 0);
        unsubscribe();
    });

    test("text detail scroll state clamps to the rendered upper boundary", async () => {
        const harness = createHarness({ mainContentColumns: 80 });
        const body = Array.from({ length: 40 }, (_, index) => `line-${index}`).join("\n");
        harness.store.pushOverlay({ body, kind: "text-detail", scrollOffset: 0, title: "detail" });
        harness.store.setFocusScope("textDetail");
        await harness.dispatch({ delta: 1_000_000, type: "textDetail.scroll" });
        const overlay = overlayOf(harness);
        assert.equal(overlay?.kind, "text-detail");
        assert.equal(
            overlay?.kind === "text-detail" ? overlay.scrollOffset : undefined,
            40 - tuiTextDetailBodyRows(12, false),
        );
    });

    test("Moving focus down advances the shared main viewport to keep the focused box visible", async () => {
        const harness = createHarness();
        harness.domains.setInstances([
            ...harness.domains.instances.state.instances,
            ...Array.from({ length: 8 }, (_, index) => ({
                enabled: true,
                mcpEnabled: false,
                name: `extra-${index}`,
                provider: "local",
            })),
        ]);
        harness.store.setSelectedPage("instances");
        harness.store.setFocusScope("mainBoxes");
        harness.store.setMainFocusId("instance:alpha");
        const key = selectMainScrollKey(harness.store.getState());
        for (let index = 0; index < 8; index += 1) await harness.press("", { downArrow: true });
        assert.equal((harness.store.getState().ui.scrollOffsets[key] ?? 0) > 0, true);
        assert.notEqual(harness.store.getState().ui.mainFocusId, "instance:alpha");
    });

    test("instance Stop is direct in the box and defaults to Cancel", async () => {
        const harness = createHarness();
        await activateDetail(harness, "instance:alpha", "instance:alpha:button:stop");
        const overlay = overlayOf(harness);
        assert.equal(
            overlay?.kind === "confirmation" ? overlay.selectedAction : undefined,
            "cancel",
        );
        await harness.press("", { return: true });
        assert.deepEqual(harness.instanceActions(), []);
    });

    test("enabled toggle disables through confirmation and enables directly", async () => {
        const harness = createHarness();
        await activateDetail(
            harness,
            "instance:alpha",
            "instance:alpha:instance.toggleEnabled:alpha",
        );
        const overlay = overlayOf(harness);
        assert.equal(
            overlay?.kind === "confirmation" ? overlay.title : undefined,
            "Confirm Disable",
        );
        await acceptConfirm(harness);
        assert.deepEqual(harness.enabledChanges(), [{ enabled: false, instance: "alpha" }]);

        harness.domains.setInstances(
            harness.domains.instances.state.instances.map((entry) =>
                entry.name === "alpha" ? { ...entry, enabled: false } : entry,
            ),
        );
        await activateDetail(
            harness,
            "instance:alpha",
            "instance:alpha:instance.toggleEnabled:alpha",
        );
        assert.deepEqual(harness.enabledChanges(), [
            { enabled: false, instance: "alpha" },
            { enabled: true, instance: "alpha" },
        ]);
    });

    test("Pending Approval Enter opens an isolated approval detail without a tool form", async () => {
        const harness = createHarness();
        await openApprovalOverlay(harness);
        const overlay = overlayOf(harness);
        assert.equal(overlay?.kind, "approval");
        assert.equal(overlay?.kind === "approval" ? overlay.approvalId : undefined, "approval-1");
        assert.equal(overlay?.kind === "approval" ? overlay.selectedAction : undefined, "back");
        assert.equal(harness.store.getState().interaction.focusScope, "approvalDetail");
        assert.deepEqual(harness.approvalDecisions(), []);
    });

    test("approval detail defaults to Back and requires explicit approval confirmation", async () => {
        const harness = createHarness();
        await openApprovalOverlay(harness);
        let overlay = overlayOf(harness);
        assert.equal(overlay?.kind === "approval" ? overlay.selectedAction : undefined, "back");
        for (let i = 0; i < 3; i += 1) await harness.press("", { downArrow: true });
        await harness.press("", { return: true });
        overlay = overlayOf(harness);
        assert.equal(
            overlay?.kind === "confirmation" ? overlay.title : undefined,
            "Confirm Approval",
        );
        if (overlay?.kind !== "confirmation") throw new Error("confirmation overlay missing");
        for (const p of [/bash_run/u, /alpha/u, /\/projects\/alpha/u, /high/u])
            assert.match(overlay.body, p);
        assert.deepEqual(harness.approvalDecisions(), []);
        await acceptConfirm(harness);
        assert.deepEqual(harness.approvalDecisions(), [
            { approvalId: "approval-1", decision: "approve", instance: "alpha" },
        ]);
        assert.equal(overlayOf(harness), undefined);
    });

    test("approval detail opens the associated structured input before a decision", async () => {
        const harness = createHarness();
        await openApprovalOverlay(harness);
        await harness.press("", { downArrow: true });
        await harness.press("", { return: true });
        const overlay = overlayOf(harness);
        assert.equal(overlay?.kind, "text-detail");
        assert.equal(
            overlay?.kind === "text-detail" ? overlay.title : undefined,
            "bash_run · approval input",
        );
        assert.equal(overlay?.kind === "text-detail" && /cmd:/u.test(overlay.body), true);
        assert.deepEqual(harness.approvalDecisions(), []);
    });

    test("approval detail Back restores the audit list focus and scroll position", async () => {
        const harness = createHarness();
        enterAuditContext(harness, "ctx-alpha");
        const approval = expandBox(harness, "approval-approval-1");
        assert.equal(
            approval.expandedLines.some((line) => line.text.includes("/projects/alpha")),
            true,
        );
        const key = selectMainScrollKey(harness.store.getState());
        harness.store.setScrollOffset(key, 2);
        await activateDetail(
            harness,
            "approval-approval-1",
            "approval-approval-1:approval.open:approval-1",
        );
        await harness.press("", { return: true });
        assert.equal(overlayOf(harness), undefined);
        assert.equal(harness.store.getState().ui.mainFocusId, approval.id);
        assert.equal(harness.store.getState().ui.scrollOffsets[key], 2);
    });

    test("Open Terminal is invoked directly from the expanded instance box", async () => {
        const harness = createHarness();
        harness.domains.setInstances(
            harness.domains.instances.state.instances.map((instance) =>
                instance.name === "alpha" ? { ...instance, provider: "ssh" } : instance,
            ),
        );
        await activateDetail(harness, "instance:alpha", "instance:alpha:button:open-terminal");
        assert.equal(overlayOf(harness), undefined);
        assert.deepEqual(harness.shellAttaches(), ["alpha"]);
    });
    type Harness = ReturnType<typeof createHarness>;

    const modelOf = (h: Harness) => selectMainScreenModel(h.store.getState(), h.domains.reader);
    const boxOf = (h: Harness, id: string) => modelOf(h).boxes.find((b) => b.id === id);
    const boxIdsOf = (h: Harness) => modelOf(h).boxes.map((b) => b.id);
    const sidebarOf = (h: Harness) => selectSidebarModel(h.store.getState(), h.domains.reader);
    const overlayOf = (h: Harness) => topTuiOverlay(h.store.getState().interaction.overlays);
    const routeOf = (h: Harness) => currentTuiRoute(h.store.getState());

    async function dispatchResult(
        h: Harness,
        intent: Parameters<TuiCommandDispatcher["dispatch"]>[0],
    ) {
        return await h.commandDispatcher.dispatch(intent);
    }

    async function acceptConfirm(h: Harness): Promise<void> {
        await h.dispatch({ button: "confirm", type: "confirm.focus" });
        await h.dispatch({ type: "confirm.accept" });
    }

    function expandBox(h: Harness, id: string) {
        let box = boxOf(h, id);
        assert.ok(box !== undefined, `missing box ${id}`);
        if (!box.expanded) h.store.toggleExpanded(box.expandedKey);
        box = boxOf(h, id);
        assert.ok(box?.expanded, `box ${id} did not expand`);
        return box;
    }

    async function activateDetail(
        h: Harness,
        boxId: string,
        lineIdOrMatcher: string | ((line: { id?: string; text: string }) => boolean),
        scope: "boxDetail" | "form" = "boxDetail",
    ) {
        const box = expandBox(h, boxId);
        const lineId =
            typeof lineIdOrMatcher === "string"
                ? lineIdOrMatcher
                : box.expandedLines.find(lineIdOrMatcher)?.id;
        assert.ok(lineId, `missing detail line in ${boxId}`);
        h.store.setMainFocusId(box.id);
        h.store.setFocusScope(scope);
        h.store.setSelectedDetailLine(box.expandedKey, lineId);
        await h.dispatch({ type: "focus.activate" });
        return box;
    }

    function tuiContextRecord(ctxId: string, status: "active" | "disabled" | "expired") {
        return makeContextRecord(ctxId, status, "alpha");
    }

    function makeCall(overrides: Partial<ToolCallRecord> & { callId: string }): ToolCallRecord {
        return {
            ctxId: "ctx-alpha",
            inputSummary: "{}",
            instance: asInstanceName("alpha"),
            source: "mcp",
            startedAt: "2026-08-06T12:00:00.000Z",
            status: "completed",
            toolName: "file_read",
            ...overrides,
        };
    }

    function makeOAuthApproval(
        overrides: Partial<OAuthApprovalRequest> & { approvalId: string },
    ): OAuthApprovalRequest {
        return {
            clientId: "chatgpt-client",
            clientName: "ChatGPT",
            createdAt: "2026-07-10T00:00:00.000Z",
            expiresAt: "2026-07-10T00:05:00.000Z",
            kind: "authorization",
            redirectUris: ["https://chatgpt.com/callback"],
            requestedResources: ["https://devshell.example/alpha/mcp"],
            requestedScopes: ["mcp"],
            status: "pending",
            ...overrides,
        };
    }

    function enableContextMessageMcp(h: Harness): void {
        const view = h.domains.config.state.view!;
        const instances = Array.isArray(view.instances) ? view.instances : [];
        h.domains.setConfig({
            ...view,
            instances: instances.map((value: JsonValue): JsonValue => {
                if (typeof value !== "object" || value === null || Array.isArray(value))
                    return value;
                const inst = value as Record<string, JsonValue>;
                if (inst.name !== "alpha") return inst;
                const mcp =
                    typeof inst.mcp === "object" && inst.mcp !== null && !Array.isArray(inst.mcp)
                        ? (inst.mcp as Record<string, JsonValue>)
                        : {};
                return { ...inst, mcp: { ...mcp, enabled: true } };
            }),
        });
    }

    function messageScreenText(h: Harness): string {
        return modelOf(h)
            .boxes.flatMap((box) => [
                box.title,
                ...box.collapsedLines.map((line) => line.text),
                ...box.expandedLines.map((line) => line.text),
            ])
            .join("\n");
    }

    function enterAuditContext(h: Harness, ctxId: string): void {
        h.store.setSelectedPage("audit");
        h.store.pushRoute({ ctxId, page: "audit", scope: "context", view: "context" });
    }

    function enterAuditUnscoped(h: Harness): void {
        h.store.setSelectedPage("audit");
        h.store.pushRoute({ page: "audit", scope: "unscoped", view: "context" });
    }

    function enterConnectionsRoute(h: Harness, view: "connector" | "oauth"): void {
        h.store.setSelectedPage("connections");
        h.store.pushRoute(
            view === "connector"
                ? { connectorId: "mcp", page: "connections", view: "connector" }
                : { page: "connections", providerId: "default", view: "oauth" },
        );
    }

    function openEditorForBox(h: Harness, kind: "config" | "connector", boxId: string): void {
        const box = expandBox(h, boxId);
        const field = box.expandedLines.find((line) => line.id?.includes(":field:"));
        assert.ok(field?.id, `missing editable field in ${boxId}`);
        const key = `${kind}:alpha`;
        if (h.store.getState().ui.formDrafts[key] === undefined) {
            h.store.setFormDraft(
                key,
                kind === "config"
                    ? {
                          approvalPolicy: { mode: "ask" },
                          enabled: true,
                          extensions: {},
                          mcp: { auth: "none", enabled: true, path: "/alpha/mcp" },
                          name: "alpha",
                          provider: "local",
                          security: { mode: "disabled" },
                          workspace: { enabled: true },
                      }
                    : { enabled: true, listenHost: "127.0.0.1", listenPort: 3210 },
                false,
            );
        }
        h.store.setEditor({ editing: false, key, kind });
        h.store.setMainFocusId(boxId);
        h.store.setFocusScope("form");
        h.store.setSelectedDetailLine(box.expandedKey, field.id);
    }

    async function openApprovalOverlay(h: Harness): Promise<void> {
        enterAuditContext(h, "ctx-alpha");
        await activateDetail(
            h,
            "approval-approval-1",
            "approval-approval-1:approval.open:approval-1",
        );
    }

    async function openCreateWizard(h: Harness): Promise<void> {
        await h.press("", { tab: true });
        assert.equal(h.store.getState().ui.mainFocusId, "create-instance");
        await h.press("", { return: true });
    }

    function instanceCreateSummary(draft: InstanceCreateDraft): InstanceCreateSummary {
        return {
            ...(draft.dockerBinary === undefined ? {} : { dockerBinary: draft.dockerBinary }),
            ...(draft.podmanBinary === undefined ? {} : { podmanBinary: draft.podmanBinary }),
            ...(draft.ssh === undefined ? {} : { ssh: draft.ssh }),
            enabled: draft.enabled ?? true,
            ...(draft.extensions === undefined
                ? {}
                : {
                      extensions: Object.fromEntries(
                          Object.entries(draft.extensions)
                              .filter(([, v]) => v.enabled !== undefined)
                              .map(([k, v]) => [k, { enabled: v.enabled! }]),
                      ),
                  }),
            mcp: {
                auth:
                    draft.mcp?.auth === "oauth2"
                        ? {
                              mode: "oauth2",
                              oauth2: {
                                  documentationUrl: draft.mcp.oauth2?.documentationUrl,
                                  requiredScopes: [...(draft.mcp.oauth2?.requiredScopes ?? [])],
                                  resourceName: draft.mcp.oauth2?.resourceName ?? draft.name,
                              },
                          }
                        : { mode: draft.mcp?.auth ?? "none" },
                enabled: draft.mcp?.enabled ?? true,
                path: `/${draft.name}/mcp`,
            },
            name: draft.name,
            provider: draft.provider,
            security: { mode: draft.security?.mode ?? "disabled" },
        };
    }

    function createHarness(
        options: {
            onArtifactViewImage?: (
                instance: string,
                input: {
                    handle?: string;
                    imageRef?: string;
                    instance?: string;
                    name?: string;
                    path?: string;
                    source?: unknown;
                    workspace?: string;
                },
            ) => Promise<{
                blake3: string;
                bytes: number;
                content: string;
                encoding: "base64";
                imageRef: string;
                mediaType: "image/gif" | "image/jpeg" | "image/png" | "image/webp";
                name: string;
                source: unknown;
            }>;
            onOpenTerminal?: (instance: string) => Promise<void>;
            onOAuthApprovalDecision?: (
                approvalId: string,
                decision: "approve" | "deny",
            ) => Promise<void>;
            onConfigUpdate?: (value: Record<string, unknown>) => Promise<JsonValue>;
            onContextMessage?: (instance: string, ctxId: string, text: string) => Promise<void>;
            onContextDisable?: (instance: string, ctxId: string) => Promise<void>;
            onMessagePreferencesUpdate?: (patch: MessagePreferencesPatch) => Promise<void>;
            onToolCall?: (instance: string, toolName: string, input: string) => Promise<boolean>;
            onValidateConfigDraft?: () => Promise<void>;
            onValidateInstanceCreateDraft?: (
                draft: InstanceCreateDraft,
            ) => Promise<InstanceCreateSummary>;
            mainBoxInnerColumns?: number;
            mainContentColumns?: number;
        } = {},
    ) {
        const store = new TuiAppStore();
        const domains = new TuiTestDomains();
        const projection = domains.projection;
        seedPrompt3State(domains);
        store.setSelectedInstance("alpha");
        const approvalDecisions: Array<{ approvalId: string; decision: string; instance: string }> =
            [];
        const oauthApprovalDecisions: Array<{ approvalId: string; decision: string }> = [];
        const instanceActions: Array<{ action: string; instance: string }> = [];
        const enabledChanges: Array<{ enabled: boolean; instance: string }> = [];
        const shellAttaches: string[] = [];
        const pageReloads: Array<{ instance: string | undefined; page: string }> = [];
        const focusManager = createTuiFocusManager(store, domains);
        const commandDispatcher = new TuiCommandDispatcher({
            focusManager,
            mainBoxInnerColumns: () => options.mainBoxInnerColumns ?? 80,
            mainContentColumns: () => options.mainContentColumns ?? 84,
            mainViewportRows: () => 12,
            projection,
            onApprovalDecision: async (instance, approvalId, decision) => {
                approvalDecisions.push({ approvalId, decision, instance });
            },
            onArtifactViewImage: options.onArtifactViewImage as never,
            onInstanceAction: async (action, instance) => {
                instanceActions.push({ action, instance });
            },
            onInstanceEnabledChange: async (instance, enabled) => {
                enabledChanges.push({ enabled, instance });
            },
            onOpenTerminal:
                options.onOpenTerminal ??
                (async (instance) => {
                    shellAttaches.push(instance);
                }),
            onPageReload: async (page, instance) => {
                pageReloads.push({ instance, page });
            },
            onOAuthApprovalDecision:
                options.onOAuthApprovalDecision ??
                (async (approvalId, decision) => {
                    oauthApprovalDecisions.push({ approvalId, decision });
                }),
            onConfigUpdate: (options.onConfigUpdate ?? (async () => ({}))) as never,
            onContextMessage: options.onContextMessage,
            onContextDisable: options.onContextDisable,
            onMessagePreferencesUpdate: options.onMessagePreferencesUpdate,
            onQuit: async () => undefined,
            onRedraw: () => undefined,
            onToolCall: options.onToolCall ?? (async () => true),
            onGetInstanceCreateSchema: async () => ({
                container: {
                    defaultMode: "preset" as const,
                    modes: [
                        "preset",
                        "dockerfile",
                        "compose",
                        "existingImage",
                        "existingStoppedContainer",
                    ] as const,
                    presets: [],
                },
                defaultModelExtensions: ["instance"],
                defaultEnabled: true,
                defaultMcpEnabled: true,
                defaultProvider: "local" as const,
                defaultSecurityMode: "disabled",
                providers: ["local", "ssh", "docker", "podman"] as const,
            }),
            onValidateInstanceCreateDraft:
                options.onValidateInstanceCreateDraft ??
                (async (draft) => instanceCreateSummary(draft)),
            onValidateConfigDraft: options.onValidateConfigDraft ?? (async () => undefined),
            store,
        });
        const keyDispatcher = new TuiKeyDispatcher();
        focusManager.syncPanel(
            store.getState().ui.selectedPage,
            store.getState().interaction.focusScope,
        );

        return {
            commandDispatcher,
            async dispatch(intent: Parameters<TuiCommandDispatcher["dispatch"]>[0]) {
                await commandDispatcher.dispatch(intent);
            },
            async press(input: string, key: Record<string, boolean> = {}) {
                await commandDispatcher.dispatchMany(
                    keyDispatcher.dispatch(store.getState().interaction.focusScope, { input, key }),
                );
            },
            approvalDecisions: () => approvalDecisions,
            domains,
            enabledChanges: () => enabledChanges,
            focusManager,
            instanceActions: () => instanceActions,
            oauthApprovalDecisions: () => oauthApprovalDecisions,
            pageReloads: () => pageReloads,
            projection,
            shellAttaches: () => shellAttaches,
            store,
        };
    }

    function seedPrompt3State(domains: TuiTestDomains) {
        domains.setInstances([
            { homeDirectory: "/home/alpha", enabled: true, mcpEnabled: true, name: "alpha" },
            { homeDirectory: "/home/beta", enabled: true, mcpEnabled: false, name: "beta" },
        ]);
        domains.setConfig({
            instances: [
                {
                    enabled: true,
                    extensions: {},
                    mcp: { auth: "none", enabled: true, path: "/alpha/mcp" },
                    name: "alpha",
                    provider: "local",
                    security: { mode: "disabled" },
                },
                {
                    enabled: true,
                    extensions: {},
                    mcp: { auth: "none", enabled: false, path: "/beta/mcp" },
                    name: "beta",
                    provider: "ssh",
                    security: { mode: "disabled" },
                },
            ],
            mcp: { enabled: true, listenHost: "127.0.0.1", listenPort: 3210 },
        });
        domains.setRuntime("alpha", {
            snapshot: {
                connectionState: "connected",
                daemonState: "running",
                lastSeq: 20,
                name: "alpha",
                ready: true,
                status: "ready",
            },
            logs: Array.from({ length: 20 }, (_, index) => ({
                at: `2026-07-09T00:00:${String(index).padStart(2, "0")}.000Z`,
                ctxId: "ctx-alpha",
                instanceName: "alpha",
                message: `alpha line ${index + 1}`,
                seq: index + 1,
                stream: "stdout" as const,
            })),
        });
        domains.setRuntime("beta", {
            snapshot: {
                connectionState: "connected",
                daemonState: "stopped",
                lastSeq: 12,
                name: "beta",
                ready: false,
                status: "stopped",
            },
            logs: [
                {
                    at: "2026-07-09T00:01:00.000Z",
                    ctxId: "ctx-beta",
                    instanceName: "beta",
                    message: "beta line 1",
                    seq: 1,
                    stream: "stderr" as const,
                },
            ],
        });
        domains.setToolCalls("alpha", [
            {
                callId: "call-1",
                ctxId: "ctx-alpha",
                completedAt: "2026-07-09T00:00:01.000Z",
                inputSummary: '{"cmd":"pwd"}',
                instance: "alpha" as never,
                source: "tui",
                startedAt: "2026-07-09T00:00:00.000Z",
                status: "completed",
                termination: "exited",
                toolName: "bash_run",
            },
        ]);
        domains.setApprovals("alpha", [
            {
                approvalId: "approval-1",
                callId: "call-1",
                ctxId: "ctx-alpha",
                createdAt: "2026-07-09T00:00:00.000Z",
                expiresAt: "2026-07-09T00:10:00.000Z",
                inputSummary: '{"cmd":"rm"}',
                instance: "alpha" as never,
                reason: "needs review",
                riskLevel: "high",
                source: "tui",
                status: "pending",
                toolName: "bash_run",
                workspace: "/projects/alpha",
            },
        ]);
    }
}
