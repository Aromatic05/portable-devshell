import assert from "node:assert/strict";
import test from "node:test";
import type {
    ReverseInviteCreateInput,
    ReverseInviteCreateResult,
    ReverseInviteRecord,
    ReverseMigrationDirective,
} from "@portable-devshell/shared";

import {
    TuiAppStore,
    TuiCommandDispatcher,
    TuiFocusManager,
    TuiKeyDispatcher,
    buildFocusGraphForState,
    selectFooterShortcuts,
    topTuiOverlay,
    type TuiCommandDispatcherOptions,
    type TuiKeyPress,
} from "../../src/testing.ts";
import { buildHelpPageBoxes } from "../../src/view/page/Help.ts";
import { buildContextualHelpLines } from "../../src/state/route/Help.ts";
import { TuiTestDomains } from "../support/DomainHarness.ts";

function makeInvite(
    overrides: Partial<ReverseInviteRecord> = {},
): ReverseInviteRecord {
    return {
        codePrefix: "inv_abc1",
        createdAt: "2026-12-01T00:00:00.000Z",
        enrolledInstances: ["node-a"],
        expiresAt: "2099-12-31T23:59:59.000Z",
        inviteId: "inv-active",
        label: "lab-nodes",
        maxUses: 5,
        revoked: false,
        usedCount: 1,
        ...overrides,
    };
}

function makeMigration(
    overrides: Partial<ReverseMigrationDirective> = {},
): ReverseMigrationDirective {
    return {
        completedInstances: ["node-done"],
        controllerUrl: "https://new-control.example",
        createdAt: "2026-12-10T10:00:00.000Z",
        failedInstances: {
            "node-fail": "TLS handshake failed",
        },
        migrationId: "mig-42",
        spkiSha256: "sha256-pin-abc",
        targetInstances: ["node-done", "node-pending", "node-fail"],
        ...overrides,
    };
}

