import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { JsonValue, ObjectClient } from "@portable-devshell/shared";

import { WebDomainProvider } from "../../../src/app/domain/Context.js";
import { WebStore } from "../../../src/state/Store.js";
import { overviewAlertRoute } from "../../../src/view/ReadModel.js";
import { ExplorerPage } from "../../../src/view/page/explorer/Page.js";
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
import { WebTestDomains } from "../../support/DomainHarness.js";

function makeCtx(
    domains: WebTestDomains,
    headers: Parameters<typeof buildExplorerTree>[0],
    targetPath: string,
    invoke: ExplorerNodeContext["invoke"],
    stateSnapshot?: JsonValue,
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
        stateSnapshot,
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

describe("Explorer renderer & stream fixes", () => {
    it("routes approval.oauthPending alert to /control/auth", () => {
        expect(overviewAlertRoute("approval.oauthPending")).toBe(
            "#/explorer?path=%2Fcontrol%2Fauth",
        );
    });

    it("NetworkReverseView parses inviteCode + OS commands, passes maxUses/ttlSeconds, and embeds ReverseMigrationPanel", async () => {
        const domains = new WebTestDomains();
        const invoke = vi.fn(async (_path: string, method: string) => {
            if (method === "listInvites") {
                return {
                    invites: [
                        {
                            expiresAt: "2027-01-01T00:00:00Z",
                            inviteId: "inv-1",
                            label: "laptop",
                            maxUses: 3,
                            usedCount: 1,
                        },
                    ],
                };
            }
            if (method === "createInvite") {
                return {
                    commands: {
                        linux: "devshell connect --invite CODE-99",
                        macos: "devshell connect --invite CODE-99",
                        windows: "devshell.exe connect --invite CODE-99",
                    },
                    invite: { expiresAt: "2027-01-02T00:00:00Z" },
                    inviteCode: "CODE-99",
                };
            }
            return {};
        });
        const ctx = makeCtx(
            domains,
            [
                {
                    definitionId: "control.network.reverse",
                    kind: "state",
                    path: "/network/reverse",
                    revision: 1,
                    status: "active",
                    uuid: "rev",
                },
            ],
            "/network/reverse",
            invoke,
        );

        render(
            <WebDomainProvider domains={domains.domains}>
                {resolveExplorerOverviewRenderer(ctx.node)(ctx)}
            </WebDomainProvider>,
        );

        expect(await screen.findByText("inv-1")).toBeInTheDocument();
        expect(screen.getByText("Control address migration")).toBeInTheDocument();

        fireEvent.change(screen.getByLabelText("Invite label"), { target: { value: "ci" } });
        fireEvent.change(screen.getByLabelText("Max uses"), { target: { value: "5" } });
        fireEvent.change(screen.getByLabelText("TTL seconds"), { target: { value: "3600" } });
        fireEvent.click(screen.getByRole("button", { name: "+ Create Invite" }));

        await waitFor(() => {
            expect(invoke).toHaveBeenCalledWith("/network/reverse", "createInvite", {
                label: "ci",
                maxUses: 5,
                ttlSeconds: 3600,
            });
        });
        expect(await screen.findByText("CODE-99")).toBeInTheDocument();
        expect(screen.getByText("devshell.exe connect --invite CODE-99")).toBeInTheDocument();
    });

    it("NetworkDirectView reads endpoints.candidates and invokes reprobe", async () => {
        const domains = new WebTestDomains();
        const invoke = vi.fn(async () => ({ delivered: 2 }));
        const ctx = makeCtx(
            domains,
            [
                {
                    definitionId: "control.network.direct",
                    kind: "state",
                    path: "/network/direct",
                    revision: 1,
                    status: "active",
                    uuid: "dir",
                },
            ],
            "/network/direct",
            invoke,
            {
                endpoints: {
                    candidates: [{ host: "192.168.1.50", port: 4433, source: "lan" }],
                },
                listeningPort: 4433,
                spkiSha256: "abc123",
            },
        );

        render(
            <WebDomainProvider domains={domains.domains}>
                {resolveExplorerOverviewRenderer(ctx.node)(ctx)}
            </WebDomainProvider>,
        );

        expect(screen.getByText("192.168.1.50:4433 (lan)")).toBeInTheDocument();
        fireEvent.click(screen.getByRole("button", { name: "Re-probe" }));
        await waitFor(() => {
            expect(invoke).toHaveBeenCalledWith("/network/direct", "reprobe", {});
        });
        expect(await screen.findByText(/broadcast to 2 connected workers/i)).toBeInTheDocument();
    });

    it("ControlServerView shows degraded status and instanceLoadFailures", async () => {
        const domains = new WebTestDomains();
        const invoke = vi.fn(async () => ({
            degraded: true,
            degradedServices: ["mcp"],
            instanceCount: 1,
            instanceLoadFailures: [{ instance: "broken-box", message: "invalid TOML" }],
            pid: 4242,
            ready: false,
        }));
        const ctx = makeCtx(
            domains,
            [
                {
                    definitionId: "control.server",
                    kind: "state",
                    path: "/control/server",
                    revision: 1,
                    status: "active",
                    uuid: "srv",
                },
            ],
            "/control/server",
            invoke,
        );

        render(
            <WebDomainProvider domains={domains.domains}>
                {resolveExplorerOverviewRenderer(ctx.node)(ctx)}
            </WebDomainProvider>,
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
        const ctx = makeCtx(
            domains,
            [
                {
                    definitionId: "extension.item",
                    kind: "state",
                    path: "/extensions/web",
                    revision: 1,
                    status: "active",
                    uuid: "ext-web",
                },
            ],
            "/extensions/web",
            invoke,
        );

        render(
            <WebDomainProvider domains={domains.domains}>
                {resolveExplorerOverviewRenderer(ctx.node)(ctx)}
            </WebDomainProvider>,
        );

        const editBtn = await screen.findByRole("button", { name: /Edit Config/i });
        fireEvent.click(editBtn);
        expect(ctx.navigate).toHaveBeenCalledWith("/config/extensions/web");
        expect(screen.getByRole("link", { name: /Web Companion/i })).toHaveAttribute(
            "href",
            "./extensions/web-app/",
        );
    });

    it("DebugLeasesView renders lease dependencies and MCP App leases with revoke", async () => {
        const domains = new WebTestDomains();
        const invoke = vi.fn(async (_path: string, method: string) => {
            if (method === "list") {
                return [
                    {
                        dependencies: { ctxId: "ctx-9", instanceIds: ["box-a"] },
                        expiresAtMs: Date.now() + 60_000,
                        id: "lease-1",
                        revocationReason: "policy changed",
                        state: "active",
                    },
                ];
            }
            if (method === "mcpAppLeases") {
                return [{ ctxId: "ctx-9", instance: "box-a", tokenCount: 2 }];
            }
            return { revoked: true };
        });
        const ctx = makeCtx(
            domains,
            [
                {
                    definitionId: "debug.leases",
                    kind: "collection",
                    path: "/debug/leases",
                    revision: 1,
                    status: "active",
                    uuid: "leases",
                },
            ],
            "/debug/leases",
            invoke,
        );

        render(
            <WebDomainProvider domains={domains.domains}>
                {resolveExplorerOverviewRenderer(ctx.node)(ctx)}
            </WebDomainProvider>,
        );

        expect(await screen.findByText(/ctx:ctx-9/)).toBeInTheDocument();
        expect(screen.getByText("policy changed")).toBeInTheDocument();
        expect(screen.getByText("box-a")).toBeInTheDocument();

        const revokeButtons = screen.getAllByRole("button", { name: "Revoke" });
        fireEvent.click(revokeButtons[1]!);
        fireEvent.click(screen.getByRole("button", { name: "Confirm Revoke" }));
        await waitFor(() => {
            expect(invoke).toHaveBeenCalledWith("/debug/leases", "revokeMcpAppLease", {
                ctxId: "ctx-9",
                instance: "box-a",
            });
        });
    });

    it("DebugPatchesView shows CLI-only info state and DebugRuntimeView shows runtimeStale + system metrics", async () => {
        const domains = new WebTestDomains();
        const patchInvoke = vi.fn(async () => {
            throw new Error("Debug patch operations are restricted to the local owner CLI.");
        });
        const patchCtx = makeCtx(
            domains,
            [
                {
                    definitionId: "debug.patches",
                    kind: "state",
                    path: "/debug/patches",
                    revision: 1,
                    status: "active",
                    uuid: "patches",
                },
            ],
            "/debug/patches",
            patchInvoke,
        );
        render(
            <WebDomainProvider domains={domains.domains}>
                {resolveExplorerOverviewRenderer(patchCtx.node)(patchCtx)}
            </WebDomainProvider>,
        );
        expect(await screen.findByText(/restricted to the local owner CLI/i)).toBeInTheDocument();
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();

        const runtimeCtx = makeCtx(
            domains,
            [
                {
                    definitionId: "debug.runtime",
                    kind: "state",
                    path: "/debug/runtime",
                    revision: 1,
                    status: "active",
                    uuid: "rt",
                },
            ],
            "/debug/runtime",
            vi.fn(async () => null),
            {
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
        );
        render(
            <WebDomainProvider domains={domains.domains}>
                {resolveExplorerOverviewRenderer(runtimeCtx.node)(runtimeCtx)}
            </WebDomainProvider>,
        );
        expect(screen.getByText(/changed on disk since startup/i)).toBeInTheDocument();
        expect(screen.getByText("8 cores")).toBeInTheDocument();
        expect(screen.getByText("linux/x64")).toBeInTheDocument();
    });

    it("AccessOverviewView renders OAuth approval details, sessions, pair codes, and OAuth clients/grants", async () => {
        const domains = new WebTestDomains();
        const invoke = vi.fn(async (_path: string, method: string) => {
            if (method === "status") return { running: true };
            if (method === "listApprovals") {
                return [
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
                ];
            }
            if (method === "listSessions")
                return [{ expiresAt: "2027-01-01T00:00:00Z", id: "sess-1" }];
            if (method === "listPairCodes")
                return [{ expiresAt: "2027-01-01T00:00:00Z", id: "pair-1" }];
            if (method === "listOAuthClients") {
                return [
                    {
                        clientId: "cli-1",
                        clientName: "CLI App",
                        redirectUris: ["http://localhost/cb"],
                    },
                ];
            }
            if (method === "listOAuthGrants") {
                return [{ clientId: "cli-1", grantId: "grant-1", scope: "openid mcp" }];
            }
            return { revoked: true };
        });
        const ctx = makeCtx(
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

        expect(await screen.findByText("https://mcp.local/demo")).toBeInTheDocument();
        expect(screen.getByText("http://127.0.0.1:9999/cb")).toBeInTheDocument();
        expect(screen.getByText("sess-1")).toBeInTheDocument();
        expect(screen.getByText("pair-1")).toBeInTheDocument();
        expect(screen.getByText("CLI App")).toBeInTheDocument();
        expect(screen.getByText("grant-1")).toBeInTheDocument();

        const revokeButtons = screen.getAllByRole("button", { name: "Revoke" });
        fireEvent.click(revokeButtons[0]!);
        fireEvent.click(screen.getByRole("button", { name: "Confirm Revoke" }));
        await waitFor(() => {
            expect(invoke).toHaveBeenCalledWith("/control/auth", "revokeSession", { id: "sess-1" });
        });

        // Deny on pending OAuth approval requires inline confirmation
        fireEvent.click(screen.getByRole("button", { name: "Deny" }));
        expect(invoke).not.toHaveBeenCalledWith("/control/auth", "decideApproval", {
            approvalId: "apr-9",
            decision: "deny",
        });
        fireEvent.click(screen.getByRole("button", { name: "Confirm Deny" }));
        await waitFor(() => {
            expect(invoke).toHaveBeenCalledWith("/control/auth", "decideApproval", {
                approvalId: "apr-9",
                decision: "deny",
            });
        });
    });

    it("ExplorerViewModel.closeNodeStream closes active node stream and reconnect re-opens a dropped node stream", async () => {
        const closeMock = vi.fn(async () => undefined);
        const nodeSubscribes: string[] = [];
        let dropFirstNodeStream: (() => void) | undefined;
        let nodeStreamAttempt = 0;
        const client: ObjectClient = {
            describe: vi.fn(async () => ({
                definition: { id: "stream", kind: "control", scope: "control" },
                handle: {
                    definitionId: "stream",
                    kind: "control",
                    objectId: "/debug/events",
                    path: "/debug/events",
                    uuid: "ev",
                },
                methods: [],
            })),
            invoke: vi.fn(async () => null),
            list: vi.fn(async () => ({
                objects: [
                    {
                        definitionId: "stream",
                        kind: "stream" as const,
                        path: "/debug/events",
                        revision: 1,
                        status: "active" as const,
                        uuid: "ev",
                    },
                ],
                revision: 1,
            })),
            subscribe: vi.fn(async (path: string) => {
                if (path === "/debug/events") {
                    nodeSubscribes.push(path);
                    nodeStreamAttempt++;
                    const attempt = nodeStreamAttempt;
                    return {
                        close: closeMock,
                        readMessage: () =>
                            attempt === 1
                                ? new Promise<{ type: "close" }>((resolve) => {
                                      dropFirstNodeStream = () => resolve({ type: "close" });
                                  })
                                : new Promise(() => undefined),
                    } as never;
                }
                return {
                    close: closeMock,
                    readMessage: () => new Promise(() => undefined),
                } as never;
            }),
        };

        const vm = new ExplorerViewModel(client);
        await vm.syncRoute(undefined, "/debug/events");
        await waitFor(() => {
            expect(vm.state.streamConnected).toBe(true);
        });
        expect(nodeSubscribes).toHaveLength(1);

        // Simulate dropped node stream -> streamConnected flips to false, reconnect re-subscribes it!
        dropFirstNodeStream?.();
        await waitFor(() => {
            expect(vm.state.streamConnected).toBe(false);
        });
        await vm.reconnect();
        await waitFor(() => {
            expect(vm.state.streamConnected).toBe(true);
        });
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
        const listObjects = vi.fn(async () => ({
            objects: [
                {
                    definitionId: "control.instances",
                    kind: "collection" as const,
                    path: "/instances",
                    revision: 1,
                    status: "active" as const,
                    uuid: "insts",
                },
                {
                    definitionId: "instances.workspaceEnvs",
                    kind: "collection" as const,
                    path: "/instances/workspace-envs",
                    revision: 1,
                    status: "active" as const,
                    uuid: "wenvs",
                },
            ],
            revision: 7,
        }));
        domains.domains.objects = {
            describe: vi.fn(async () => ({
                definition: { id: "instances.workspaceEnvs", kind: "control", scope: "control" },
                handle: {
                    definitionId: "instances.workspaceEnvs",
                    kind: "control",
                    objectId: "/instances/workspace-envs",
                    path: "/instances/workspace-envs",
                    uuid: "wenvs",
                },
                methods: [],
            })),
            invoke: vi.fn(async () => ({ envs: [] })),
            list: listObjects,
            subscribe: vi.fn(async () => ({
                close: vi.fn(async () => undefined),
                readMessage: () => new Promise(() => undefined),
            })) as never,
        };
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

        render(
            <WebDomainProvider domains={domains.domains}>
                <ExplorerPage navigate={navigate} store={store} />
            </WebDomainProvider>,
        );

        // Engineering diagnostics are tucked behind the Inspector toggle by default.
        expect(screen.queryByRole("button", { name: "Object space" })).not.toBeInTheDocument();
        expect(screen.queryByRole("button", { name: "Compare Spaces" })).not.toBeInTheDocument();
        expect(screen.queryByText("rev 7")).not.toBeInTheDocument();

        // Toggling Inspector reveals SpaceCombobox + Compare Spaces + rev pill.
        fireEvent.click(screen.getByRole("button", { name: "Inspector" }));
        const spaceTrigger = await screen.findByRole("button", { name: "Object space" });
        expect(screen.getByRole("button", { name: "Compare Spaces" })).toBeInTheDocument();
        expect(screen.getByText("rev 7")).toBeInTheDocument();

        // SpaceCombobox supports ArrowDown + Enter keyboard navigation.
        fireEvent.keyDown(spaceTrigger, { key: "ArrowDown" });
        const listbox = screen.getByRole("listbox");
        fireEvent.keyDown(listbox, { key: "ArrowDown" });
        fireEvent.keyDown(listbox, { key: "Enter" });
        expect(navigate).toHaveBeenCalledWith(
            expect.objectContaining({ page: "explorer", space: "instance:demo-box" }),
        );

        // New instance opens inside a dialog modal with hyphen-rule guidance and closes on Escape.
        fireEvent.click(screen.getByRole("button", { name: "New instance" }));
        const dialog = await screen.findByRole("dialog", { name: "Create an instance" });
        expect(dialog).toBeInTheDocument();
        const nameInput = await screen.findByPlaceholderText("e.g. my-server");
        fireEvent.change(nameInput, { target: { value: "nohyphen" } });
        expect(screen.getByText(/must contain at least one hyphen/i)).toBeInTheDocument();
        fireEvent.keyDown(document, { key: "Escape" });
        expect(
            screen.queryByRole("dialog", { name: "Create an instance" }),
        ).not.toBeInTheDocument();

        // Selecting /instances/workspace-envs shows human title "Workspace Envs" (not instance-name).
        fireEvent.click(await screen.findByLabelText("/instances/workspace-envs"));
        expect(await screen.findByRole("heading", { name: "Workspace Envs" })).toBeInTheDocument();
    });
});
