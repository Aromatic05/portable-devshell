import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { JsonValue, ObjectClient, OperationalOverview } from "@portable-devshell/shared";

import { WebDomainProvider } from "../../../src/app/domain/Context.js";
import { WebStore } from "../../../src/state/Store.js";
import {
    buildExplorerTree,
    findExplorerNode,
    ROOT_EXPLORER_SPACE,
} from "../../../src/view/page/explorer/model/Tree.js";
import { ExplorerViewModel } from "../../../src/view/page/explorer/model/ViewModel.js";
import { ConfigEditorView } from "../../../src/view/page/explorer/renderer/ConfigEditor.js";
import {
    hasCustomOverviewRenderer,
    resolveExplorerOverviewRenderer,
    type ExplorerNodeContext,
} from "../../../src/view/page/explorer/renderer/Registry.js";
import { AccessPanel } from "../../../src/view/page/explorer/shell/AccessPanel.js";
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

    it("InstanceOverviewView prefers live domains.instances snapshot over stale domains.overview snapshot", () => {
        const domains = new WebTestDomains();
        domains.overview.patch({
            overview: {
                activity: [],
                alerts: [],
                controller: { uptimeSeconds: 60 },
                instances: [
                    {
                        name: "demo",
                        pendingApprovals: 0,
                        snapshot: {
                            daemonState: "running",
                            providerKind: "local",
                            status: "ready",
                            workerState: "connected",
                        },
                    },
                ],
            } as unknown as OperationalOverview,
        });
        domains.setInstances([
            {
                enabled: true,
                name: "demo",
                snapshot: {
                    daemonState: "stopped",
                    providerKind: "local",
                    status: "stopped",
                    workerState: "disconnected",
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
                    revision: 2,
                    status: "active",
                    uuid: "demo",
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

        expect(screen.getByText("stopped · disconnected")).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Start" })).toBeEnabled();
        expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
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

    it("ConfigEditorView preserves unsaved drafts across parent re-renders and background refreshes", async () => {
        const domains = new WebTestDomains();
        const invoke = vi.fn(async (_path: string, method: string) => {
            if (method === "get") {
                return { description: "initial note", enabled: true };
            }
            if (method === "schema") {
                return {
                    properties: {
                        description: { type: "string" },
                        enabled: { type: "boolean" },
                    },
                    type: "object",
                };
            }
            return { ok: true };
        });

        const headers = [
            {
                definitionId: "instance-bundle",
                kind: "state" as const,
                path: "/instances/demo",
                revision: 1,
                status: "active" as const,
                uuid: "inst-demo",
            },
        ];
        const ctx1 = makeContext(domains, headers, "/instances/demo", invoke);
        const { rerender } = render(
            <WebDomainProvider domains={domains.domains}>
                <ConfigEditorView ctx={ctx1} targetPath="/config/instances/demo" />
            </WebDomainProvider>,
        );

        const descInput = (await screen.findByDisplayValue("initial note")) as HTMLInputElement;
        fireEvent.change(descInput, { target: { value: "unsaved local edit" } });
        expect(descInput).toHaveValue("unsaved local edit");
        const getCallsBefore = invoke.mock.calls.filter(([, m]) => m === "get").length;

        // Re-rendering with a fresh ctx object reference must NOT refetch or clear the draft.
        const ctx2 = makeContext(domains, headers, "/instances/demo", invoke);
        rerender(
            <WebDomainProvider domains={domains.domains}>
                <ConfigEditorView ctx={ctx2} targetPath="/config/instances/demo" />
            </WebDomainProvider>,
        );
        expect(descInput).toHaveValue("unsaved local edit");
        expect(invoke.mock.calls.filter(([, m]) => m === "get").length).toBe(getCallsBefore);

        // Standalone /config/* mode also preserves dirty drafts when stateSnapshot refreshes.
        const cfgHeaders = [
            {
                definitionId: "control.config.control",
                kind: "state" as const,
                path: "/config/control",
                revision: 1,
                status: "active" as const,
                uuid: "cfg-ctrl",
            },
        ];
        const standalone1: ExplorerNodeContext = {
            ...makeContext(domains, cfgHeaders, "/config/control", invoke),
            stateSnapshot: { logLevel: "info" },
        };
        const standalone = render(
            <WebDomainProvider domains={domains.domains}>
                <ConfigEditorView ctx={standalone1} />
            </WebDomainProvider>,
        );
        const logInput = (await standalone.findByDisplayValue("info")) as HTMLInputElement;
        fireEvent.change(logInput, { target: { value: "debug" } });
        expect(logInput).toHaveValue("debug");

        const standalone2: ExplorerNodeContext = {
            ...makeContext(domains, cfgHeaders, "/config/control", invoke),
            stateSnapshot: { logLevel: "warn" },
        };
        standalone.rerender(
            <WebDomainProvider domains={domains.domains}>
                <ConfigEditorView ctx={standalone2} />
            </WebDomainProvider>,
        );
        expect(logInput).toHaveValue("debug");
    });

    it("AccessPanel preserves user input and Explain output across parent re-renders", async () => {
        const onExplain = vi.fn(async () => ({
            actor: { kind: "owner" as const },
            allowed: true,
            effectiveSpace: { kind: "root" as const },
            layer: "owner",
            reason: "Owner access allowed.",
            rules: [],
            trace: ["owner: pass"],
        }));

        const { rerender } = render(
            <AccessPanel
                activeSpace={ROOT_EXPLORER_SPACE}
                allowPathEdit
                availablePaths={["/instances/demo", "/control/auth"]}
                methods={[{ allowed: true, name: "get" }]}
                onExplain={onExplain}
                path="/control/auth"
                spaces={[ROOT_EXPLORER_SPACE]}
            />,
        );

        const targetInput = screen.getByLabelText("Target Path") as HTMLInputElement;
        fireEvent.change(targetInput, { target: { value: "/instances/demo/bash" } });
        fireEvent.click(screen.getByRole("button", { name: "Explain" }));
        expect(await screen.findByText("ALLOWED")).toBeInTheDocument();

        // Fresh array references on parent re-render must NOT wipe targetPath or result.
        rerender(
            <AccessPanel
                activeSpace={ROOT_EXPLORER_SPACE}
                allowPathEdit
                availablePaths={["/instances/demo", "/control/auth", "/debug/audit"]}
                methods={[{ allowed: true, name: "get" }]}
                onExplain={onExplain}
                path="/control/auth"
                spaces={[ROOT_EXPLORER_SPACE]}
            />,
        );
        expect(targetInput).toHaveValue("/instances/demo/bash");
        expect(screen.getByText("ALLOWED")).toBeInTheDocument();
    });

    it("/extensions/access renders remote access endpoints table with lifecycle actions and upsert form", async () => {
        const domains = new WebTestDomains();
        const endpoints = [
            {
                enabled: true,
                id: "cloudflare-mcp",
                origin: "http://127.0.0.1:4100/mcp",
                provider: "cloudflared",
                publicUrl: "https://mcp.example.test",
                state: "running",
                target: "mcp",
            },
            {
                enabled: false,
                error: "ssh exited with code 255",
                id: "ssh-web",
                provider: "ssh",
                state: "disabled",
                target: "web",
            },
        ];
        const invoke = vi.fn(async (_path: string, method: string, input?: JsonValue) => {
            if (method === "list") return endpoints as unknown as JsonValue;
            return { input, method, ok: true } as unknown as JsonValue;
        });
        const headers = [
            {
                definitionId: "control.extensions.access",
                kind: "capability" as const,
                path: "/extensions/access",
                revision: 1,
                status: "active" as const,
                uuid: "ext-access",
            },
        ];
        const ctx = makeContext(domains, headers, "/extensions/access", invoke);
        const renderer = resolveExplorerOverviewRenderer(ctx.node);
        render(<WebDomainProvider domains={domains.domains}>{renderer(ctx)}</WebDomainProvider>);

        expect(await screen.findByText("cloudflare-mcp")).toBeInTheDocument();
        expect(screen.getByText("https://mcp.example.test")).toBeInTheDocument();
        expect(screen.getByText("ssh exited with code 255")).toBeInTheDocument();

        // Disable running endpoint (requires inline confirmation)
        const cfRow = document.querySelector<HTMLElement>(
            'tr[data-access-endpoint="cloudflare-mcp"]',
        )!;
        fireEvent.click(within(cfRow).getByRole("button", { name: "Disable" }));
        expect(invoke).not.toHaveBeenCalledWith("/extensions/access", "disable", {
            id: "cloudflare-mcp",
        });
        fireEvent.click(within(cfRow).getByRole("button", { name: "Confirm Disable" }));
        await screen.findByText(/Disabled endpoint "cloudflare-mcp"/u);
        expect(invoke).toHaveBeenCalledWith("/extensions/access", "disable", {
            id: "cloudflare-mcp",
        });

        // Enable disabled endpoint
        const sshRow = document.querySelector<HTMLElement>('tr[data-access-endpoint="ssh-web"]')!;
        fireEvent.click(within(sshRow).getByRole("button", { name: "Enable" }));
        await screen.findByText(/Enabled endpoint "ssh-web"/u);
        expect(invoke).toHaveBeenCalledWith("/extensions/access", "enable", { id: "ssh-web" });

        // Reload endpoints
        fireEvent.click(screen.getByRole("button", { name: "Reload" }));
        await screen.findByText(/Reloaded access endpoints/u);
        expect(invoke).toHaveBeenCalledWith("/extensions/access", "reload", undefined);

        // Add endpoint via structured form
        fireEvent.click(screen.getByRole("button", { name: "+ Add Endpoint" }));
        fireEvent.change(screen.getByLabelText("Endpoint ID"), {
            target: { value: "cf-web" },
        });
        fireEvent.change(screen.getByLabelText("Tunnel Token"), {
            target: { value: "secret-token-123" },
        });
        fireEvent.click(screen.getByRole("button", { name: "Save Endpoint" }));
        await screen.findByText(/Saved access endpoint "cf-web"/u);
        expect(invoke).toHaveBeenCalledWith(
            "/extensions/access",
            "set",
            expect.objectContaining({
                enabled: true,
                id: "cf-web",
                provider: "cloudflared",
                target: "mcp",
                token: "secret-token-123",
            }),
        );
    });

    it("AccessEndpointsView hydrates all edit fields, preserves cloudflared token when hasToken=true, and omits arguments on ssh", async () => {
        const domains = new WebTestDomains();
        const endpoints = [
            {
                arguments: ["--protocol", "http2"],
                binary: "/usr/local/bin/cloudflared",
                enabled: true,
                hasToken: true,
                id: "cf-existing",
                provider: "cloudflared",
                publicUrl: "https://mcp.example.test",
                state: "running",
                target: "mcp",
            },
            {
                binary: "/usr/bin/ssh",
                enabled: true,
                host: "bastion.example.test",
                id: "ssh-existing",
                identityFile: "~/.ssh/id_ed25519",
                options: ["ServerAliveInterval=30"],
                port: 2222,
                provider: "ssh",
                remoteBindHost: "0.0.0.0",
                remotePort: 9443,
                state: "running",
                target: "web",
                user: "tunnel",
            },
        ];
        const invoke = vi.fn(async (_path: string, method: string, input?: JsonValue) => {
            if (method === "list") return endpoints as unknown as JsonValue;
            return { input, method, ok: true } as unknown as JsonValue;
        });
        const headers = [
            {
                definitionId: "control.extensions.access",
                kind: "capability" as const,
                path: "/extensions/access",
                revision: 1,
                status: "active" as const,
                uuid: "ext-access",
            },
        ];
        const ctx = makeContext(domains, headers, "/extensions/access", invoke);
        render(
            <WebDomainProvider domains={domains.domains}>
                {resolveExplorerOverviewRenderer(ctx.node)(ctx)}
            </WebDomainProvider>,
        );

        // Edit cloudflared without re-entering token -> Save Endpoint is enabled and omits token!
        const cfRow = (await screen.findByText("cf-existing")).closest("tr")!;
        fireEvent.click(within(cfRow).getByRole("button", { name: "Edit" }));
        expect(screen.getByDisplayValue("--protocol http2")).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Save Endpoint" })).toBeEnabled();
        fireEvent.click(screen.getByRole("button", { name: "Save Endpoint" }));
        await screen.findByText(/Saved access endpoint "cf-existing"/u);
        const cfCall = invoke.mock.calls.find(
            (call) =>
                call[1] === "set" && (call[2] as Record<string, unknown>)?.id === "cf-existing",
        );
        expect(cfCall?.[2]).toEqual({
            arguments: ["--protocol", "http2"],
            binary: "/usr/local/bin/cloudflared",
            enabled: true,
            id: "cf-existing",
            provider: "cloudflared",
            publicUrl: "https://mcp.example.test",
            target: "mcp",
        });

        // Edit ssh -> hydrates host/user/port/remotePort/identityFile/options and NEVER sends arguments
        const sshRow = screen.getByText("ssh-existing").closest("tr")!;
        fireEvent.click(within(sshRow).getByRole("button", { name: "Edit" }));
        expect(screen.getByDisplayValue("bastion.example.test")).toBeInTheDocument();
        expect(screen.getByDisplayValue("tunnel")).toBeInTheDocument();
        expect(screen.getByDisplayValue("2222")).toBeInTheDocument();
        expect(screen.getByDisplayValue("9443")).toBeInTheDocument();
        expect(screen.getByDisplayValue("~/.ssh/id_ed25519")).toBeInTheDocument();
        fireEvent.click(screen.getByRole("button", { name: "Save Endpoint" }));
        await screen.findByText(/Saved access endpoint "ssh-existing"/u);
        const sshCall = invoke.mock.calls.find(
            (call) =>
                call[1] === "set" && (call[2] as Record<string, unknown>)?.id === "ssh-existing",
        );
        expect(sshCall?.[2]).toEqual({
            binary: "/usr/bin/ssh",
            enabled: true,
            host: "bastion.example.test",
            id: "ssh-existing",
            identityFile: "~/.ssh/id_ed25519",
            options: ["ServerAliveInterval=30"],
            port: 2222,
            provider: "ssh",
            remoteBindHost: "0.0.0.0",
            remotePort: 9443,
            target: "web",
            user: "tunnel",
        });
        expect((sshCall?.[2] as Record<string, unknown>).arguments).toBeUndefined();

        // ExtensionDetailView wrapper preserves lifecycle controls + Extension & Runtime sub-tab
        expect(screen.getByRole("button", { name: "Reload Extension" })).toBeInTheDocument();
        expect(screen.getByRole("tab", { name: "Extension & Runtime" })).toBeInTheDocument();
    });

    it("preserves configured OAuth2 approval token on /control/auth, avoids false current session badge, and formats IPv6/wildcard MCP host", async () => {
        const domains = new WebTestDomains();
        domains.setConfig({
            instances: [
                {
                    enabled: true,
                    mcp: { auth: "oauth2", enabled: true, path: "/local-pc/mcp" },
                    name: "local-pc",
                    provider: "local",
                },
            ],
            mcp: {
                enabled: true,
                listenHost: "::1",
                listenPort: 17890,
                oauth2: { approval: "token", token: "********" },
            },
            web: { auth: "token", enabled: true },
        } as never);
        const invoke = vi.fn(async (_path: string, method: string) => {
            if (method === "status") return { authMode: "oauth2", oauthReady: true, running: true };
            if (method === "listSessions")
                return [{ expiresAt: "2027-01-01T00:00:00Z", id: "sess-remote-1" }];
            return [];
        });
        const headers = [
            {
                definitionId: "control.auth",
                kind: "control" as const,
                path: "/control/auth",
                revision: 1,
                status: "active" as const,
                uuid: "ctrl-auth",
            },
            {
                definitionId: "instance.bundle",
                kind: "instance-bundle" as const,
                path: "/instances/local-pc",
                revision: 1,
                status: "active" as const,
                uuid: "inst-local-pc",
            },
        ];
        const authCtx = makeContext(domains, headers, "/control/auth", invoke);
        const updateConfig = vi.fn(async () => true);
        (authCtx.store as unknown as { updateConfig: typeof updateConfig }).updateConfig =
            updateConfig;

        const { unmount } = render(
            <WebDomainProvider domains={domains.domains}>
                {resolveExplorerOverviewRenderer(authCtx.node)(authCtx)}
            </WebDomainProvider>,
        );

        // Already in token mode -> Approval Token chip is disabled and clicking does NOT call updateConfig
        const tokenBtn = await screen.findByRole("button", { name: "Approval Token" });
        expect(tokenBtn).toBeDisabled();
        fireEvent.click(tokenBtn);
        expect(updateConfig).not.toHaveBeenCalled();

        // Single web session without backend current:true must NOT show a false "current" badge
        const sessRow = (await screen.findByText("sess-remote-1")).closest("tr")!;
        expect(within(sessRow).queryByText("current")).toBeNull();
        unmount();

        // Instance overview formats IPv6 listenHost with brackets
        const instCtx = makeContext(domains, headers, "/instances/local-pc", invoke);
        render(
            <WebDomainProvider domains={domains.domains}>
                {resolveExplorerOverviewRenderer(instCtx.node)(instCtx)}
            </WebDomainProvider>,
        );
        expect(screen.getByText("http://[::1]:17890/local-pc/mcp")).toBeInTheDocument();
    });
});