function createHarness(
    overrides: Partial<TuiCommandDispatcherOptions> = {},
) {
    const domains = new TuiTestDomains();
    domains.setInstances([
        { enabled: true, mcpEnabled: true, name: "alpha" },
    ]);
    const store = new TuiAppStore({ domains: domains.reader });
    store.setSelectedPage("instances");
    store.setSelectedInstance("alpha");
    store.setFocusScope("mainBoxes");
    store.setMainFocusId("create-instance");

    const focusManager = new TuiFocusManager(store, {
        boxIdForLine: () => undefined,
        currentPage: () => store.getState().ui.selectedPage,
        expandedKeyFor: () => undefined,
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
    const dispatcher = new TuiCommandDispatcher({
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
    const keys = new TuiKeyDispatcher();

    async function press(key: TuiKeyPress) {
        const intents = keys.dispatch(
            store.getState().interaction.focusScope,
            key,
        );
        await dispatcher.dispatchMany(intents);
        return intents;
    }

    async function typeText(text: string) {
        for (const ch of text) {
            await press({ input: ch, key: {} });
        }
    }

    return {
        dispatcher,
        domains,
        focusManager,
        keys,
        press,
        store,
        typeText,
        top: () => topTuiOverlay(store.getState().interaction.overlays),
    };
}

test("Instances keybindings open Reverse Invites (i/I) and Migration (g/G) without colliding on other pages", async () => {
    let listCalls = 0;
    let statusCalls = 0;
    const h = createHarness({
        onGetReverseMigrationStatus: async () => {
            statusCalls += 1;
            return { migration: null };
        },
        onListReverseInvites: async () => {
            listCalls += 1;
            return { invites: [] };
        },
    });

    // Footer & help document the shortcuts on Instances
    const shortcuts = selectFooterShortcuts(h.store.getState());
    assert.ok(shortcuts.includes("i invites"));
    assert.ok(shortcuts.includes("g migrate"));
    assert.ok(
        buildContextualHelpLines(h.store.getState()).some((line) =>
            line.includes("Reverse Invites") && line.includes("Migration"),
        ),
    );
    const helpBox = buildHelpPageBoxes(h.store.getState()).find(
        (box) => box.id === "help-readonly",
    );
    assert.ok(helpBox);
    h.store.toggleExpanded(helpBox.expandedKey);
    const expandedHelpBox = buildHelpPageBoxes(h.store.getState()).find(
        (box) => box.id === "help-readonly",
    );
    assert.ok(
        expandedHelpBox?.expandedLines.some(
            (line) =>
                line.text.includes("Reverse Invites") &&
                line.text.includes("Reverse Control Address Migration"),
        ),
    );

    // Non-instances page ignores i/g
    h.store.setSelectedPage("overview");
    await h.press({ input: "i", key: {} });
    await h.press({ input: "g", key: {} });
    assert.equal(h.top(), undefined);
    assert.equal(listCalls, 0);
    assert.equal(statusCalls, 0);

    // Instances page opens Invites with I and closes with Esc
    h.store.setSelectedPage("instances");
    await h.press({ input: "I", key: {} });
    assert.equal(h.top()?.kind, "reverse-invites");
    assert.equal(h.store.getState().interaction.focusScope, "reverseInvites");
    assert.equal(listCalls, 1);
    assert.ok(
        selectFooterShortcuts(h.store.getState()).includes("c create"),
    );

    await h.press({ input: "", key: { escape: true } });
    assert.equal(h.top(), undefined);
    assert.equal(h.store.getState().interaction.focusScope, "mainBoxes");

    // Instances page opens Migration with G and closes with Esc
    await h.press({ input: "G", key: {} });
    assert.equal(h.top()?.kind, "reverse-migration");
    assert.equal(h.store.getState().interaction.focusScope, "reverseMigration");
    assert.equal(statusCalls, 1);
    assert.ok(
        selectFooterShortcuts(h.store.getState()).includes("s start"),
    );

    await h.press({ input: "", key: { escape: true } });
    assert.equal(h.top(), undefined);
    assert.equal(h.store.getState().interaction.focusScope, "mainBoxes");
});

test("Reverse Invites: list, refresh, navigate, create with validation, inspect commands, and return cleanly", async () => {
    const initialInvites = [
        makeInvite({ inviteId: "inv-1", label: "first" }),
        makeInvite({ inviteId: "inv-2", label: undefined, revoked: true }),
    ];
    let currentInvites = [...initialInvites];
    const createdInputs: Array<ReverseInviteCreateInput | undefined> = [];

    const h = createHarness({
        onCreateReverseInvite: async (input) => {
            createdInputs.push(input);
            const createdRecord = makeInvite({
                inviteId: "inv-new",
                label: input?.label,
                maxUses: input?.maxUses ?? 1,
                usedCount: 0,
                enrolledInstances: [],
            });
            currentInvites = [createdRecord, ...currentInvites];
            const result: ReverseInviteCreateResult = {
                commands: {
                    linux: "curl -fsSL https://ctrl.test/enroll.sh | sh -s -- inv_secret_99",
                    macos: "curl -fsSL https://ctrl.test/enroll.sh | sh -s -- inv_secret_99",
                    windows: "irm https://ctrl.test/enroll.ps1 | iex",
                },
                controllerUrl: "https://ctrl.test",
                invite: createdRecord,
                inviteCode: "inv_secret_99",
                shareUrl: "https://ctrl.test/join/inv_secret_99",
            };
            return result;
        },
        onListReverseInvites: async () => ({ invites: currentInvites }),
    });

    await h.press({ input: "i", key: {} });
    let overlay = h.top();
    assert.equal(overlay?.kind, "reverse-invites");
    assert.equal(overlay.loading, false);
    assert.equal(overlay.invites.length, 2);
    assert.equal(overlay.selectedIndex, 0);

    // Navigate with j/k and arrows
    await h.press({ input: "j", key: {} });
    overlay = h.top();
    assert.ok(overlay?.kind === "reverse-invites");
    assert.equal(overlay.selectedIndex, 1);

    await h.press({ input: "", key: { upArrow: true } });
    overlay = h.top();
    assert.ok(overlay?.kind === "reverse-invites");
    assert.equal(overlay.selectedIndex, 0);

    // Explicit refresh with r
    await h.press({ input: "r", key: {} });
    overlay = h.top();
    assert.ok(overlay?.kind === "reverse-invites");
    assert.equal(overlay.status, "Invites refreshed.");

    // Open create form with c, then Esc closes form back to list (not entire overlay)
    await h.press({ input: "c", key: {} });
    assert.equal(
        h.store.getState().interaction.focusScope,
        "reverseInvitesForm",
    );
    overlay = h.top();
    assert.ok(overlay?.kind === "reverse-invites" && overlay.form !== undefined);
    await h.press({ input: "", key: { escape: true } });
    assert.equal(h.store.getState().interaction.focusScope, "reverseInvites");
    overlay = h.top();
    assert.ok(overlay?.kind === "reverse-invites" && overlay.form === undefined);

    // Re-open with n, test invalid maxUses validation, then valid creation
    await h.press({ input: "n", key: {} });
    await h.typeText("gpu-box");
    // Move to maxUses
    await h.press({ input: "", key: { tab: true } });
    // Clear default "1" and type "101" (out of range)
    await h.press({ input: "", key: { backspace: true } });
    await h.typeText("101");
    await h.press({ input: "", key: { return: true } });
    overlay = h.top();
    assert.ok(overlay?.kind === "reverse-invites" && overlay.form !== undefined);
    assert.match(overlay.form.error ?? "", /1 and 100/);
    assert.equal(createdInputs.length, 0);

    // Fix maxUses to 3
    await h.press({ input: "", key: { backspace: true } });
    await h.press({ input: "", key: { backspace: true } });
    await h.press({ input: "", key: { backspace: true } });
    await h.typeText("3");

    // Move to ttlSeconds (default 86400 = 24h) and step right to 3d (259200)
    await h.press({ input: "", key: { downArrow: true } });
    await h.press({ input: "", key: { rightArrow: true } });
    overlay = h.top();
    assert.ok(overlay?.kind === "reverse-invites" && overlay.form !== undefined);
    assert.equal(overlay.form.ttlSeconds, "259200");

    // Submit form
    await h.press({ input: "", key: { return: true } });
    assert.deepEqual(createdInputs, [
        { label: "gpu-box", maxUses: 3, ttlSeconds: 259200 },
    ]);

    // Created invite opens text-detail view with code, shareUrl, and OS commands
    const detail = h.top();
    assert.equal(detail?.kind, "text-detail");
    assert.equal(h.store.getState().interaction.focusScope, "textDetail");
    assert.match(detail.body, /inv_secret_99/);
    assert.match(detail.body, /https:\/\/ctrl\.test\/join\/inv_secret_99/);
    assert.match(detail.body, /Linux:/);
    assert.match(detail.body, /macOS:/);
    assert.match(detail.body, /Windows:/);
    assert.match(detail.body, /enroll\.ps1/);

    // Esc closes text-detail back to refreshed reverse-invites list
    await h.press({ input: "", key: { escape: true } });
    overlay = h.top();
    assert.ok(overlay?.kind === "reverse-invites");
    assert.equal(overlay.form, undefined);
    assert.equal(overlay.invites.length, 3);
    assert.equal(overlay.invites[0]?.inviteId, "inv-new");
    assert.equal(h.store.getState().interaction.focusScope, "reverseInvites");

    // Second Esc closes reverse-invites overlay back to Instances
    await h.press({ input: "", key: { escape: true } });
    assert.equal(h.top(), undefined);
    assert.equal(h.store.getState().interaction.focusScope, "mainBoxes");
});

test("Reverse Invites: revoke requires active invite and confirms with default Cancel focus", async () => {
    let invites: ReverseInviteRecord[] = [
        makeInvite({ inviteId: "inv-active", label: "active-one" }),
        makeInvite({ inviteId: "inv-revoked", revoked: true }),
        makeInvite({
            inviteId: "inv-expired",
            expiresAt: "2020-01-01T00:00:00.000Z",
        }),
        makeInvite({ inviteId: "inv-exhausted", maxUses: 2, usedCount: 2 }),
    ];
    const revokedIds: string[] = [];

    const h = createHarness({
        onListReverseInvites: async () => ({ invites }),
        onRevokeReverseInvite: async (inviteId) => {
            revokedIds.push(inviteId);
            invites = invites.map((item) =>
                item.inviteId === inviteId ? { ...item, revoked: true } : item,
            );
            return { inviteId, revoked: true };
        },
    });

    await h.press({ input: "i", key: {} });

    // Inactive invites cannot open revoke confirmation
    for (const index of [1, 2, 3]) {
        await h.press({ input: "j", key: {} });
        const before = h.top();
        assert.ok(before?.kind === "reverse-invites");
        assert.equal(before.selectedIndex, index);
        await h.press({ input: "x", key: {} });
        assert.equal(h.top()?.kind, "reverse-invites");
    }

    // Move back to active invite (index 0) and press d to revoke
    await h.press({ input: "", key: { home: true } });
    await h.press({ input: "d", key: {} });
    const confirm = h.top();
    assert.equal(confirm?.kind, "confirmation");
    assert.equal(confirm.selectedAction, "cancel");
    assert.equal(h.store.getState().interaction.focusScope, "confirm");

    // Pressing Enter while Cancel is focused aborts revocation
    await h.press({ input: "", key: { return: true } });
    assert.equal(revokedIds.length, 0);
    assert.equal(h.top()?.kind, "reverse-invites");
    assert.equal(h.store.getState().interaction.focusScope, "reverseInvites");

    // Open confirm again with x, move to Confirm, and accept
    await h.press({ input: "x", key: {} });
    await h.press({ input: "", key: { rightArrow: true } });
    const focusedConfirm = h.top();
    assert.ok(focusedConfirm?.kind === "confirmation");
    assert.equal(focusedConfirm.selectedAction, "confirm");

    await h.press({ input: "", key: { return: true } });
    assert.deepEqual(revokedIds, ["inv-active"]);
    const after = h.top();
    assert.ok(after?.kind === "reverse-invites");
    assert.equal(after.invites[0]?.revoked, true);
    assert.equal(h.store.getState().interaction.focusScope, "reverseInvites");
});

test("Reverse Invites: RPC errors on load and create surface cleanly without crashing", async () => {
    let failList = true;
    const h = createHarness({
        onCreateReverseInvite: async () => {
            throw new Error("control rejected invite");
        },
        onListReverseInvites: async () => {
            if (failList) throw new Error("network timeout");
            return { invites: [] };
        },
    });

    await h.press({ input: "i", key: {} });
    let overlay = h.top();
    assert.ok(overlay?.kind === "reverse-invites");
    assert.equal(overlay.loading, false);
    assert.equal(overlay.error, "network timeout");

    // Retry succeeds after recovery
    failList = false;
    await h.press({ input: "r", key: {} });
    overlay = h.top();
    assert.ok(overlay?.kind === "reverse-invites");
    assert.equal(overlay.error, undefined);

    // Create RPC failure stays in form with error
    await h.press({ input: "c", key: {} });
    await h.press({ input: "", key: { return: true } });
    overlay = h.top();
    assert.ok(overlay?.kind === "reverse-invites" && overlay.form !== undefined);
    assert.equal(overlay.form.error, "control rejected invite");
    assert.equal(overlay.form.submitting, false);
    assert.equal(
        h.store.getState().interaction.focusScope,
        "reverseInvitesForm",
    );
});

test("Reverse Address Migration: start with confirm cancel/accept, status refresh, and cancel active migration", async () => {
    let activeMigration: ReverseMigrationDirective | null = null;
    const startedInputs: Array<{ controllerUrl: string; spkiSha256?: string }> =
        [];
    let cancelCalls = 0;

    const h = createHarness({
        onCancelReverseMigration: async (migrationId) => {
            assert.equal(migrationId, "mig-42");
            cancelCalls += 1;
            activeMigration = null;
            return { cancelled: true };
        },
        onGetReverseMigrationStatus: async () => ({
            migration: activeMigration,
        }),
        onStartReverseMigration: async (input) => {
            startedInputs.push(input);
            activeMigration = makeMigration({
                controllerUrl: input.controllerUrl,
                spkiSha256: input.spkiSha256,
            });
            return activeMigration;
        },
    });

    // Open with g -> no active migration
    await h.press({ input: "g", key: {} });
    let overlay = h.top();
    assert.equal(overlay?.kind, "reverse-migration");
    assert.equal(overlay.loading, false);
    assert.equal(overlay.migration, null);

    // Canceling when none active does not open confirmation
    await h.press({ input: "x", key: {} });
    assert.equal(h.top()?.kind, "reverse-migration");

    // Open start form with s, Esc returns to migration overlay
    await h.press({ input: "s", key: {} });
    assert.equal(
        h.store.getState().interaction.focusScope,
        "reverseMigrationForm",
    );
    await h.press({ input: "", key: { escape: true } });
    assert.equal(h.store.getState().interaction.focusScope, "reverseMigration");
    overlay = h.top();
    assert.ok(
        overlay?.kind === "reverse-migration" && overlay.form === undefined,
    );

    // Re-open with n, blank submit shows validation error
    await h.press({ input: "n", key: {} });
    await h.press({ input: "", key: { return: true } });
    overlay = h.top();
    assert.ok(
        overlay?.kind === "reverse-migration" && overlay.form !== undefined,
    );
    assert.match(overlay.form.error ?? "", /required/i);

    // Type controllerUrl and optional spkiSha256, then Enter -> opens confirmation
    await h.typeText("https://migrated.example");
    await h.press({ input: "", key: { tab: true } });
    await h.typeText("pin-sha256-xyz");
    await h.press({ input: "", key: { return: true } });

    const startConfirm = h.top();
    assert.equal(startConfirm?.kind, "confirmation");
    assert.equal(startConfirm.selectedAction, "cancel");
    assert.match(startConfirm.body, /Keep the old Control address reachable/i);

    // Cancel confirmation -> back to form with inputs preserved
    await h.press({ input: "", key: { return: true } });
    assert.equal(startedInputs.length, 0);
    assert.equal(
        h.store.getState().interaction.focusScope,
        "reverseMigrationForm",
    );
    overlay = h.top();
    assert.ok(
        overlay?.kind === "reverse-migration" && overlay.form !== undefined,
    );
    assert.equal(overlay.form.controllerUrl, "https://migrated.example");
    assert.equal(overlay.form.spkiSha256, "pin-sha256-xyz");

    // Re-submit and confirm
    await h.press({ input: "", key: { return: true } });
    await h.press({ input: "", key: { rightArrow: true } });
    await h.press({ input: "", key: { return: true } });

    assert.deepEqual(startedInputs, [
        {
            controllerUrl: "https://migrated.example",
            spkiSha256: "pin-sha256-xyz",
        },
    ]);
    overlay = h.top();
    assert.ok(overlay?.kind === "reverse-migration");
    assert.equal(overlay.form, undefined);
    assert.equal(overlay.migration?.migrationId, "mig-42");
    assert.equal(h.store.getState().interaction.focusScope, "reverseMigration");

    // Attempting to start while active is blocked with helpful status
    await h.press({ input: "s", key: {} });
    assert.equal(h.store.getState().interaction.focusScope, "reverseMigration");
    overlay = h.top();
    assert.ok(overlay?.kind === "reverse-migration");
    assert.match(overlay.status ?? "", /Cancel the active migration/i);

    // Refresh works
    await h.press({ input: "r", key: {} });
    overlay = h.top();
    assert.ok(overlay?.kind === "reverse-migration");
    assert.equal(overlay.status, "Migration status refreshed.");

    // Cancel active migration: x opens confirmation with default Cancel focus
    await h.press({ input: "x", key: {} });
    const cancelConfirm = h.top();
    assert.equal(cancelConfirm?.kind, "confirmation");
    assert.equal(cancelConfirm.selectedAction, "cancel");

    // Cancel dialog -> keeps migration active
    await h.press({ input: "", key: { escape: true } });
    assert.equal(cancelCalls, 0);
    assert.equal(h.store.getState().interaction.focusScope, "reverseMigration");

    // Confirm cancel -> calls cancelMigration and updates status to null
    await h.press({ input: "c", key: {} });
    await h.press({ input: "", key: { rightArrow: true } });
    await h.press({ input: "", key: { return: true } });

    assert.equal(cancelCalls, 1);
    overlay = h.top();
    assert.ok(overlay?.kind === "reverse-migration");
    assert.equal(overlay.migration, null);
    assert.equal(h.store.getState().interaction.focusScope, "reverseMigration");

    // Esc closes migration overlay back to Instances
    await h.press({ input: "", key: { escape: true } });
    assert.equal(h.top(), undefined);
    assert.equal(h.store.getState().interaction.focusScope, "mainBoxes");
});

test("Reverse migration requires a successful idle status even after a failed refresh", async () => {
    let offline = true;
    const h = createHarness({
        onGetReverseMigrationStatus: async () => {
            if (offline) throw new Error("status unavailable");
            return { migration: null };
        },
    });
    await h.press({ input: "g", key: {} });
    for (const key of ["s", "n", "x"]) {
        await h.press({ input: key, key: {} });
        const overlay = h.top();
        assert.ok(overlay?.kind === "reverse-migration");
        assert.equal(overlay.error, "status unavailable");
        assert.equal(overlay.form, undefined);
        assert.equal(overlay.migration, undefined);
    }
    offline = false;
    await h.press({ input: "r", key: {} });
    offline = true;
    await h.press({ input: "r", key: {} });
    await h.press({ input: "s", key: {} });
    assert.equal(h.store.getState().interaction.focusScope, "reverseMigration");
    offline = false;
    await h.press({ input: "r", key: {} });
    await h.press({ input: "s", key: {} });
    assert.equal(h.store.getState().interaction.focusScope, "reverseMigrationForm");
});

test("Reverse migration confirmation never treats an already absent target as cancelled", async () => {
    const h = createHarness({
        onGetReverseMigrationStatus: async () => ({ migration: makeMigration() }),
        onCancelReverseMigration: async (id) => {
            assert.equal(id, "mig-42");
            return { cancelled: false };
        },
    });
    await h.press({ input: "g", key: {} });
    await h.press({ input: "x", key: {} });
    await h.press({ input: "", key: { rightArrow: true } });
    await h.press({ input: "", key: { return: true } });
    const overlay = h.top();
    assert.ok(overlay?.kind === "reverse-migration");
    assert.equal(overlay.migration, null);
    assert.equal(overlay.status, "No active migration to cancel.");
});
