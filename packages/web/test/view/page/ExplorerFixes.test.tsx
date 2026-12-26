import { fireEvent, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { InstanceLogsView } from "../../../src/view/page/explorer/renderer/PartitionRenderers.js";
import { WebStore } from "../../../src/state/Store.js";
import { overviewAlertRoute } from "../../../src/view/ReadModel.js";
import { ExplorerPage } from "../../../src/view/page/explorer/Page.js";
import { ExplorerViewModel } from "../../../src/view/page/explorer/model/ViewModel.js";
import { WebTestDomains } from "../../support/DomainHarness.js";
import {
    createInvokeMock,
    createMockObjectClient,
    objHeader,
    renderExplorerOverview,
    renderWithDomains,
} from "./ExplorerTestSupport.js";

describe("Explorer renderer & stream fixes", () => {
    it("routes approval.oauthPending alert to /control/auth", () => {
        expect(overviewAlertRoute("approval.oauthPending")).toBe(
            "#/explorer?path=%2Fcontrol%2Fauth",
        );
    });

    it("NetworkReverseView parses inviteCode + OS commands, passes maxUses/ttlSeconds, and embeds ReverseMigrationPanel", async () => {
        const invoke = createInvokeMock(
            {
                createInvite: {
                    commands: {
                        linux: "devshell connect --invite CODE-99",
                        macos: "devshell connect --invite CODE-99",
                        windows: "devshell.exe connect --invite CODE-99",
                    },
                    invite: { expiresAt: "2027-01-02T00:00:00Z" },
                    inviteCode: "CODE-99",
                },
                listInvites: {
                    invites: [
                        {
                            expiresAt: "2027-01-01T00:00:00Z",
                            inviteId: "inv-1",
                            label: "laptop",
                            maxUses: 3,
                            usedCount: 1,
                        },
                    ],
                },
            },
            {},
        );
        renderExplorerOverview(
            new WebTestDomains(),
            [objHeader("/network/reverse", "control.network.reverse")],
            "/network/reverse",
            invoke,
        );

        expect(await screen.findByText("inv-1")).toBeInTheDocument();
        expect(screen.getByText("Control address migration")).toBeInTheDocument();
        for (const [label, value] of [
            ["Invite label", "ci"],
            ["Max uses", "5"],
            ["TTL seconds", "3600"],
        ] as const) {
            fireEvent.change(screen.getByLabelText(label), { target: { value } });
        }
        fireEvent.click(screen.getByRole("button", { name: "+ Create Invite" }));

        await waitFor(() =>
            expect(invoke).toHaveBeenCalledWith("/network/reverse", "createInvite", {
                label: "ci",
                maxUses: 5,
                ttlSeconds: 3600,
            }),
        );
        expect(await screen.findByText("CODE-99")).toBeInTheDocument();
        expect(screen.getByText("devshell.exe connect --invite CODE-99")).toBeInTheDocument();
    });

    it("NetworkDirectView reads endpoints.candidates and invokes reprobe", async () => {
        const invoke = vi.fn(async () => ({ delivered: 2 }));
        renderExplorerOverview(
            new WebTestDomains(),
            [objHeader("/network/direct", "control.network.direct")],
            "/network/direct",
            invoke,
            {
                stateSnapshot: {
                    endpoints: {
                        candidates: [{ host: "192.168.1.50", port: 4433, source: "lan" }],
                    },
                    listeningPort: 4433,
                    spkiSha256: "abc123",
                },
            },
        );
        expect(screen.getByText("192.168.1.50:4433 (lan)")).toBeInTheDocument();
        fireEvent.click(screen.getByRole("button", { name: "Re-probe" }));
        await waitFor(() => expect(invoke).toHaveBeenCalledWith("/network/direct", "reprobe", {}));
        expect(await screen.findByText(/broadcast to 2 connected workers/i)).toBeInTheDocument();
    });

    it("ControlServerView shows degraded status and instanceLoadFailures", async () => {
        const invoke = vi.fn(async () => ({
            degraded: true,
            degradedServices: ["mcp"],
            instanceCount: 1,
            instanceLoadFailures: [{ instance: "broken-box", message: "invalid TOML" }],
            pid: 4242,
            ready: false,
        }));
        renderExplorerOverview(
            new WebTestDomains(),
            [objHeader("/control/server", "control.server")],
            "/control/server",
            invoke,
        );
        expect(await screen.findByText("degraded")).toBeInTheDocument();
        expect(screen.getByText("broken-box")).toBeInTheDocument();
        expect(screen.getByText("invalid TOML")).toBeInTheDocument();
    });

    it("ExtensionDetailView respects hasConfig/configPath and makes webApps clickable links", async () => {
        const domains = new WebTestDomains();
        domains.extension.patch({
            extensions: [
                { enabled: true, id: "web", name: "Web", state: "active", version: "1.0.0" },
            ],
            webApplications: [{ extensionId: "web", id: "web-app", title: "Web Companion" }],
        });
        const invoke = vi.fn(async () => ({
            configPath: "/config/extensions/web",
            enabled: true,
            hasConfig: true,
            id: "web",
            state: "active",
            version: "1.0.0",
        }));
        const { ctx } = renderExplorerOverview(
            domains,
            [objHeader("/extensions/web", "extension.item")],
            "/extensions/web",
            invoke,
        );

        fireEvent.click(await screen.findByRole("button", { name: /Edit Config/i }));
        expect(ctx.navigate).toHaveBeenCalledWith("/config/extensions/web");
        expect(screen.getByRole("link", { name: /Web Companion/i })).toHaveAttribute(
            "href",
            "./extensions/web-app/",
        );
    });

    it("DebugLeasesView renders lease dependencies and MCP App leases with revoke", async () => {
        const invoke = createInvokeMock(
            {
                list: [
                    {
                        dependencies: { ctxId: "ctx-9", instanceIds: ["box-a"] },
                        expiresAtMs: Date.now() + 60_000,
                        id: "lease-1",
                        revocationReason: "policy changed",
                        state: "active",
                    },
                ],
                mcpAppLeases: [{ ctxId: "ctx-9", instance: "box-a", tokenCount: 2 }],
            },
            { revoked: true },
        );
        renderExplorerOverview(
            new WebTestDomains(),
            [objHeader("/debug/leases", "debug.leases", "collection")],
            "/debug/leases",
            invoke,
        );

        expect(await screen.findByText(/ctx:ctx-9/)).toBeInTheDocument();
        expect(screen.getByText("policy changed")).toBeInTheDocument();
        expect(screen.getByText("box-a")).toBeInTheDocument();

        fireEvent.click(screen.getAllByRole("button", { name: "Revoke" })[1]!);
        fireEvent.click(screen.getByRole("button", { name: "Confirm Revoke" }));
        await waitFor(() =>
            expect(invoke).toHaveBeenCalledWith("/debug/leases", "revokeMcpAppLease", {
                ctxId: "ctx-9",
                instance: "box-a",
            }),
        );
    });

    it("DebugPatchesView shows CLI-only info state and DebugRuntimeView shows runtimeStale + system metrics", async () => {
        const domains = new WebTestDomains();
        renderExplorerOverview(
            domains,
            [objHeader("/debug/patches", "debug.patches")],
            "/debug/patches",
            vi.fn(async () => {
                throw new Error("Debug patch operations are restricted to the local owner CLI.");
            }),
        );
        expect(await screen.findByText(/restricted to the local owner CLI/i)).toBeInTheDocument();
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();

        renderExplorerOverview(
            domains,
            [objHeader("/debug/runtime", "debug.runtime")],
            "/debug/runtime",
            vi.fn(async () => null),
            {
                stateSnapshot: {
                    arch: "x64",
                    memory: { heapUsedBytes: 1024 * 1024, rssBytes: 2 * 1024 * 1024 },
                    nodeVersion: "v24.0.0",
                    pid: 101,
                    platform: "linux",
                    ready: true,
                    runtimeStale: true,
                    system: {
                        cpuCount: 8,
                        cpuPercent: 12,
                        memoryAvailableBytes: 4 * 1024 * 1024 * 1024,
                        memoryPercent: 50,
                        memoryTotalBytes: 8 * 1024 * 1024 * 1024,
                    },
                    uptimeSeconds: 120,
                },
            },
        );
        expect(screen.getByText(/changed on disk since startup/i)).toBeInTheDocument();
        expect(screen.getByText("8 cores")).toBeInTheDocument();
        expect(screen.getByText("linux/x64")).toBeInTheDocument();
    });

    it("AccessOverviewView renders OAuth approval details, sessions, pair codes, and OAuth clients/grants", async () => {
        const invoke = createInvokeMock(
            {
                listApprovals: [
                    {
                        approvalId: "apr-9",
                        clientName: "Cursor",
                        expiresAt: "2027-01-01T00:00:00Z",
                        kind: "authorization",
                        redirectUris: ["http://127.0.0.1:9999/cb"],
                        requestedResources: ["https://mcp.local/demo"],
                        requestedScopes: ["mcp:read"],
                        status: "pending",
                    },
                ],
                listOAuthClients: [
                    {
                        clientId: "cli-1",
                        clientName: "CLI App",
                        redirectUris: ["http://localhost/cb"],
                    },
                ],
                listOAuthGrants: [{ clientId: "cli-1", grantId: "grant-1", scope: "openid mcp" }],
                listPairCodes: [{ expiresAt: "2027-01-01T00:00:00Z", id: "pair-1" }],
                listSessions: [{ expiresAt: "2027-01-01T00:00:00Z", id: "sess-1" }],
                status: { running: true },
            },
            { revoked: true },
        );
        renderExplorerOverview(
            new WebTestDomains(),
            [objHeader("/control/auth", "control.auth", "capability")],
            "/control/auth",
            invoke,
        );

        for (const text of [
            "https://mcp.local/demo",
            "http://127.0.0.1:9999/cb",
            "sess-1",
            "pair-1",
            "CLI App",
            "grant-1",
        ]) {
            expect(await screen.findByText(text)).toBeInTheDocument();
        }
        fireEvent.click(screen.getAllByRole("button", { name: "Revoke" })[0]!);
        fireEvent.click(screen.getByRole("button", { name: "Confirm Revoke" }));
        await waitFor(() =>
            expect(invoke).toHaveBeenCalledWith("/control/auth", "revokeSession", { id: "sess-1" }),
        );

        fireEvent.click(screen.getByRole("button", { name: "Deny" }));
        expect(invoke).not.toHaveBeenCalledWith("/control/auth", "decideApproval", {
            approvalId: "apr-9",
            decision: "deny",
        });
        fireEvent.click(screen.getByRole("button", { name: "Confirm Deny" }));
        await waitFor(() =>
            expect(invoke).toHaveBeenCalledWith("/control/auth", "decideApproval", {
                approvalId: "apr-9",
                decision: "deny",
            }),
        );
    });

    it("ExplorerViewModel.closeNodeStream closes active node stream and reconnect re-opens a dropped node stream", async () => {
        const closeMock = vi.fn(async () => undefined);
        const nodeSubscribes: string[] = [];
        let dropFirstNodeStream: (() => void) | undefined;
        let attempt = 0;
        const client = createMockObjectClient([objHeader("/debug/events", "stream", "stream")], {
            subscribe: vi.fn(async (path: string) => {
                if (path === "/debug/events") {
                    nodeSubscribes.push(path);
                    const current = ++attempt;
                    return {
                        close: closeMock,
                        readMessage: () =>
                            current === 1
                                ? new Promise<{ type: "close" }>((r) => {
                                      dropFirstNodeStream = () => r({ type: "close" });
                                  })
                                : new Promise(() => undefined),
                    } as never;
                }
                return {
                    close: closeMock,
                    readMessage: () => new Promise(() => undefined),
                } as never;
            }),
        });

        const vm = new ExplorerViewModel(client);
        await vm.syncRoute(undefined, "/debug/events");
        await waitFor(() => expect(vm.state.streamConnected).toBe(true));
        expect(nodeSubscribes).toHaveLength(1);

        dropFirstNodeStream?.();
        await waitFor(() => expect(vm.state.streamConnected).toBe(false));
        await vm.reconnect();
        await waitFor(() => expect(vm.state.streamConnected).toBe(true));
        expect(nodeSubscribes).toHaveLength(2);

        vm.closeNodeStream();
        expect(closeMock).toHaveBeenCalled();
        expect(vm.state.streamConnected).toBe(false);
        expect(vm.state.streamPath).toBeUndefined();
        vm.close();
    });

    it("ExplorerPage opens Create Instance modal with hyphen guidance, Escape close, Inspector toggle, SpaceCombobox keyboard nav, and Workspace Envs heading", async () => {
        const domains = new WebTestDomains();
        domains.setInstances([
            {
                mcpEnabled: true,
                name: "demo-box",
                snapshot: {
                    connectionState: "connected",
                    instance: "demo-box",
                    status: "ready",
                } as never,
            },
        ]);
        domains.domains.objects = createMockObjectClient(
            [
                objHeader("/instances", "control.instances", "collection"),
                objHeader("/instances/workspace-envs", "instances.workspaceEnvs", "collection"),
            ],
            {
                describePath: "/instances/workspace-envs",
                invoke: vi.fn(async () => ({ envs: [] })),
                revision: 7,
                subscribe: vi.fn(async () => ({
                    close: vi.fn(async () => undefined),
                    readMessage: () => new Promise(() => undefined),
                })) as never,
            },
        );
        const store = new WebStore(domains.domains);
        vi.spyOn(store, "getInstanceCreateSchema").mockResolvedValue({
            container: {
                defaultMode: "preset",
                modes: ["preset"],
                presets: [{ preset: "ubuntu" }],
            },
            defaultProvider: "local",
            providers: ["local"],
            sshHosts: [],
        } as never);
        const navigate = vi.fn();
        renderWithDomains(domains, <ExplorerPage navigate={navigate} store={store} />);

        expect(screen.queryByRole("button", { name: "Object space" })).not.toBeInTheDocument();
        expect(screen.queryByRole("button", { name: "Compare Spaces" })).not.toBeInTheDocument();
        expect(screen.queryByText("rev 7")).not.toBeInTheDocument();

        fireEvent.click(screen.getByRole("button", { name: "Inspector" }));
        const spaceTrigger = await screen.findByRole("button", { name: "Object space" });
        expect(screen.getByRole("button", { name: "Compare Spaces" })).toBeInTheDocument();
        expect(screen.getByText("rev 7")).toBeInTheDocument();

        fireEvent.keyDown(spaceTrigger, { key: "ArrowDown" });
        const listbox = screen.getByRole("listbox");
        fireEvent.keyDown(listbox, { key: "ArrowDown" });
        fireEvent.keyDown(listbox, { key: "Enter" });
        expect(navigate).toHaveBeenCalledWith(
            expect.objectContaining({ page: "explorer", space: "instance:demo-box" }),
        );

        fireEvent.click(screen.getByRole("button", { name: "New instance" }));
        expect(
            await screen.findByRole("dialog", { name: "Create an instance" }),
        ).toBeInTheDocument();
        fireEvent.change(await screen.findByPlaceholderText("e.g. my-server"), {
            target: { value: "nohyphen" },
        });
        expect(screen.getByText(/must contain at least one hyphen/i)).toBeInTheDocument();
        fireEvent.keyDown(document, { key: "Escape" });
        expect(
            screen.queryByRole("dialog", { name: "Create an instance" }),
        ).not.toBeInTheDocument();

        fireEvent.click(await screen.findByLabelText("/instances/workspace-envs"));
        expect(await screen.findByRole("heading", { name: "Workspace Envs" })).toBeInTheDocument();
    });

    it("does not duplicate streamError into detailError and reconnects root subscription with bounded backoff", async ({
        onTestFinished,
    }) => {
        vi.useFakeTimers();
        onTestFinished(() => {
            vi.useRealTimers();
        });
        let rootSubscribes = 0;
        const client = createMockObjectClient([objHeader("/debug/events", "stream", "stream")], {
            subscribe: vi.fn(async (path: string) => {
                if (path === "/") {
                    rootSubscribes += 1;
                    return {
                        close: vi.fn(async () => undefined),
                        readMessage: async () => ({ type: "close" as const }),
                    } as never;
                }
                throw new Error("stream permission denied");
            }),
        });

        const vm = new ExplorerViewModel(client);
        await vm.syncRoute(undefined, "/debug/events");
        await vi.advanceTimersByTimeAsync(0);
        expect(vm.state.streamError).toBe("stream permission denied");
        expect(vm.state.detailError).toBeUndefined();

        // Bounded backoff: initial + 5 retries = 6 total root subscribe calls max.
        await vi.advanceTimersByTimeAsync(60_000);
        expect(rootSubscribes).toBe(6);
        vm.close();
    });

    it("supports Enter to jump to first search match, live degraded Issues count, and Expand/Collapse all", async () => {
        const domains = new WebTestDomains();
        domains.setInstances([
            {
                mcpEnabled: true,
                name: "sick-box",
                snapshot: {
                    connectionState: "disconnected",
                    instance: "sick-box",
                    status: "degraded",
                } as never,
            },
        ]);
        domains.domains.objects = createMockObjectClient(
            [
                objHeader("/control/secret", "control.secret", "capability"),
                objHeader("/instances/sick-box", "instance-bundle", "state"),
                objHeader("/instances/sick-box/approvals", "instance.approvals", "capability"),
            ],
            {
                invoke: vi.fn(async () => ({})),
                subscribe: vi.fn(async () => ({
                    close: vi.fn(async () => undefined),
                    readMessage: () => new Promise(() => undefined),
                })) as never,
            },
        );
        const store = new WebStore(domains.domains);
        const navigate = vi.fn();
        renderWithDomains(domains, <ExplorerPage navigate={navigate} store={store} />);

        await screen.findByLabelText("/instances/sick-box");
        expect(screen.getByRole("button", { name: /Issues\s*1/i })).toBeInTheDocument();

        // Expand/Collapse all toggle
        fireEvent.click(screen.getByRole("button", { name: "Expand all" }));
        expect(await screen.findByLabelText("/instances/sick-box/approvals")).toBeInTheDocument();
        fireEvent.click(screen.getByRole("button", { name: "Collapse all" }));
        expect(screen.queryByLabelText("/instances/sick-box/approvals")).not.toBeInTheDocument();

        // Pressing Enter in search jumps to first matching node (matching partition metadata "vault")
        const search = screen.getByLabelText("Filter objects");
        fireEvent.change(search, { target: { value: "vault" } });
        fireEvent.keyDown(search, { key: "Enter" });
        expect(navigate).toHaveBeenCalledWith(
            expect.objectContaining({ page: "explorer", path: "/control/secret" }),
        );
    });

    it("InstanceLogsView offers Copy logs and Download actions", async () => {
        const writeText = vi.fn(async () => undefined);
        Object.defineProperty(navigator, "clipboard", {
            configurable: true,
            value: { writeText },
        });
        const createObjectURL = vi.fn(() => "blob:test-logs");
        const revokeObjectURL = vi.fn();
        Object.defineProperty(URL, "createObjectURL", {
            configurable: true,
            value: createObjectURL,
        });
        Object.defineProperty(URL, "revokeObjectURL", {
            configurable: true,
            value: revokeObjectURL,
        });
        const invoke = vi.fn(async () => [
            { at: "2026-12-25T10:00:00Z", message: "hello world", seq: 1, stream: "stdout" },
        ]);
        const domains = new WebTestDomains();
        const { ctx } = renderExplorerOverview(
            domains,
            [objHeader("/instances/demo/logs", "instance.logs", "capability")],
            "/instances/demo/logs",
            invoke,
        );
        renderWithDomains(domains, <InstanceLogsView ctx={ctx} />);

        const copyBtn = (await screen.findAllByRole("button", { name: "Copy logs" }))[0]!;
        await waitFor(() => expect(copyBtn).toBeEnabled());
        fireEvent.click(copyBtn);
        await waitFor(() =>
            expect(writeText).toHaveBeenCalledWith(expect.stringContaining("hello world")),
        );

        const dlBtn = screen.getAllByRole("button", { name: "Download" })[0]!;
        fireEvent.click(dlBtn);
        expect(createObjectURL).toHaveBeenCalled();
        expect(revokeObjectURL).not.toHaveBeenCalled();
        await waitFor(() => expect(revokeObjectURL).toHaveBeenCalledWith("blob:test-logs"), {
            timeout: 2_000,
        });
    });
});
