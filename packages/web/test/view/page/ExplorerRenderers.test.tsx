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
    hasCustomOverviewRenderer,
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
                } as never,
            ],
            status: "connected" as never,
            transfers: [
                {
                    createdAt: "2026-12-20T00:00:00Z",
                    source: { instance: "demo", kind: "file", path: "/tmp/a" },
                    status: "transferring",
                    target: { instance: "prod", path: "/tmp/a" },
                    transferId: "tr-1",
                } as never,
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
                    name: "demo" as never,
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

    it("AccessOverviewView loads auth status, decides OAuth approvals, and embeds MobilePairCard", async () => {
        const domains = new WebTestDomains();
        const invoke = vi.fn(async (_path: string, method: string, input?: JsonValue) => {
            if (method === "status") return { running: true };
            if (method === "listApprovals") {
                return {
                    approvals: [
                        {
                            approvalId: "apr-1",
                            clientName: "Claude Desktop",
                            instance: "demo",
                            status: "pending",
                        },
                    ],
                };
            }
            return { ok: true, method, input } as JsonValue;
        });

        const ctx = makeContext(
            domains,
            [
                {
                    definitionId: "control.auth",
                    kind: "capability",
                    path: "/control/auth",
                    revision: 1,
                    status: "active",
                    uuid: "auth",
                },
            ],
            "/control/auth",
            invoke,
        );

        render(
            <WebDomainProvider domains={domains.domains}>
                {resolveExplorerOverviewRenderer(ctx.node)(ctx)}
            </WebDomainProvider>,
        );

        expect(await screen.findByText("Claude Desktop")).toBeInTheDocument();
        expect(screen.getByText("Pair Android App")).toBeInTheDocument();
        expect(screen.getByText("Policy Diagnostics & Revocation Leases")).toBeInTheDocument();

        fireEvent.click(screen.getByRole("button", { name: "Approve" }));
        await waitFor(() => {
            expect(invoke).toHaveBeenCalledWith("/control/auth", "decideApproval", {
                approvalId: "apr-1",
                decision: "approve",
            });
        });
    });

    it("SecretOverviewView lists all scopes, renders extension slots, and encodes bytesBase64 on save", async () => {
        const domains = new WebTestDomains();
        const invoke = vi.fn(async (_path: string, method: string, input?: JsonValue) => {
            if (method === "persistentList") {
                return {
                    secrets: [
                        {
                            bytes: 8,
                            key: "EXISTING_KEY",
                            scope: "control",
                            visibility: "model-hidden",
                        },
                    ],
                };
            }
            if (method === "slots") {
                return {
                    slots: [
                        {
                            configured: false,
                            extensionId: "web",
                            key: "TAVILY_API_KEY",
                            optional: true,
                            scope: "extension:web",
                            summary: "Tavily search API key",
                            visibility: "model-hidden",
                        },
                    ],
                };
            }
            return { ok: true, method, input } as JsonValue;
        });

        const ctx = makeContext(
            domains,
            [
                {
                    definitionId: "control.secret",
                    kind: "capability",
                    path: "/control/secret",
                    revision: 1,
                    status: "active",
                    uuid: "secret",
                },
            ],
            "/control/secret",
            invoke,
        );

        render(
            <WebDomainProvider domains={domains.domains}>
                {resolveExplorerOverviewRenderer(ctx.node)(ctx)}
            </WebDomainProvider>,
        );

        expect(await screen.findByText("EXISTING_KEY")).toBeInTheDocument();
        expect(await screen.findByText("TAVILY_API_KEY")).toBeInTheDocument();
        expect(invoke).toHaveBeenCalledWith("/control/secret", "persistentList", {});
        expect(invoke).toHaveBeenCalledWith("/control/secret", "slots", {});

        fireEvent.click(screen.getByRole("button", { name: "Configure" }));
        fireEvent.change(screen.getByLabelText("Secret value"), { target: { value: "s3cr3t!" } });
        fireEvent.click(screen.getByRole("button", { name: "Save" }));

        await waitFor(() => {
            expect(invoke).toHaveBeenCalledWith("/control/secret", "persistentSet", {
                bytesBase64: btoa("s3cr3t!"),
                key: "TAVILY_API_KEY",
                scope: "extension:web",
                visibility: "model-hidden",
            });
        });
    });

    it("InstanceLogsView filters by source and expands log rows with metadata", async () => {
        const domains = new WebTestDomains();
        const invoke = vi.fn(async () => [
            {
                at: "2026-12-20T08:00:00Z",
                ctxId: "ctx-1234567890abcdef",
                instanceName: "demo",
                message: "hello from bash",
                seq: 10,
                source: "mcp",
                stream: "stdout",
                toolName: "bash_run",
            },
            {
                at: "2026-12-20T08:00:01Z",
                instanceName: "demo",
                message: "daemon started",
                seq: 11,
                source: "worker",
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

        expect(await screen.findByText("hello from bash")).toBeInTheDocument();
        expect(screen.getByText("bash_run")).toBeInTheDocument();
        expect(screen.getByText("daemon started")).toBeInTheDocument();

        fireEvent.change(screen.getByLabelText("Filter by log source"), {
            target: { value: "worker" },
        });
        expect(screen.queryByText("hello from bash")).not.toBeInTheDocument();
        expect(screen.getByText("daemon started")).toBeInTheDocument();
    });

    it("does not hijack instance-scoped /instances/<name>/secret with control SecretOverviewView", () => {
        const root = buildExplorerTree([
            {
                definitionId: "secret",
                extensionId: "secret",
                kind: "capability",
                path: "/instances/demo/secret",
                revision: 1,
                status: "active",
                uuid: "inst-sec",
            },
            {
                definitionId: "control.secret",
                kind: "capability",
                path: "/control/secret",
                revision: 1,
                status: "active",
                uuid: "ctrl-sec",
            },
        ]);
        const instSecret = findExplorerNode(root, "/instances/demo/secret")!;
        const ctrlSecret = findExplorerNode(root, "/control/secret")!;
        expect(hasCustomOverviewRenderer(instSecret)).toBe(false);
        expect(hasCustomOverviewRenderer(ctrlSecret)).toBe(true);
    });
});
