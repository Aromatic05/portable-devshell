import { fireEvent, render, screen, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { JsonValue } from "@portable-devshell/shared";

import { readHashRoute, type WebRoute } from "../../../src/app/Route.js";
import { WebStore } from "../../../src/state/Store.js";
import { buildExplorerTree, findExplorerNode } from "../../../src/view/page/explorer/model/Tree.js";
import { ExtensionsListView } from "../../../src/view/page/explorer/renderer/PartitionRenderers.js";
import type { ExplorerNodeContext } from "../../../src/view/page/explorer/renderer/Registry.js";
import { WebTestDomains, withWebDomains } from "../../support/DomainHarness.js";

function makeExtensionsContext(
    domains: WebTestDomains,
    navigateRoute: (route: WebRoute) => void = () => undefined,
): ExplorerNodeContext {
    const root = buildExplorerTree([
        {
            definitionId: "control.extensions",
            kind: "collection",
            path: "/extensions",
            revision: 1,
            status: "active",
            uuid: "ext-root",
        },
    ]);
    const node = findExplorerNode(root, "/extensions")!;
    return {
        activeSpace: { id: "root", kind: "root", label: "root" },
        explain: vi.fn(async () => ({
            allowed: true,
            decision: "allow",
            reason: "ok",
            rules: [],
        })),
        invoke: vi.fn(async () => ({ ok: true }) as JsonValue),
        navigate: vi.fn(),
        navigateRoute,
        node,
        refresh: vi.fn(async () => undefined),
        root,
        spaces: [{ id: "root", kind: "root", label: "root" }],
        store: new WebStore(domains.domains),
        stream: {
            clear: vi.fn(),
            connected: false,
            events: [],
            gap: false,
            hasMore: false,
            loadOlder: vi.fn(),
            loadingMore: false,
            paused: false,
            togglePause: vi.fn(),
        },
    };
}

it("routes #/extensions to the Explorer extensions object and #/extensions/<id> to extension subpages", () => {
    expect(readHashRoute("#/extensions")).toEqual({ page: "extensions" });
    expect(readHashRoute("#/extensions/access")).toEqual({
        id: "access",
        page: "extension",
    });
});

it("displays installed optional extensions, failure banners, available official catalog, and lifecycle actions in /extensions", async () => {
    const domains = new WebTestDomains();
    domains.extension.patch({
        extensions: [
            {
                enabled: true,
                id: "web",
                name: "portable-devshell Web Research",
                selectedGeneration: "gen-web-123456",
                state: "installed",
                version: "0.1.0",
            },
            {
                enabled: true,
                failure: { message: "Worker helper crashed" },
                id: "computer",
                name: "portable-devshell Computer",
                state: "failed",
                version: "0.1.0",
            },
            {
                enabled: true,
                id: "access",
                name: "Access",
                state: "active",
                version: "0.1.0",
            },
        ],
        webApplications: [{ extensionId: "computer", id: "computer", title: "Computer" }],
        webPages: [{ extensionId: "access", id: "access", title: "Access" }],
    });

    const disable = vi.fn(async () => ({
        enabled: false,
        id: "web",
        retired: [],
        state: "disabled" as const,
    }));
    const reload = vi.fn(async (id: string) => ({
        enabled: true,
        id,
        retired: [],
        state: "active" as const,
    }));
    const remove = vi.fn(async (id: string, purge: boolean) => ({
        id,
        purged: purge,
        removed: true as const,
    }));
    const installFromCatalog = vi.fn(async (id: string) => ({
        extension: {
            enabled: true,
            id,
            retired: [],
            state: "installed" as const,
            version: "0.1.0",
        },
        ...(id === "browser"
            ? {
                  runtimeInstall: {
                      hint: 'Run "devshell browser runtime prepare" to download Playwright + Chromium on demand.',
                      status: "on-demand" as const,
                  },
              }
            : id === "agent"
              ? {
                    runtimeInstall: {
                        hint: 'Run "devshell extension install agent" once the target instance is ready.',
                        reason: "worker offline",
                        status: "skipped" as const,
                    },
                }
              : {}),
        version: "1.4.0",
    }));

    Object.assign(domains.extension, {
        disable,
        installFromCatalog,
        reload,
        remove,
    });

    const navigated: WebRoute[] = [];
    const ctx = makeExtensionsContext(domains, (route) => navigated.push(route));
    render(withWebDomains(domains, <ExtensionsListView ctx={ctx} />));

    // Failure banner appears for failed extension with quick Reload action.
    expect(screen.getByText(/1 extension needs attention/u)).toBeInTheDocument();
    expect(screen.getAllByText(/Worker helper crashed/u).length).toBeGreaterThanOrEqual(1);

    // Installed optional extension shows "Ready (lazy)" and Disable / Remove / Purge.
    const webCard = document.querySelector<HTMLElement>('[data-extension-id="web"]')!;
    expect(within(webCard).getByText("Ready (lazy)")).toBeInTheDocument();
    fireEvent.click(within(webCard).getByRole("button", { name: "Disable" }));
    await screen.findByText(/Disabled extension "web"/u);
    expect(disable).toHaveBeenCalledWith("web");

    // Purge opens confirmation dialog before calling remove(id, true).
    fireEvent.click(within(webCard).getByRole("button", { name: "Purge" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/permanently delete/iu)).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove & Purge" }));
    await screen.findByText(/Removed "web" and purged stored data/u);
    expect(remove).toHaveBeenCalledWith("web", true);

    // Available official catalog lists uninstalled official extensions (agent & browser) and installs via catalog RPC.
    const browserCatalogCard = document.querySelector<HTMLElement>(
        '[data-extension-catalog="browser"]',
    )!;
    expect(
        within(browserCatalogCard).getByText(/devshell browser runtime prepare/u),
    ).toBeInTheDocument();
    fireEvent.click(within(browserCatalogCard).getByRole("button", { name: "Install" }));
    await screen.findByText(
        /Installed official extension "browser"\. Run "devshell browser runtime prepare"/u,
    );
    expect(installFromCatalog).toHaveBeenCalledWith("browser");

    // Partial-success install where runtime fails surfaces an alert with reason and retry hint.
    const agentCatalogCard = document.querySelector<HTMLElement>(
        '[data-extension-catalog="agent"]',
    )!;
    fireEvent.click(within(agentCatalogCard).getByRole("button", { name: "Install" }));
    const partialAlert = await screen.findByText(
        /Installed "agent", but runtime install was skipped \(worker offline\)/u,
    );
    expect(partialAlert).toHaveAttribute("role", "alert");

    // Built-in extensions are collapsed by default and expand on toggle.
    expect(document.querySelector('[data-extension-id="access"]')).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Show built-ins" }));
    const accessCard = document.querySelector<HTMLElement>('[data-extension-id="access"]')!;
    fireEvent.click(within(accessCard).getByRole("button", { name: "Open Access" }));
    expect(navigated).toEqual([{ id: "access", page: "extension" }]);
});

it("keeps a third-party alias out of Browser metadata, search and removal labels", () => {
    const domains = new WebTestDomains();
    domains.extension.patch({
        extensions: [{ enabled: true, id: "playwright", state: "installed" }],
    });
    render(withWebDomains(domains, <ExtensionsListView ctx={makeExtensionsContext(domains)} />));
    const local = document.querySelector<HTMLElement>('tr[data-extension-id="playwright"]')!;
    expect(within(local).getByRole("button", { name: "playwright" })).toBeInTheDocument();
    expect(local).not.toHaveTextContent(/browser runtime prepare|persistent profiles/iu);
    fireEvent.click(within(local).getByRole("button", { name: "Remove" }));
    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveTextContent('Remove "playwright" (playwright)');
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "browser" } });
    expect(document.querySelector('[data-extension-id="playwright"]')).toBeNull();
    expect(document.querySelector('[data-extension-catalog="browser"]')).toBeInTheDocument();
});
