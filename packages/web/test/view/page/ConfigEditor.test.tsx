import { fireEvent, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { JsonValue } from "@portable-devshell/shared";

import { ConfigEditorView } from "../../../src/view/page/explorer/renderer/ConfigEditor.js";
import { WebTestDomains } from "../../support/DomainHarness.js";
import {
    clickConfirmed,
    createInvokeMock,
    makeExplorerContext,
    objHeader,
    renderExplorerOverview,
    renderWithDomains,
} from "./ExplorerTestSupport.js";

describe("ConfigEditorView & ConfigRootView", () => {
    it("discovers registered extension config domains on /config/extensions via list", async () => {
        const domains = new WebTestDomains();
        const invoke = createInvokeMock(
            {
                "/config/extensions#list": [
                    { id: "access", owner: { extensionId: "access", kind: "extension" } },
                    { id: "web", owner: { extensionId: "web", kind: "extension" } },
                ] as unknown as JsonValue,
            },
            null,
        );
        const ctx = makeExplorerContext(
            domains,
            [objHeader("/config/extensions", "control.config.extensions", "collection")],
            "/config/extensions",
            invoke,
            { methods: ["list"] },
        );
        renderWithDomains(domains, <ConfigEditorView ctx={ctx} />);

        const accessBtn = await screen.findByRole("button", { name: /access/i });
        expect(screen.getByRole("button", { name: /web/i })).toBeInTheDocument();
        fireEvent.click(accessBtn);
        expect(ctx.navigate).toHaveBeenCalledWith("/config/extensions/access");
    });

    it("sends full draft document on /config/extensions/* validate and update, and uses JSON fallback for object arrays", async () => {
        const domains = new WebTestDomains();
        const invoke = createInvokeMock({
            schema: {
                domain: "access",
                schema: {
                    properties: {
                        endpoints: {
                            items: {
                                properties: {
                                    id: { type: "string" },
                                    provider: { type: "string" },
                                },
                                type: "object",
                            },
                            type: "array",
                        },
                        timeoutMs: { type: "integer" },
                    },
                    type: "object",
                },
            } as unknown as JsonValue,
        });
        const ctx = makeExplorerContext(
            domains,
            [objHeader("/config/extensions/access", "config.extension")],
            "/config/extensions/access",
            invoke,
            {
                methods: ["get", "schema", "validate", "update"],
                stateSnapshot: {
                    endpoints: [{ id: "ep-1", provider: "cloudflared" }],
                    timeoutMs: 5000,
                },
            },
        );
        renderWithDomains(domains, <ConfigEditorView ctx={ctx} />);

        const endpointsTextarea = (await screen.findByLabelText(
            "Endpoints JSON",
        )) as HTMLTextAreaElement;
        expect(endpointsTextarea.value).toContain("cloudflared");
        expect(screen.queryByText("[object Object]")).not.toBeInTheDocument();

        fireEvent.change(screen.getByDisplayValue("5000"), { target: { value: "8000" } });
        const expected = { endpoints: [{ id: "ep-1", provider: "cloudflared" }], timeoutMs: 8000 };
        for (const [btn, method] of [
            ["Validate", "validate"],
            ["Save Changes", "update"],
        ] as const) {
            fireEvent.click(screen.getByRole("button", { name: btn }));
            await waitFor(() =>
                expect(invoke).toHaveBeenCalledWith("/config/extensions/access", method, expected),
            );
        }
    });

    it("preserves env key deletion and shows container field for podman instances", async () => {
        const domains = new WebTestDomains();
        const invoke = createInvokeMock(
            {
                schema: {
                    domain: "instance",
                    schema: {
                        properties: {
                            container: {
                                oneOf: [
                                    {
                                        properties: { mode: { const: "preset", type: "string" } },
                                        type: "object",
                                    },
                                    {
                                        properties: {
                                            mode: { const: "existingImage", type: "string" },
                                        },
                                        type: "object",
                                    },
                                ],
                            },
                            dockerBinary: { type: "string" },
                            env: { additionalProperties: { type: "string" }, type: "object" },
                            podmanBinary: { type: "string" },
                            ssh: { properties: { command: { type: "string" } }, type: "object" },
                        },
                        type: "object",
                    },
                } as unknown as JsonValue,
            },
            { reloadRequired: true },
        );
        const ctx = makeExplorerContext(
            domains,
            [objHeader("/config/instances/pod-dev", "config.instance")],
            "/config/instances/pod-dev",
            invoke,
            {
                methods: ["get", "schema", "update"],
                stateSnapshot: {
                    container: { mode: "preset", preset: "node" },
                    env: { FOO: "1", REMOVE_ME: "2" },
                    name: "pod-dev",
                    podmanBinary: "podman",
                    provider: "podman",
                },
            },
        );
        renderWithDomains(domains, <ConfigEditorView ctx={ctx} />);

        expect(await screen.findByLabelText("Container JSON")).toBeInTheDocument();
        expect(screen.getByDisplayValue("podman")).toBeInTheDocument();
        expect(screen.queryByText("Docker Binary")).not.toBeInTheDocument();
        expect(screen.queryByText("SSH Connection")).not.toBeInTheDocument();

        fireEvent.click(screen.getByRole("button", { name: "Remove REMOVE_ME" }));
        fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));
        await waitFor(() =>
            expect(invoke).toHaveBeenCalledWith("/config/instances/pod-dev", "update", {
                env: { FOO: "1" },
            }),
        );
    });

    it("prevents lost updates on concurrent background refresh and surfaces restartControlRequired", async () => {
        const domains = new WebTestDomains();
        const invoke = createInvokeMock({
            schema: {
                properties: { defaultInstance: { type: "string" }, logLevel: { type: "string" } },
                type: "object",
            },
            update: { restartControlRequired: true },
        });
        const headers = [objHeader("/config/control", "control.config.control")];
        const mk = (stateSnapshot: JsonValue) =>
            makeExplorerContext(domains, headers, "/config/control", invoke, {
                methods: ["get", "schema", "update"],
                stateSnapshot,
            });
        const { rerenderWithDomains } = renderWithDomains(
            domains,
            <ConfigEditorView ctx={mk({ defaultInstance: "alpha", logLevel: "info" })} />,
        );
        fireEvent.change(await screen.findByDisplayValue("info"), { target: { value: "debug" } });
        rerenderWithDomains(
            <ConfigEditorView ctx={mk({ defaultInstance: "beta", logLevel: "info" })} />,
        );

        expect(screen.getByDisplayValue("beta")).toBeInTheDocument();
        expect(screen.getByDisplayValue("debug")).toBeInTheDocument();

        fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));
        await waitFor(() =>
            expect(invoke).toHaveBeenCalledWith("/config/control", "update", { logLevel: "debug" }),
        );

        fireEvent.click(await screen.findByRole("button", { name: "Restart Control" }));
        fireEvent.click(screen.getByRole("button", { name: "Confirm Restart" }));
        await waitFor(() => expect(invoke).toHaveBeenCalledWith("/control/server", "restart", {}));
    });

    it("renders ConfigRootView on /config with Reload from disk and section shortcuts", async () => {
        const invoke = vi.fn(async () => ({ reloaded: true }));
        const { ctx } = renderExplorerOverview(
            new WebTestDomains(),
            [objHeader("/config", "control.config")],
            "/config",
            invoke,
            { methods: ["get", "reload"] },
        );
        fireEvent.click(screen.getByRole("button", { name: "Reload from disk" }));
        await waitFor(() => expect(invoke).toHaveBeenCalledWith("/config", "reload", {}));
        fireEvent.click(screen.getByRole("button", { name: /Extensions/i }));
        expect(ctx.navigate).toHaveBeenCalledWith("/config/extensions");
    });

    it("omits token when switching /config/mcp oauth2.approval from token to tui and keeps JsonFieldInput edits intact on sibling updates", async () => {
        const domains = new WebTestDomains();
        const invoke = createInvokeMock({
            schema: {
                domain: "mcp",
                schema: {
                    properties: {
                        listenPort: { type: "integer" },
                        modelOutput: {
                            properties: {
                                byTool: {
                                    additionalProperties: { type: "integer" },
                                    type: "object",
                                },
                            },
                            type: "object",
                        },
                        oauth2: {
                            properties: {
                                approval: { enum: ["token", "tui"], type: "string" },
                                token: { type: "string" },
                            },
                            type: "object",
                        },
                    },
                    type: "object",
                },
            } as unknown as JsonValue,
        });
        const ctx = makeExplorerContext(
            domains,
            [objHeader("/config/mcp", "control.config.mcp")],
            "/config/mcp",
            invoke,
            {
                methods: ["get", "schema", "update"],
                stateSnapshot: {
                    listenPort: 17890,
                    modelOutput: { byTool: { bash_run: 2048 } },
                    oauth2: { approval: "token", token: "********" },
                },
            },
        );
        renderWithDomains(domains, <ConfigEditorView ctx={ctx} />);

        const byToolInput = (await screen.findByLabelText("By Tool JSON")) as HTMLTextAreaElement;
        fireEvent.change(screen.getByDisplayValue("token"), { target: { value: "tui" } });
        fireEvent.change(byToolInput, { target: { value: "{invalid" } });
        fireEvent.change(screen.getByDisplayValue("17890"), { target: { value: "17891" } });
        expect(byToolInput.value).toBe("{invalid");

        fireEvent.change(byToolInput, { target: { value: '{"bash_run": 2048}' } });
        fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));
        await waitFor(() =>
            expect(invoke).toHaveBeenCalledWith("/config/mcp", "update", {
                listenPort: 17891,
                oauth2: { approval: "tui" },
            }),
        );
    });

    it("clears nullable strings to null, omits non-nullable nested numbers, unwraps nullable object/enum schemas, and supports embedded Validate + Restart Instance", async () => {
        const domains = new WebTestDomains();
        const stopSpy = vi.fn(async () => undefined);
        const startSpy = vi.fn(async () => undefined);
        const runtime = domains.domains.runtime("box-one");
        vi.spyOn(runtime, "load").mockResolvedValue(undefined as never);
        vi.spyOn(runtime, "stop").mockImplementation(stopSpy as never);
        vi.spyOn(runtime, "start").mockImplementation(startSpy as never);
        const invoke = createInvokeMock({
            get: {
                logs: { maxLines: 500 },
                name: "box-one",
                provider: "local",
                publicBaseUrl: "https://old.example",
                security: { mode: "restricted" },
            },
            schema: {
                schema: {
                    properties: {
                        logs: {
                            anyOf: [
                                { properties: { maxLines: { type: "integer" } }, type: "object" },
                                { type: "null" },
                            ],
                        },
                        publicBaseUrl: {
                            anyOf: [{ minLength: 1, type: "string" }, { type: "null" }],
                        },
                        security: {
                            properties: {
                                mode: {
                                    anyOf: [
                                        { enum: ["restricted", "unrestricted"], type: "string" },
                                        { type: "null" },
                                    ],
                                },
                            },
                            type: "object",
                        },
                    },
                    type: "object",
                },
            } as unknown as JsonValue,
            update: { reloadRequired: true },
        });
        const ctx = makeExplorerContext(
            domains,
            [objHeader("/instances/box-one", "instance-bundle")],
            "/instances/box-one",
            invoke,
            {
                methods: ["get"],
            },
        );
        renderWithDomains(
            domains,
            <ConfigEditorView ctx={ctx} targetPath="/config/instances/box-one" />,
        );

        expect(await screen.findByRole("button", { name: "Validate" })).toBeInTheDocument();
        fireEvent.change(await screen.findByDisplayValue("https://old.example"), {
            target: { value: "" },
        });
        fireEvent.change(await screen.findByDisplayValue("500"), { target: { value: "" } });
        const modeSelect = screen.getByDisplayValue("restricted");
        expect(screen.getByRole("option", { name: "— Unset —" })).toBeInTheDocument();
        fireEvent.change(modeSelect, { target: { value: "" } });

        fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));
        await waitFor(() =>
            expect(invoke).toHaveBeenCalledWith("/config/instances/box-one", "update", {
                logs: {},
                publicBaseUrl: null,
                security: { mode: null },
            }),
        );

        await screen.findByRole("button", { name: "Restart Instance" });
        clickConfirmed("Restart Instance", "Confirm Restart");
        await waitFor(() => {
            expect(stopSpy).toHaveBeenCalledTimes(1);
            expect(startSpy).toHaveBeenCalledTimes(1);
        });
    });

    it("renders pre-save diff summary and clears dirty count immediately on save without flicker", async () => {
        const domains = new WebTestDomains();
        const invoke = createInvokeMock({
            schema: {
                properties: {
                    defaultInstance: { type: "string" },
                    logLevel: { type: "string" },
                },
                type: "object",
            },
            update: { ok: true },
        });
        const ctx = makeExplorerContext(
            domains,
            [objHeader("/config/control", "control.config.control")],
            "/config/control",
            invoke,
            {
                methods: ["get", "schema", "update"],
                stateSnapshot: { defaultInstance: "alpha", logLevel: "info" },
            },
        );
        renderWithDomains(domains, <ConfigEditorView ctx={ctx} />);

        fireEvent.change(await screen.findByDisplayValue("info"), { target: { value: "debug" } });
        expect(screen.getByText("Pending changes (1)")).toBeInTheDocument();
        expect(screen.getAllByText("logLevel").length).toBeGreaterThanOrEqual(1);
        expect(screen.getByText('"info"')).toBeInTheDocument();
        expect(screen.getByText('"debug"')).toBeInTheDocument();

        // ctx.refresh() does not update ctx.stateSnapshot here, simulating stale snapshot before async reload.
        fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));
        await waitFor(() =>
            expect(invoke).toHaveBeenCalledWith("/config/control", "update", { logLevel: "debug" }),
        );
        expect(screen.queryByText("Pending changes (1)")).not.toBeInTheDocument();
        expect(screen.getByText(/All fields synced/i)).toBeInTheDocument();
    });

    it("avoids bogus null entries on sparse nested diffs and redacts sensitive values in pre-save diff", async () => {
        const domains = new WebTestDomains();
        const invoke = createInvokeMock({
            schema: {
                properties: {
                    apiKey: { type: "string" },
                    security: {
                        properties: {
                            maxCpu: { type: "integer" },
                            mode: { enum: ["restricted", "unrestricted"], type: "string" },
                        },
                        type: "object",
                    },
                    token: { type: "string" },
                },
                type: "object",
            },
        });
        const ctx = makeExplorerContext(
            domains,
            [objHeader("/config/web", "control.config.web")],
            "/config/web",
            invoke,
            {
                methods: ["get", "schema", "update"],
                stateSnapshot: {
                    apiKey: "old-key",
                    security: { maxCpu: 4, mode: "restricted" },
                    token: "********",
                },
            },
        );
        renderWithDomains(domains, <ConfigEditorView ctx={ctx} />);

        await screen.findByRole("option", { name: "unrestricted" });
        fireEvent.change(screen.getByDisplayValue("restricted"), {
            target: { value: "unrestricted" },
        });
        fireEvent.change(screen.getByDisplayValue("********"), {
            target: { value: "super-secret-plaintext" },
        });
        fireEvent.change(screen.getByDisplayValue("old-key"), {
            target: { value: "raw-api-key-999" },
        });

        const diff = document.querySelector(".explorer-config-diff")!;
        expect(diff).toBeInTheDocument();
        expect(diff.textContent).toContain("security.mode");
        expect(diff.textContent).not.toContain("security.maxCpu");
        expect(diff.textContent).not.toContain("super-secret-plaintext");
        expect(diff.textContent).not.toContain("raw-api-key-999");
        expect(diff.textContent).toContain('"********"');
    });
});
