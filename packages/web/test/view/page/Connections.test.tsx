import {
    act,
    fireEvent,
    render,
    screen,
    waitFor,
    within,
} from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import {
    asInstanceName,
    parseConfigMcpPatch,
    type ConfigView,
} from "@portable-devshell/shared";

import { deferred } from "../../support/BetaMatrixHarness.js";
import { Connections } from "../../../src/view/page/Connections.js";
import { WebStore } from "../../../src/state/Store.js";
import { WebTestDomains, withWebDomains } from "../../support/DomainHarness.js";

function setup({
    config = connectionView(),
    instances = [reverseInstance()],
}: {
    config?: unknown;
    instances?: readonly unknown[];
} = {}) {
    const domains = new WebTestDomains();
    domains.setConfig(config);
    domains.setInstances(instances);
    domains.setMcp({
        approvals: [
            {
                approvalId: "oauth-1",
                clientId: "client-1",
                clientName: "Example Client",
                createdAt: "2026-09-16T00:00:00.000Z",
                expiresAt: "2026-09-16T01:00:00.000Z",
                kind: "authorization",
                redirectUris: ["https://client.example.test/callback"],
                requestedResources: ["mcp"],
                requestedScopes: ["mcp"],
                status: "pending",
            },
        ],
        status: {
            authMode: "oauth2",
            oauthReady: true,
            running: true,
        },
    });
    const store = new WebStore(domains.domains);
    return { domains, store };
}

function renderConnections(
    store: WebStore,
    domains: WebTestDomains,
    instance?: string,
) {
    return render(
        withWebDomains(
            domains,
            <Connections disabled={false} instance={instance} store={store} />,
        ),
    );
}

