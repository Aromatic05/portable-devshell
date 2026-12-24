import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { JsonValue, OperationalOverview } from "@portable-devshell/shared";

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
} from "../../../src/view/page/explorer/renderer/Registry.js";
import { AccessPanel } from "../../../src/view/page/explorer/shell/AccessPanel.js";
import { MethodsPanel } from "../../../src/view/page/explorer/shell/MethodsPanel.js";
import { WebTestDomains } from "../../support/DomainHarness.js";
import {
    clickConfirmed,
    createInvokeMock,
    createMockObjectClient,
    makeExplorerContext,
    objHeader,
    renderExplorerOverview,
    renderWithDomains,
} from "./ExplorerTestSupport.js";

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
        const invoke = createInvokeMock(
            {
                "/extensions#get": {
                    activeGeneration: "gen-001",
                    enabled: true,
                    id: "browser",
                    name: "Browser",
                    retired: [],
                    state: "active",
                    version: "1.2.3",
                },
            },
            (path, method, input) => ({ ok: true, path, method, input }) as JsonValue,
        );
        renderExplorerOverview(
            domains,
            [
                objHeader("/extensions/browser/events", "stream", "stream"),
                objHeader("/instances/demo/session", "browser.session", "capability", {
                    extensionId: "browser",
                }),
            ],
            "/extensions/browser",
            invoke,
        );

        await waitFor(() =>
            expect(invoke).toHaveBeenCalledWith("/extensions", "get", { extensionId: "browser" }),
        );
        expect(screen.getByText("1.2.3")).toBeInTheDocument();
        expect(screen.getByText("demo / session")).toBeInTheDocument();
        expect(screen.getByRole("link", { name: /Browser Panel/ })).toHaveAttribute(
            "href",
            "#/extensions/browser-panel",
        );

        fireEvent.click(screen.getByRole("button", { name: "Reload" }));
        await waitFor(() =>
            expect(invoke).toHaveBeenCalledWith("/extensions", "reload", {
                extensionId: "browser",
            }),
        );

        clickConfirmed("Disable");
        await waitFor(() =>
            expect(invoke).toHaveBeenCalledWith("/extensions", "disable", {
                extensionId: "browser",
            }),
        );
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
        Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
        const invoke = createInvokeMock({
            shareUrl: { shareId: "sh-1", url: "https://example.test/download/secret-token" },
        });
        renderExplorerOverview(
            domains,
            [objHeader("/extensions/artifact", "control.extensions.artifact")],
            "/extensions/artifact",
            invoke,
        );

        fireEvent.click(screen.getByRole("button", { name: "Copy link" }));
        await waitFor(() => {
            expect(invoke).toHaveBeenCalledWith("/extensions/artifact", "shareUrl", {
                shareId: "sh-1",
            });
            expect(writeText).toHaveBeenCalledWith("https://example.test/download/secret-token");
        });
        clickConfirmed("Revoke");
        await waitFor(() =>
            expect(invoke).toHaveBeenCalledWith("/extensions/artifact", "revoke", {
                shareId: "sh-1",
            }),
        );
        clickConfirmed("Cancel");
        await waitFor(() =>
            expect(invoke).toHaveBeenCalledWith("/extensions/artifact", "cancelTransfer", {
                transferId: "tr-1",
            }),
        );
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
        renderExplorerOverview(
            domains,
            [
                objHeader("/instances/demo", "instance-bundle", "state", { status: "disabled" }),
                objHeader("/instances/demo/file", "file", "capability", { status: "disabled" }),
                objHeader("/instances/demo/bash", "bash", "capability", { status: "disabled" }),
                objHeader("/instances/demo/logs", "instance.logs", "capability", {
                    status: "disabled",
                }),
            ],
            "/instances/demo",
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
        renderExplorerOverview(
            domains,
            [objHeader("/instances/demo", "instance-bundle", "state", { revision: 2 })],
            "/instances/demo",
        );

        expect(screen.getByText("stopped · disconnected")).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Start" })).toBeEnabled();
        expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
    });

    it("InstanceLogsView reads real logs from /instances/<name>/logs", async () => {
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
        renderExplorerOverview(
            new WebTestDomains(),
            [objHeader("/instances/demo/logs", "instance.logs", "capability")],
            "/instances/demo/logs",
            invoke,
        );

        await waitFor(() =>
            expect(invoke).toHaveBeenCalledWith("/instances/demo/logs", "read", { limit: 150 }),
        );
        expect(await screen.findByText("worker ready")).toBeInTheDocument();
    });

    it("ExplorerViewModel.syncRoute fetches list only once on initial boot and MethodsPanel shows canonical summaries", async () => {
        const client = createMockObjectClient(
            [objHeader("/extensions", "control.extensions", "collection")],
            {
                describeMethods: [
                    { allowed: true, name: "disable", mutating: true, visibility: "owner" },
                ],
            },
        );
        const vm = new ExplorerViewModel(client);
        await vm.syncRoute(undefined, "/extensions");
        expect(client.list).toHaveBeenCalledTimes(1);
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
        const invoke = createInvokeMock(
            {
                listApprovals: {
                    approvals: [
                        {
                            approvalId: "apr-1",
                            clientName: "Claude Desktop",
                            instance: "demo",
                            status: "pending",
                        },
                    ],
                },
                status: { running: true },
            },
            (_p, method, input) => ({ ok: true, method, input }) as JsonValue,
        );
        renderExplorerOverview(
            new WebTestDomains(),
            [objHeader("/control/auth", "control.auth", "capability")],
            "/control/auth",
            invoke,
        );

        expect(await screen.findByText("Claude Desktop")).toBeInTheDocument();
        expect(screen.getByText("Pair Android App")).toBeInTheDocument();
        expect(screen.getByText("Policy Diagnostics & Revocation Leases")).toBeInTheDocument();

        fireEvent.click(screen.getByRole("button", { name: "Approve" }));
        await waitFor(() =>
            expect(invoke).toHaveBeenCalledWith("/control/auth", "decideApproval", {
                approvalId: "apr-1",
                decision: "approve",
            }),
        );
    });

    it("SecretOverviewView lists all scopes, renders extension slots, and encodes bytesBase64 on save", async () => {
        const invoke = createInvokeMock(
            {
                persistentList: {
                    secrets: [
                        {
                            bytes: 8,
                            key: "EXISTING_KEY",
                            scope: "control",
                            visibility: "model-hidden",
                        },
                    ],
                },
                slots: {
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
                },
            },
            (_p, method, input) => ({ ok: true, method, input }) as JsonValue,
        );
        renderExplorerOverview(
            new WebTestDomains(),
            [objHeader("/control/secret", "control.secret", "capability")],
            "/control/secret",
            invoke,
        );

        expect(await screen.findByText("EXISTING_KEY")).toBeInTheDocument();
        expect(await screen.findByText("TAVILY_API_KEY")).toBeInTheDocument();
        expect(invoke).toHaveBeenCalledWith("/control/secret", "persistentList", {});
        expect(invoke).toHaveBeenCalledWith("/control/secret", "slots", {});

        fireEvent.click(screen.getByRole("button", { name: "Configure" }));
        fireEvent.change(screen.getByLabelText("Secret value"), { target: { value: "s3cr3t!" } });
        fireEvent.click(screen.getByRole("button", { name: "Save" }));
        await waitFor(() =>
            expect(invoke).toHaveBeenCalledWith("/control/secret", "persistentSet", {
                bytesBase64: btoa("s3cr3t!"),
                key: "TAVILY_API_KEY",
                scope: "extension:web",
                visibility: "model-hidden",
            }),
        );
    });

    it("InstanceLogsView filters by source and expands log rows with metadata", async () => {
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
        renderExplorerOverview(
            new WebTestDomains(),
            [objHeader("/instances/demo/logs", "instance.logs", "capability")],
            "/instances/demo/logs",
            invoke,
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
            objHeader("/instances/demo/secret", "secret", "capability", { extensionId: "secret" }),
            objHeader("/control/secret", "control.secret", "capability"),
        ]);
        expect(hasCustomOverviewRenderer(findExplorerNode(root, "/instances/demo/secret")!)).toBe(
            false,
        );
        expect(hasCustomOverviewRenderer(findExplorerNode(root, "/control/secret")!)).toBe(true);
    });

    it("ConfigEditorView preserves unsaved drafts across parent re-renders and background refreshes", async () => {
        const domains = new WebTestDomains();
        const invoke = createInvokeMock({
            get: { description: "initial note", enabled: true },
            schema: {
                properties: { description: { type: "string" }, enabled: { type: "boolean" } },
                type: "object",
            },
        });
        const headers = [objHeader("/instances/demo", "instance-bundle")];
        const { rerenderWithDomains } = renderWithDomains(
            domains,
            <ConfigEditorView
                ctx={makeExplorerContext(domains, headers, "/instances/demo", invoke)}
                targetPath="/config/instances/demo"
            />,
        );

        const descInput = (await screen.findByDisplayValue("initial note")) as HTMLInputElement;
        fireEvent.change(descInput, { target: { value: "unsaved local edit" } });
        expect(descInput).toHaveValue("unsaved local edit");
        const getCallsBefore = invoke.mock.calls.filter(([, m]) => m === "get").length;

        rerenderWithDomains(
            <ConfigEditorView
                ctx={makeExplorerContext(domains, headers, "/instances/demo", invoke)}
                targetPath="/config/instances/demo"
            />,
        );
        expect(descInput).toHaveValue("unsaved local edit");
        expect(invoke.mock.calls.filter(([, m]) => m === "get").length).toBe(getCallsBefore);

        const cfgHeaders = [objHeader("/config/control", "control.config.control")];
        const standalone = renderWithDomains(
            domains,
            <ConfigEditorView
                ctx={makeExplorerContext(domains, cfgHeaders, "/config/control", invoke, {
                    stateSnapshot: { logLevel: "info" },
                })}
            />,
        );
        const logInput = (await standalone.findByDisplayValue("info")) as HTMLInputElement;
        fireEvent.change(logInput, { target: { value: "debug" } });
        expect(logInput).toHaveValue("debug");

        standalone.rerenderWithDomains(
            <ConfigEditorView
                ctx={makeExplorerContext(domains, cfgHeaders, "/config/control", invoke, {
                    stateSnapshot: { logLevel: "warn" },
                })}
            />,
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
        const baseProps = {
            activeSpace: ROOT_EXPLORER_SPACE,
            allowPathEdit: true,
            methods: [{ allowed: true, name: "get" }],
            onExplain,
            path: "/control/auth",
            spaces: [ROOT_EXPLORER_SPACE],
        };
        const { rerender } = render(
            <AccessPanel {...baseProps} availablePaths={["/instances/demo", "/control/auth"]} />,
        );
        const targetInput = screen.getByLabelText("Target Path") as HTMLInputElement;
        fireEvent.change(targetInput, { target: { value: "/instances/demo/bash" } });
        fireEvent.click(screen.getByRole("button", { name: "Explain" }));
        expect(await screen.findByText("ALLOWED")).toBeInTheDocument();

        rerender(
            <AccessPanel
                {...baseProps}
                availablePaths={["/instances/demo", "/control/auth", "/debug/audit"]}
            />,
        );
        expect(targetInput).toHaveValue("/instances/demo/bash");
        expect(screen.getByText("ALLOWED")).toBeInTheDocument();
    });

    it("/extensions/access renders remote access endpoints table with lifecycle actions and upsert form", async () => {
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
        const invoke = createInvokeMock(
            { list: endpoints as unknown as JsonValue },
            (_p, method, input) => ({ input, method, ok: true }) as JsonValue,
        );
        renderExplorerOverview(
            new WebTestDomains(),
            [objHeader("/extensions/access", "control.extensions.access", "capability")],
            "/extensions/access",
            invoke,
        );

        expect(await screen.findByText("cloudflare-mcp")).toBeInTheDocument();
        expect(screen.getByText("https://mcp.example.test")).toBeInTheDocument();
        expect(screen.getByText("ssh exited with code 255")).toBeInTheDocument();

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

        const sshRow = document.querySelector<HTMLElement>('tr[data-access-endpoint="ssh-web"]')!;
        fireEvent.click(within(sshRow).getByRole("button", { name: "Enable" }));
        await screen.findByText(/Enabled endpoint "ssh-web"/u);
        expect(invoke).toHaveBeenCalledWith("/extensions/access", "enable", { id: "ssh-web" });

        fireEvent.click(screen.getByRole("button", { name: "Reload" }));
        await screen.findByText(/Reloaded access endpoints/u);
        expect(invoke).toHaveBeenCalledWith("/extensions/access", "reload", undefined);

        fireEvent.click(screen.getByRole("button", { name: "+ Add Endpoint" }));
        fireEvent.change(screen.getByLabelText("Endpoint ID"), { target: { value: "cf-web" } });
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
        const invoke = createInvokeMock(
            { list: endpoints as unknown as JsonValue },
            (_p, method, input) => ({ input, method, ok: true }) as JsonValue,
        );
        renderExplorerOverview(
            new WebTestDomains(),
            [objHeader("/extensions/access", "control.extensions.access", "capability")],
            "/extensions/access",
            invoke,
        );

        const cfRow = (await screen.findByText("cf-existing")).closest("tr")!;
        fireEvent.click(within(cfRow).getByRole("button", { name: "Edit" }));
        expect(screen.getByDisplayValue("--protocol http2")).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Save Endpoint" })).toBeEnabled();
        fireEvent.click(screen.getByRole("button", { name: "Save Endpoint" }));
        await screen.findByText(/Saved access endpoint "cf-existing"/u);
        const findSet = (id: string) =>
            invoke.mock.calls.find(
                (c) => c[1] === "set" && (c[2] as Record<string, unknown>)?.id === id,
            )?.[2];
        expect(findSet("cf-existing")).toEqual({
            arguments: ["--protocol", "http2"],
            binary: "/usr/local/bin/cloudflared",
            enabled: true,
            id: "cf-existing",
            provider: "cloudflared",
            publicUrl: "https://mcp.example.test",
            target: "mcp",
        });

        const sshRow = screen.getByText("ssh-existing").closest("tr")!;
        fireEvent.click(within(sshRow).getByRole("button", { name: "Edit" }));
        for (const v of ["bastion.example.test", "tunnel", "2222", "9443", "~/.ssh/id_ed25519"]) {
            expect(screen.getByDisplayValue(v)).toBeInTheDocument();
        }
        fireEvent.click(screen.getByRole("button", { name: "Save Endpoint" }));
        await screen.findByText(/Saved access endpoint "ssh-existing"/u);
        const sshPayload = findSet("ssh-existing") as Record<string, unknown>;
        expect(sshPayload).toEqual({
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
        expect(sshPayload.arguments).toBeUndefined();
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
        const invoke = createInvokeMock(
            {
                listSessions: [{ expiresAt: "2027-01-01T00:00:00Z", id: "sess-remote-1" }],
                status: { authMode: "oauth2", oauthReady: true, running: true },
            },
            [],
        );
        const headers = [
            objHeader("/control/auth", "control.auth", "control"),
            objHeader("/instances/local-pc", "instance.bundle", "instance-bundle"),
        ];
        const authCtx = makeExplorerContext(domains, headers, "/control/auth", invoke);
        const updateConfig = vi.fn(async () => true);
        (authCtx.store as unknown as { updateConfig: typeof updateConfig }).updateConfig =
            updateConfig;
        const { unmount } = renderWithDomains(domains, resolveOverview(authCtx));

        const tokenBtn = await screen.findByRole("button", { name: "Approval Token" });
        expect(tokenBtn).toBeDisabled();
        fireEvent.click(tokenBtn);
        expect(updateConfig).not.toHaveBeenCalled();

        const sessRow = (await screen.findByText("sess-remote-1")).closest("tr")!;
        expect(within(sessRow).queryByText("current")).toBeNull();
        unmount();

        renderExplorerOverview(domains, headers, "/instances/local-pc", invoke);
        expect(screen.getByText("http://[::1]:17890/local-pc/mcp")).toBeInTheDocument();
    });
});

const resolveOverview = (ctx: ReturnType<typeof makeExplorerContext>) =>
    resolveExplorerOverviewRenderer(ctx.node)(ctx);
