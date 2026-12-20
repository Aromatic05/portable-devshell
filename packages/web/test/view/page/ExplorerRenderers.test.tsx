import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { JsonValue, ObjectClient } from "@portable-devshell/shared";

import { WebDomainProvider } from "../../../src/app/domain/Context.js";
import { WebStore } from "../../../src/state/Store.js";
import {
    buildExplorerTree,
    findExplorerNode,
    ROOT_EXPLORER_SPACE,
} from "../../../src/view/page/explorer/model/Tree.js";
import { ExplorerViewModel } from "../../../src/view/page/explorer/model/ViewModel.js";
import {
    resolveExplorerOverviewRenderer,
    type ExplorerNodeContext,
} from "../../../src/view/page/explorer/renderer/Registry.js";
import { MethodsPanel } from "../../../src/view/page/explorer/shell/MethodsPanel.js";
import { WebTestDomains } from "../../support/DomainHarness.js";

function makeContext(
    domains: WebTestDomains,
    headers: Parameters<typeof buildExplorerTree>[0],
    targetPath: string,
    invoke: ExplorerNodeContext["invoke"],
): ExplorerNodeContext {
    const root = buildExplorerTree(headers);
    const node = findExplorerNode(root, targetPath);
    if (!node) throw new Error(`Missing test node ${targetPath}`);
    return {
        activeSpace: ROOT_EXPLORER_SPACE,
        explain: vi.fn(),
        invoke,
        navigate: vi.fn(),
        node,
        refresh: vi.fn(async () => undefined),
        root,
        spaces: [ROOT_EXPLORER_SPACE],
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

describe("Explorer renderers aligned with unified object tree", () => {
    it("ExtensionDetailView fetches metadata and runs lifecycle via /extensions with extensionId", async () => {
        const domains = new WebTestDomains();
        domains.extension.patch({
            extensions: [
                {
                    enabled: true,
                    id: "browser",
                    name: "Browser",
                    state: "active",
                    version: "1.2.3",
                },
            ],
            webPages: [{ extensionId: "browser", id: "browser-panel", title: "Browser Panel" }],
        });

        const invoke = vi.fn(async (path: string, method: string, input?: JsonValue) => {
            if (path === "/extensions" && method === "get") {
                return {
                    activeGeneration: "gen-001",
                    enabled: true,
                    id: "browser",
                    name: "Browser",
                    retired: [],
                    state: "active",
                    version: "1.2.3",
                };
            }
            return { ok: true, path, method, input } as JsonValue;
        });

        const ctx = makeContext(
            domains,
            [
                {
                    definitionId: "stream",
                    kind: "stream",
                    path: "/extensions/browser/events",
                    revision: 1,
                    status: "active",
                    uuid: "ev",
                },
                {
                    definitionId: "browser.session",
                    extensionId: "browser",
                    kind: "capability",
                    path: "/instances/demo/session",
                    revision: 1,
                    status: "active",
                    uuid: "cap",
                },
            ],
            "/extensions/browser",
            invoke,
        );

        render(
            <WebDomainProvider domains={domains.domains}>
                {resolveExplorerOverviewRenderer(ctx.node)(ctx)}
            </WebDomainProvider>,
        );

        await waitFor(() => {
            expect(invoke).toHaveBeenCalledWith("/extensions", "get", { extensionId: "browser" });
        });
        expect(screen.getByText("1.2.3")).toBeInTheDocument();
        expect(screen.getByText("demo / session")).toBeInTheDocument();
        expect(screen.getByRole("link", { name: /Browser Panel/ })).toHaveAttribute(
            "href",
            "#/extensions/browser-panel",
        );

        fireEvent.click(screen.getByRole("button", { name: "Reload" }));
        await waitFor(() => {
            expect(invoke).toHaveBeenCalledWith("/extensions", "reload", {
                extensionId: "browser",
            });
        });

        fireEvent.click(screen.getByRole("button", { name: "Disable" }));
        fireEvent.click(screen.getByRole("button", { name: "Confirm Disable" }));
        await waitFor(() => {
            expect(invoke).toHaveBeenCalledWith("/extensions", "disable", {
                extensionId: "browser",
            });
        });
    });

    it("ArtifactsOverviewView routes revoke, shareUrl, and cancelTransfer to /extensions/artifact", async () => {
        const domains = new WebTestDomains();
        domains.artifact.set({
            lastSeq: 1,
            shares: [
                {
                    downloadCount: 1,
                    downloadName: "report.pdf",
                    expiresAtMs: Date.now() + 60_000,
                    maxDownloads: 5,
                    shareId: "sh-1",
                    source: { instance: "demo", kind: "file", path: "/tmp/report.pdf" },
                    state: "active",
                    url: "[redacted]",
                } as any,
            ],
            status: "connected" as any,
            transfers: [
                {
                    createdAt: "2026-12-20T00:00:00Z",
                    source: { instance: "demo", kind: "file", path: "/tmp/a" },
                    status: "transferring",
                    target: { instance: "prod", path: "/tmp/a" },
                    transferId: "tr-1",
                } as any,
            ],
        });

        const writeText = vi.fn(async () => undefined);
        Object.defineProperty(navigator, "clipboard", {
            configurable: true,
            value: { writeText },
        });

        const invoke = vi.fn(async (_path: string, method: string) => {
            if (method === "shareUrl") {
                return { shareId: "sh-1", url: "https://example.test/download/secret-token" };
            }
            return { ok: true };
        });

        const ctx = makeContext(
            domains,
            [
                {
                    definitionId: "control.extensions.artifact",
                    kind: "state",
                    path: "/extensions/artifact",
                    revision: 1,
                    status: "active",
                    uuid: "art",
                },
            ],
            "/extensions/artifact",
            invoke,
        );

        render(
            <WebDomainProvider domains={domains.domains}>
                {resolveExplorerOverviewRenderer(ctx.node)(ctx)}
            </WebDomainProvider>,
        );

        fireEvent.click(screen.getByRole("button", { name: "Copy link" }));
        await waitFor(() => {
            expect(invoke).toHaveBeenCalledWith("/extensions/artifact", "shareUrl", {
                shareId: "sh-1",
            });
            expect(writeText).toHaveBeenCalledWith("https://example.test/download/secret-token");
        });

        fireEvent.click(screen.getByRole("button", { name: "Revoke" }));
        fireEvent.click(screen.getByRole("button", { name: "Confirm Revoke" }));
        await waitFor(() => {
            expect(invoke).toHaveBeenCalledWith("/extensions/artifact", "revoke", {
                shareId: "sh-1",
            });
        });

        fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
        fireEvent.click(screen.getByRole("button", { name: "Confirm Cancel" }));
        await waitFor(() => {
            expect(invoke).toHaveBeenCalledWith("/extensions/artifact", "cancelTransfer", {
                transferId: "tr-1",
            });
        });
    });

    it("InstanceOverviewView distinguishes config vs runtime state and groups unprefixed capabilities", async () => {
        const domains = new WebTestDomains();
        domains.setInstances([
            {
                enabled: false,
                mcpEnabled: true,
                name: "demo",
                provider: "local",
                snapshot: {
                    connectionState: "disconnected",
                    daemonState: "stopped",
                    lastSeq: 0,
                    name: "demo" as any,
                    ready: false,
                    status: "stopped",
                },
            },
        ]);

        const invoke = vi.fn(async () => ({ ok: true }));
        const ctx = makeContext(
            domains,
            [
                {
                    definitionId: "instance-bundle",
                    kind: "state",
                    path: "/instances/demo",
                    revision: 1,
                    status: "disabled",
                    uuid: "demo",
                },
                {
                    definitionId: "file",
                    kind: "capability",
                    path: "/instances/demo/file",
                    revision: 1,
                    status: "disabled",
                    uuid: "file",
                },
                {
                    definitionId: "bash",
                    kind: "capability",
                    path: "/instances/demo/bash",
                    revision: 1,
                    status: "disabled",
                    uuid: "bash",
                },
                {
                    definitionId: "instance.logs",
                    kind: "capability",
                    path: "/instances/demo/logs",
                    revision: 1,
                    status: "disabled",
                    uuid: "logs",
                },
            ],
            "/instances/demo",
            invoke,
        );

        render(
            <WebDomainProvider domains={domains.domains}>
                {resolveExplorerOverviewRenderer(ctx.node)(ctx)}
            </WebDomainProvider>,
        );

        expect(screen.getByText("Config State")).toBeInTheDocument();
        expect(screen.getByText("Runtime State")).toBeInTheDocument();
        expect(screen.getByText("Execution & Files")).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "file" })).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "bash" })).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Start" })).toBeDisabled();
    });

    it("InstanceLogsView reads real logs from /instances/<name>/logs", async () => {
        const domains = new WebTestDomains();
        const invoke = vi.fn(async () => [
            {
                at: "2026-12-20T08:00:00Z",
                instanceName: "demo",
                message: "worker ready",
                seq: 1,
                source: "daemon",
                stream: "stdout",
            },
        ]);
        const ctx = makeContext(
            domains,
            [
                {
                    definitionId: "instance.logs",
                    kind: "capability",
                    path: "/instances/demo/logs",
                    revision: 1,
                    status: "active",
                    uuid: "logs",
                },
            ],
            "/instances/demo/logs",
            invoke,
        );

        render(
            <WebDomainProvider domains={domains.domains}>
                {resolveExplorerOverviewRenderer(ctx.node)(ctx)}
            </WebDomainProvider>,
        );

        await waitFor(() => {
            expect(invoke).toHaveBeenCalledWith("/instances/demo/logs", "read", { limit: 150 });
        });
        expect(await screen.findByText("worker ready")).toBeInTheDocument();
    });

    it("ExplorerViewModel.syncRoute fetches list only once on initial boot and MethodsPanel shows canonical summaries", async () => {
        const list = vi.fn(async () => ({
            objects: [
                {
                    definitionId: "control.extensions",
                    kind: "collection" as const,
                    path: "/extensions",
                    revision: 1,
                    status: "active" as const,
                    uuid: "exts",
                },
            ],
            revision: 1,
        }));
        const describe = vi.fn(async () => ({
            definition: { id: "control.extensions", kind: "control", scope: "control" },
            handle: {
                definitionId: "control.extensions",
                kind: "control",
                objectId: "/extensions",
                path: "/extensions",
                uuid: "exts",
            },
            methods: [{ allowed: true, name: "disable", mutating: true, visibility: "owner" }],
        }));
        const client: ObjectClient = {
            describe,
            invoke: vi.fn(async () => null),
            list,
            subscribe: vi.fn(async () => {
                throw new Error("no stream in unit test");
            }),
        };

        const vm = new ExplorerViewModel(client);
        await vm.syncRoute(undefined, "/extensions");
        expect(list).toHaveBeenCalledTimes(1);
        expect(vm.state.selectedPath).toBe("/extensions");
        vm.close();

        render(
            <MethodsPanel
                allowWorkspace={false}
                methods={[
                    { allowed: true, mutating: true, name: "disable", visibility: "owner" },
                    { allowed: true, mutating: false, name: "shareUrl", visibility: "owner" },
                ]}
                mode="methods"
                onInvoke={vi.fn(async () => null)}
                path="/extensions"
            />,
        );
        expect(
            screen.getByText("Disable an extension ({ extensionId, cascade? })."),
        ).toBeInTheDocument();
        expect(
            screen.getByText("Resolve the active download URL for a specific share."),
        ).toBeInTheDocument();
    });
});