describe("Web Connections", () => {
    it("starts a Control address migration only after confirmation and lists unfinished registered devices", async () => {
        const { domains, store } = setup();
        const directive = {
            migrationId: "address-change",
            controllerUrl: "https://new.example.test",
            createdAt: new Date(0).toISOString(),
            targetInstances: ["online-worker", "offline-worker", "failed-worker"],
            completedInstances: ["online-worker"],
            failedInstances: { "failed-worker": "TLS timeout" },
        };
        const start = vi.spyOn(domains.reverse, "startMigration").mockResolvedValue(directive);
        const cancel = vi.spyOn(domains.reverse, "cancelMigration");
        renderConnections(store, domains);
        fireEvent.click(screen.getByRole("button", { name: "Manage migration" }));
        await screen.findByText("No active migration.");
        fireEvent.change(screen.getByLabelText("New Control URL"), { target: { value: directive.controllerUrl } });
        fireEvent.click(screen.getByRole("button", { name: "Start migration" }));
        expect(start).not.toHaveBeenCalled();
        fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Start migration" }));
        await screen.findByText("Awaiting confirmation: offline-worker");
        expect(start).toHaveBeenCalledWith({ controllerUrl: directive.controllerUrl });
        expect(screen.getByText("Confirmed: online-worker")).toBeInTheDocument();
        expect(screen.getByText("failed-worker: TLS timeout")).toBeInTheDocument();
        fireEvent.click(screen.getByRole("button", { name: "Cancel migration" }));
        expect(cancel).not.toHaveBeenCalled();
        fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Cancel migration" }));
        await screen.findByText("No active migration.");
        expect(cancel).toHaveBeenCalledOnce();
        expect(cancel).toHaveBeenCalledWith(directive.migrationId);
    });

    it("invalidates a stale migration confirmation without retargeting the next migration", async () => {
        const { domains, store } = setup();
        const directive = {
            migrationId: "migration-A",
            controllerUrl: "https://first.example.test",
            createdAt: new Date(0).toISOString(),
            completedInstances: [],
            failedInstances: {},
        };
        const status = vi.spyOn(domains.reverse, "getMigrationStatus")
            .mockResolvedValue({ migration: directive });
        const cancel = vi.spyOn(domains.reverse, "cancelMigration");
        renderConnections(store, domains);
        fireEvent.click(screen.getByRole("button", { name: "Manage migration" }));
        fireEvent.click(await screen.findByRole("button", { name: "Cancel migration" }));
        const dialog = within(screen.getByRole("dialog"));
        expect(dialog.getByText(/migration-A/u)).toBeInTheDocument();
        status.mockResolvedValue({ migration: { ...directive, migrationId: "migration-B" } });
        fireEvent.click(screen.getByRole("button", { name: "Refresh migration status" }));
        await dialog.findByText(/Migration status changed/u);
        fireEvent.click(dialog.getByRole("button", { name: "Cancel migration" }));
        expect(cancel).not.toHaveBeenCalled();
        fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));
        fireEvent.click(screen.getByRole("button", { name: "Cancel migration" }));
        expect(within(screen.getByRole("dialog")).getByText(/migration-B/u)).toBeInTheDocument();
    });

    it("does not erase a migration action failure on a successful status refresh", async () => {
        const { domains, store } = setup();
        vi.spyOn(domains.reverse, "startMigration").mockRejectedValue(new Error("Invalid target URL"));
        const status = vi.spyOn(domains.reverse, "getMigrationStatus");
        renderConnections(store, domains);
        fireEvent.click(screen.getByRole("button", { name: "Manage migration" }));
        await screen.findByText("No active migration.");
        fireEvent.change(screen.getByLabelText("New Control URL"), { target: { value: "bad" } });
        fireEvent.click(screen.getByRole("button", { name: "Start migration" }));
        const dialog = within(screen.getByRole("dialog"));
        fireEvent.click(dialog.getByRole("button", { name: "Start migration" }));
        await dialog.findByText("Invalid target URL");
        await act(async () => {
            fireEvent.click(screen.getByRole("button", { name: "Refresh migration status" }));
        });
        expect(status).toHaveBeenCalledTimes(2);
        expect(dialog.getByText("Invalid target URL")).toBeInTheDocument();
    });

    it("validates and saves endpoint changes, then exposes Control restart", async () => {
        const { domains, store } = setup();
        const validateConfig = vi.spyOn(store, "validateConfig");
        const updateConfig = vi.spyOn(store, "updateConfig");
        renderConnections(store, domains, "reverse-one");

        const mcpCard = screen.getByRole("heading", {
            name: "[Global] MCP listener",
        }).parentElement!;
        fireEvent.change(within(mcpCard).getByLabelText("Listen port"), {
            target: { value: "3200" },
        });
        fireEvent.click(screen.getByRole("button", { name: "Save" }));

        await waitFor(() => expect(validateConfig).toHaveBeenCalledTimes(1));
        await waitFor(() =>
            expect(updateConfig).toHaveBeenCalledWith(
                expect.objectContaining({
                    mcp: expect.objectContaining({ listenPort: 3200 }),
                }),
            ),
        );
        expect(
            screen.getByRole("button", { name: "Restart Control" }),
        ).toBeEnabled();
    });

    it("locks all connection fields throughout Save validation and persists exactly the validated draft", async () => {
        const { domains, store } = setup();
        const validation = deferred<boolean>();
        const validate = vi.spyOn(store, "validateConfig").mockReturnValue(validation.promise);
        const persistence = deferred<boolean>();
        const update = vi.spyOn(store, "updateConfig").mockReturnValue(persistence.promise);
        renderConnections(store, domains, "reverse-one");
        const card = screen.getByRole("heading", { name: "[Global] MCP listener" }).parentElement!;
        const port = within(card).getByLabelText("Listen port");
        fireEvent.change(port, { target: { value: "3200" } });
        fireEvent.click(screen.getByRole("button", { name: "Save" }));
        expect(port).toBeDisabled();
        expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();
        expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
        expect(update).not.toHaveBeenCalled();
        await act(async () => validation.resolve(true));
        await waitFor(() => expect(update).toHaveBeenCalledOnce());
        expect(validate.mock.calls[0]![0].mcp).toEqual(expect.objectContaining({ listenPort: 3200 }));
        expect(update.mock.calls[0]![0].mcp).toEqual(expect.objectContaining({ listenPort: 3200 }));
        expect(port).toBeDisabled();
        expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
        await act(async () => persistence.resolve(true));
        await waitFor(() => expect(port).toBeEnabled());
    });

    it("preserves the draft and blocks a stale Save when server connection settings change during validation", async () => {
        const { domains, store } = setup();
        const validation = deferred<boolean>();
        vi.spyOn(store, "validateConfig").mockReturnValue(validation.promise);
        const update = vi.spyOn(store, "updateConfig");
        renderConnections(store, domains, "reverse-one");
        const card = screen.getByRole("heading", { name: "[Global] MCP listener" }).parentElement!;
        const port = within(card).getByLabelText("Listen port");
        fireEvent.change(port, { target: { value: "3200" } });
        fireEvent.click(screen.getByRole("button", { name: "Save" }));
        const server = connectionView();
        server.mcp.listenPort = 3300;
        act(() => domains.setConfig(server));
        await act(async () => validation.resolve(true));
        expect(update).not.toHaveBeenCalled();
        expect(port).toHaveValue("3200");
        expect(screen.getByText(/changed during validation/u)).toBeInTheDocument();
        fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
        expect(port).toHaveValue("3300");
    });

    it("preserves drafts through unrelated revisions and exposes relevant conflicts with a Cancel recovery", () => {
        const { domains, store } = setup();
        renderConnections(store, domains, "reverse-one");
        const card = screen.getByRole("heading", { name: "[Global] MCP listener" }).parentElement!;
        const port = within(card).getByLabelText("Listen port");
        fireEvent.change(port, { target: { value: "3200" } });
        const unrelated = connectionView();
        unrelated.control.logLevel = "debug";
        act(() => domains.setConfig(unrelated));
        expect(port).toHaveValue("3200");
        expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
        expect(screen.queryByText(/settings changed on the server/u)).not.toBeInTheDocument();
        const changed = connectionView();
        changed.mcp.listenPort = 3300;
        act(() => domains.setConfig(changed));
        expect(port).toHaveValue("3200");
        expect(screen.getByRole("alert")).toHaveTextContent("Your unsaved draft is preserved");
        expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
        fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
        expect(port).toHaveValue("3300");
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
        changed.mcp.listenPort = 3400;
        act(() => domains.setConfig(structuredClone(changed)));
        expect(port).toHaveValue("3400");
    });

    it("allows typing OAuth scopes a separator at a time and saves the parsed list", async () => {
        const { domains, store } = setup();
        const update = vi.spyOn(store, "updateConfig");
        renderConnections(store, domains);
        const card = screen.getByRole("heading", { name: "[Global] Web UI" }).parentElement!;
        fireEvent.change(within(card).getByLabelText("Auth"), { target: { value: "oauth2" } });
        fireEvent.change(within(card).getByLabelText("OAuth resource"), { target: { value: "web" } });
        const scopes = within(card).getByLabelText("OAuth scopes");
        fireEvent.change(scopes, { target: { value: "read" } });
        fireEvent.change(scopes, { target: { value: "read," } });
        expect(scopes).toHaveValue("read,");
        fireEvent.change(scopes, { target: { value: "read,write" } });
        fireEvent.blur(scopes);
        expect(scopes).toHaveValue("read, write");
        fireEvent.click(screen.getByRole("button", { name: "Save" }));
        await waitFor(() => expect(update).toHaveBeenCalledWith(expect.objectContaining({
            web: expect.objectContaining({ oauth2: expect.objectContaining({ requiredScopes: ["read", "write"] }) }),
        })));
    });

    it("keeps OAuth approval controls out of Connections and exposes reverse enrollment and token actions", async () => {
        const { domains, store } = setup();
        const createReverseCode = vi
            .spyOn(store, "createReverseCode")
            .mockResolvedValue("devshell-worker enroll --device-code code");
        renderConnections(store, domains, "reverse-one");

        expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
        expect(screen.queryByRole("button", { name: "Deny" })).toBeNull();
        expect(
            screen.queryByRole("link", { name: /approval/iu }),
        ).not.toBeInTheDocument();

        fireEvent.click(
            screen.getByRole("button", { name: "Generate enrollment code" }),
        );
        await waitFor(() =>
            expect(
                screen.getByText(/devshell-worker enroll/u),
            ).toBeInTheDocument(),
        );
        expect(createReverseCode).toHaveBeenCalledWith("reverse-one");

        expect(
            screen.queryByRole("button", { name: "Rotate device token" }),
        ).toBeNull();
        expect(
            screen.getByText(/instance does not need to be recreated/iu),
        ).toBeInTheDocument();
    });

    it("copies only the enrollment command and shows code expiry", async () => {
        const { domains, store } = setup();
        const command = "devshell-worker enroll --controller https://controller.test --device-code issued";
        vi.spyOn(store, "createReverseCode").mockResolvedValue(
            `${command}\nCode expires: 2099-01-01T00:00:00.000Z`,
        );
        const writeText = vi.fn(async () => undefined);
        const original = Object.getOwnPropertyDescriptor(navigator, "clipboard");
        Object.defineProperty(navigator, "clipboard", {
            configurable: true, value: { writeText },
        });
        try {
            renderConnections(store, domains, "reverse-one");
            fireEvent.click(screen.getByRole("button", { name: "Generate enrollment code" }));
            expect(await screen.findByText(/Expires in/u)).toBeInTheDocument();
            fireEvent.click(screen.getByRole("button", { name: "Copy enrollment command" }));
            await waitFor(() => expect(writeText).toHaveBeenCalledWith(command));
            expect(screen.getByText("Enrollment command copied.")).toBeInTheDocument();
        } finally {
            if (original === undefined) Reflect.deleteProperty(navigator, "clipboard");
            else Object.defineProperty(navigator, "clipboard", original);
        }
    });

    it("manages OAuth approval mode and rotates a masked token", async () => {
        const config = connectionView();
        config.mcp.oauth2 = { approval: "token", token: "********" };
        const { domains, store } = setup({ config });
        const updateConfig = vi.spyOn(store, "updateConfig");
        renderConnections(store, domains);

        const oauth = screen.getByRole("heading", {
            name: "OAuth runtime",
        }).parentElement!;
        expect(within(oauth).getByText("token")).toBeInTheDocument();
        expect(within(oauth).getByText("configured")).toBeInTheDocument();

        fireEvent.click(
            within(oauth).getByRole("button", {
                name: "Rotate approval token",
            }),
        );
        await waitFor(() => expect(updateConfig).toHaveBeenCalledOnce());
        const patch = updateConfig.mock.calls[0]?.[0]?.mcp;
        expect(patch?.oauth2?.approval).toBe("token");
        expect(patch?.oauth2?.token).toMatch(/^ds_[0-9a-f]{64}$/u);
        await waitFor(() =>
            expect(
                within(oauth).getByText(/^ds_[0-9a-f]{64}$/u),
            ).toBeInTheDocument(),
        );
    });

    it("keeps global connection controls available without any instances", async () => {
        const { domains, store } = setup({ instances: [] });
        const validateConfig = vi.spyOn(store, "validateConfig");
        const updateConfig = vi.spyOn(store, "updateConfig");
        renderConnections(store, domains);

        expect(
            screen.getByRole("heading", { name: "[Global] MCP listener" }),
        ).toBeInTheDocument();
        expect(
            screen.getByRole("heading", { name: "[Global] Web UI" }),
        ).toBeInTheDocument();
        expect(
            screen.getByRole("heading", { name: "OAuth runtime" }),
        ).toBeInTheDocument();
        expect(
            screen.queryByRole("heading", { name: "[Instance] MCP" }),
        ).toBeNull();

        const mcpCard = screen.getByRole("heading", {
            name: "[Global] MCP listener",
        }).parentElement!;
        fireEvent.change(within(mcpCard).getByLabelText("Listen port"), {
            target: { value: "3200" },
        });
        fireEvent.click(screen.getByRole("button", { name: "Save" }));

        await waitFor(() => expect(validateConfig).toHaveBeenCalledOnce());
        await waitFor(() =>
            expect(updateConfig).toHaveBeenCalledWith(
                expect.objectContaining({
                    mcp: expect.objectContaining({ listenPort: 3200 }),
                }),
            ),
        );
        expect(updateConfig.mock.calls[0]?.[0]).toEqual({ mcp: { listenPort: 3200 } });
    });

    it("edits and clears mcp.modelOutput defaultTokens/maxTokens while preserving byTool", async () => {
        const config = connectionView();
        config.mcp.modelOutput = {
            byTool: { bash_run: 3000 },
            defaultTokens: 2000,
            maxTokens: 8000,
        };
        const { domains, store } = setup({ config });
        const validateConfig = vi.spyOn(store, "validateConfig");
        const updateConfig = vi.spyOn(store, "updateConfig");
        renderConnections(store, domains, "reverse-one");

        const mcpCard = screen.getByRole("heading", {
            name: "[Global] MCP listener",
        }).parentElement!;
        const defaultInput = within(mcpCard).getByLabelText(
            "Model output default tokens",
        );
        const maxInput = within(mcpCard).getByLabelText(
            "Model output max tokens",
        );
        expect(defaultInput).toHaveValue(2000);
        expect(maxInput).toHaveValue(8000);

        fireEvent.change(defaultInput, { target: { value: "4096" } });
        fireEvent.change(maxInput, { target: { value: "16384" } });
        fireEvent.click(screen.getByRole("button", { name: "Save" }));

        await waitFor(() => expect(updateConfig).toHaveBeenCalledOnce());
        expect(validateConfig).toHaveBeenCalledOnce();
        const mcpPatch = updateConfig.mock.calls[0]?.[0]?.mcp;
        expect(mcpPatch).toEqual({
            modelOutput: {
                byTool: { bash_run: 3000 },
                defaultTokens: 4096,
                maxTokens: 16384,
            },
        });
        expect(parseConfigMcpPatch(mcpPatch).modelOutput).toEqual({
            byTool: { bash_run: 3000 },
            defaultTokens: 4096,
            maxTokens: 16384,
        });
    });

    it("emits modelOutput: null when clearing all mcp.modelOutput fields", async () => {
        const config = connectionView();
        config.mcp.modelOutput = { defaultTokens: 2000, maxTokens: 8000 };
        const { domains, store } = setup({ config });
        const validateConfig = vi.spyOn(store, "validateConfig");
        const updateConfig = vi.spyOn(store, "updateConfig");
        renderConnections(store, domains, "reverse-one");

        const mcpCard = screen.getByRole("heading", {
            name: "[Global] MCP listener",
        }).parentElement!;
        fireEvent.change(
            within(mcpCard).getByLabelText("Model output default tokens"),
            { target: { value: "" } },
        );
        fireEvent.change(
            within(mcpCard).getByLabelText("Model output max tokens"),
            { target: { value: "" } },
        );
        fireEvent.click(screen.getByRole("button", { name: "Save" }));

        await waitFor(() => expect(updateConfig).toHaveBeenCalledOnce());
        expect(validateConfig.mock.calls[0]?.[0].mcp?.modelOutput).toBeUndefined();
        const mcpPatch = updateConfig.mock.calls[0]?.[0]?.mcp;
        expect(mcpPatch).toEqual({ modelOutput: null });
        expect(parseConfigMcpPatch(mcpPatch).modelOutput).toBeNull();
    });
});

function reverseInstance() {
    return {
        mcpEnabled: true,
        name: "reverse-one",
        snapshot: {
            connectionState: "connected",
            daemonState: "running",
            lastSeq: 1,
            name: asInstanceName("reverse-one"),
            ready: true,
            status: "ready",
        },
    };
}

function connectionView(): ConfigView {
    return {
        control: {
            artifactDirectTransfer: true,
            logLevel: "info",
        },
        instances: [
            {
                enabled: true,
                extensions: { model: ["instance"] },
                mcp: {
                    auth: { mode: "none" },
                    enabled: true,
                    path: "/reverse-one/mcp",
                },
                name: "reverse-one",
                provider: "reverse",
                security: {
                    effectiveMode: "disabled",
                    mode: "disabled",
                },
                workspace: { enabled: true },
            },
        ],
        mcp: {
            enabled: true,
            listenHost: "127.0.0.1",
            listenPort: 3100,
            oauth2: { approval: "tui" },
            publicBaseUrl: "https://mcp.example.test",
        },
        restartControlRequired: true,
        web: {
            auth: "none",
            enabled: true,
            listenHost: "127.0.0.1",
            listenPort: 3101,
            publicBaseUrl: "https://web.example.test",
        },
    };
}


it("separates saved addresses, unsaved preview and restart-pending configuration", () => {
    const { domains, store } = setup();
    renderConnections(store, domains, "reverse-one");
    const saved = screen.getByRole("heading", { name: "Saved connection configuration" }).closest("article")!;
    const listener = screen.getByRole("heading", { name: "[Global] MCP listener" }).closest("article")!;
    expect(saved).toHaveTextContent(":3100");
    for (const suffix of ["/explicit", "/agy-session", "/stateless"]) {
        expect(saved).toHaveTextContent("http://127.0.0.1:3100/reverse-one/mcp" + suffix);
        expect(saved).toHaveTextContent("https://mcp.example.test/reverse-one/mcp" + suffix);
    }
    fireEvent.change(within(listener).getByLabelText("Listen port"), { target: { value: "3200" } });
    expect(saved).toHaveTextContent(":3100");
    expect(saved).not.toHaveTextContent(":3200");
    expect(screen.getByRole("heading", { name: "Unsaved endpoint preview" }).closest("article")).toHaveTextContent(":3200");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("heading", { name: "Unsaved endpoint preview" })).not.toBeInTheDocument();
    const pending = connectionView(); pending.mcp.listenPort = 3300; pending.restartControlRequired = true;
    act(() => domains.setConfig(pending));
    expect(saved).toHaveTextContent(":3300");
    expect(saved).toHaveTextContent("pending a Control restart");
    expect(saved).toHaveTextContent("runtime reachability is not verified");
});

it("uses unknown runtime and OAuth state until status is available", () => {
    const { domains, store } = setup();
    domains.mcp.patch({ status: undefined });
    renderConnections(store, domains, "reverse-one");
    const saved = screen.getByRole("heading", { name: "Saved connection configuration" }).closest("article")!;
    expect(saved).toHaveTextContent("MCP runtimeunknown");
    const oauth = screen.getByRole("heading", { name: "OAuth runtime" }).closest("article")!;
    expect(oauth).toHaveTextContent("provider=unknown · runtime=unknown · pending=unknown");
    expect(oauth).not.toHaveTextContent("runtime=stopped");
    act(() => domains.setMcp({ approvals: [], status: { running: false, authMode: "none" } }));
    expect(oauth).toHaveTextContent("provider=none · runtime=stopped · pending=0");
});

it("edits and clears global mcp.additionalBaseUrls", async () => {
    const { domains, store } = setup();
    const updates: unknown[] = [];
    const originalUpdate = store.updateConfig.bind(store);
    store.updateConfig = async (payload) => {
        updates.push(payload);
        return await originalUpdate(payload);
    };
    renderConnections(store, domains, "reverse-one");
    const listener = screen.getByRole("heading", { name: "[Global] MCP listener" }).closest("article")!;
    const input = within(listener).getByLabelText("Additional base URLs (comma-separated)");
    fireEvent.change(input, {
        target: { value: "https://devshell.tailnet.ts.net, http://10.0.0.5:17890" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(updates.length).toBe(1));
    expect(updates[0]).toMatchObject({
        mcp: {
            additionalBaseUrls: [
                "https://devshell.tailnet.ts.net",
                "http://10.0.0.5:17890",
            ],
        },
    });
});

it("only offers copying for available MCP addresses", () => {
    const config = connectionView();
    delete config.mcp.publicBaseUrl;
    const { domains, store } = setup({ config });
    renderConnections(store, domains, "reverse-one");
    const address = (label: string) => within(screen.getByText(label).nextElementSibling as HTMLElement);
    expect(address("Local MCP").getByRole("button", { name: "Copy" })).toBeEnabled();
    expect(address("Public MCP").queryByRole("button")).toBeNull();
    act(() => domains.setConfig({ ...config, mcp: { ...config.mcp, enabled: false } }));
    expect(address("Local MCP").queryByRole("button")).toBeNull();
    expect(address("Public MCP").queryByRole("button")).toBeNull();
});
