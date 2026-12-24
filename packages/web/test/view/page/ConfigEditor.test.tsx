import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { JsonValue, VisibleObjectSummary } from "@portable-devshell/shared";

import { WebDomainProvider } from "../../../src/app/domain/Context.js";
import { WebStore } from "../../../src/state/Store.js";
import {
    buildExplorerTree,
    findExplorerNode,
    ROOT_EXPLORER_SPACE,
} from "../../../src/view/page/explorer/model/Tree.js";
import { ConfigEditorView } from "../../../src/view/page/explorer/renderer/ConfigEditor.js";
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
    options?: {
        methods?: readonly string[];
        stateSnapshot?: JsonValue;
    },
): ExplorerNodeContext {
    const root = buildExplorerTree(headers);
    const node = findExplorerNode(root, targetPath);
    if (!node) throw new Error(`Missing test node ${targetPath}`);
    const detail: VisibleObjectSummary | undefined = options?.methods
        ? {
              definition: {
                  id: node.header?.definitionId ?? "config",
                  kind: "control",
                  scope: "control",
              },
              handle: {
                  definitionId: node.header?.definitionId ?? "config",
                  kind: "control",
                  objectId: targetPath,
                  path: targetPath,
                  uuid: node.header?.uuid ?? "u",
              },
              methods: options.methods.map((name) => ({
                  allowed: true,
                  mutating: name === "update" || name === "reload",
                  name,
                  visibility: "owner",
              })),
          }
        : undefined;
    return {
        activeSpace: ROOT_EXPLORER_SPACE,
        detail,
        explain: vi.fn(),
        invoke,
        navigate: vi.fn(),
        node,
        refresh: vi.fn(async () => undefined),
        root,
        spaces: [ROOT_EXPLORER_SPACE],
        stateSnapshot: options?.stateSnapshot,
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

describe("ConfigEditorView & ConfigRootView", () => {
    it("discovers registered extension config domains on /config/extensions via list", async () => {
        const domains = new WebTestDomains();
        const invoke = vi.fn(async (path: string, method: string) => {
            if (path === "/config/extensions" && method === "list") {
                return [
                    { id: "access", owner: { extensionId: "access", kind: "extension" } },
                    { id: "web", owner: { extensionId: "web", kind: "extension" } },
                ] as unknown as JsonValue;
            }
            return null;
        });
        const ctx = makeCtx(
            domains,
            [
                {
                    definitionId: "control.config.extensions",
                    kind: "collection",
                    path: "/config/extensions",
                    revision: 1,
                    status: "active",
                    uuid: "cfg-ext",
                },
            ],
            "/config/extensions",
            invoke,
            { methods: ["list"] },
        );

        render(
            <WebDomainProvider domains={domains.domains}>
                <ConfigEditorView ctx={ctx} />
            </WebDomainProvider>,
        );

        const accessBtn = await screen.findByRole("button", { name: /access/i });
        expect(screen.getByRole("button", { name: /web/i })).toBeInTheDocument();
        fireEvent.click(accessBtn);
        expect(ctx.navigate).toHaveBeenCalledWith("/config/extensions/access");
    });

    it("sends full draft document on /config/extensions/* validate and update, and uses JSON fallback for object arrays", async () => {
        const domains = new WebTestDomains();
        const invoke = vi.fn(async (_path: string, method: string) => {
            if (method === "schema") {
                return {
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
                } as unknown as JsonValue;
            }
            return { ok: true };
        });

        const initial = {
            endpoints: [{ id: "ep-1", provider: "cloudflared" }],
            timeoutMs: 5000,
        };
        const ctx = makeCtx(
            domains,
            [
                {
                    definitionId: "config.extension",
                    kind: "state",
                    path: "/config/extensions/access",
                    revision: 1,
                    status: "active",
                    uuid: "cfg-access",
                },
            ],
            "/config/extensions/access",
            invoke,
            { methods: ["get", "schema", "validate", "update"], stateSnapshot: initial },
        );

        render(
            <WebDomainProvider domains={domains.domains}>
                <ConfigEditorView ctx={ctx} />
            </WebDomainProvider>,
        );

        // Object array renders as JSON textarea (never [object Object] chips!)
        const endpointsTextarea = (await screen.findByLabelText(
            "Endpoints JSON",
        )) as HTMLTextAreaElement;
        expect(endpointsTextarea.value).toContain("cloudflared");
        expect(screen.queryByText("[object Object]")).not.toBeInTheDocument();

        // Change timeoutMs; both validate and update MUST send the full document (including unchanged endpoints)
        const timeoutInput = screen.getByDisplayValue("5000");
        fireEvent.change(timeoutInput, { target: { value: "8000" } });

        fireEvent.click(screen.getByRole("button", { name: "Validate" }));
        await waitFor(() => {
            expect(invoke).toHaveBeenCalledWith("/config/extensions/access", "validate", {
                endpoints: [{ id: "ep-1", provider: "cloudflared" }],
                timeoutMs: 8000,
            });
        });

        fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));
        await waitFor(() => {
            expect(invoke).toHaveBeenCalledWith("/config/extensions/access", "update", {
                endpoints: [{ id: "ep-1", provider: "cloudflared" }],
                timeoutMs: 8000,
            });
        });
    });

    it("preserves env key deletion and shows container field for podman instances", async () => {
        const domains = new WebTestDomains();
        const invoke = vi.fn(async (_path: string, method: string) => {
            if (method === "schema") {
                return {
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
                            env: {
                                additionalProperties: { type: "string" },
                                type: "object",
                            },
                            podmanBinary: { type: "string" },
                            ssh: {
                                properties: { command: { type: "string" } },
                                type: "object",
                            },
                        },
                        type: "object",
                    },
                } as unknown as JsonValue;
            }
            return { reloadRequired: true };
        });

        const ctx = makeCtx(
            domains,
            [
                {
                    definitionId: "config.instance",
                    kind: "state",
                    path: "/config/instances/pod-dev",
                    revision: 1,
                    status: "active",
                    uuid: "cfg-pod",
                },
            ],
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

        render(
            <WebDomainProvider domains={domains.domains}>
                <ConfigEditorView ctx={ctx} />
            </WebDomainProvider>,
        );

        // Podman sees container (as JSON textarea) and podmanBinary, but not dockerBinary or ssh
        expect(await screen.findByLabelText("Container JSON")).toBeInTheDocument();
        expect(screen.getByDisplayValue("podman")).toBeInTheDocument();
        expect(screen.queryByText("Docker Binary")).not.toBeInTheDocument();
        expect(screen.queryByText("SSH Connection")).not.toBeInTheDocument();

        // Delete REMOVE_ME from env and save
        fireEvent.click(screen.getByRole("button", { name: "Remove REMOVE_ME" }));
        fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));

        await waitFor(() => {
            expect(invoke).toHaveBeenCalledWith("/config/instances/pod-dev", "update", {
                env: { FOO: "1" },
            });
        });
    });

    it("prevents lost updates on concurrent background refresh and surfaces restartControlRequired", async () => {
        const domains = new WebTestDomains();
        const invoke = vi.fn(async (_path: string, method: string) => {
            if (method === "schema") {
                return {
                    properties: {
                        defaultInstance: { type: "string" },
                        logLevel: { type: "string" },
                    },
                    type: "object",
                } as unknown as JsonValue;
            }
            if (method === "update") {
                return { restartControlRequired: true };
            }
            return { ok: true };
        });

        const headers = [
            {
                definitionId: "control.config.control",
                kind: "state" as const,
                path: "/config/control",
                revision: 1,
                status: "active" as const,
                uuid: "cfg-ctrl",
            },
        ];

        const ctx1 = makeCtx(domains, headers, "/config/control", invoke, {
            methods: ["get", "schema", "update"],
            stateSnapshot: { defaultInstance: "alpha", logLevel: "info" },
        });
        const { rerender } = render(
            <WebDomainProvider domains={domains.domains}>
                <ConfigEditorView ctx={ctx1} />
            </WebDomainProvider>,
        );

        // User edits logLevel
        const logInput = await screen.findByDisplayValue("info");
        fireEvent.change(logInput, { target: { value: "debug" } });

        // Server concurrently updates defaultInstance -> "beta"
        const ctx2 = makeCtx(domains, headers, "/config/control", invoke, {
            methods: ["get", "schema", "update"],
            stateSnapshot: { defaultInstance: "beta", logLevel: "info" },
        });
        rerender(
            <WebDomainProvider domains={domains.domains}>
                <ConfigEditorView ctx={ctx2} />
            </WebDomainProvider>,
        );

        // Untouched field picked up server value "beta", edited field stayed "debug"
        expect(screen.getByDisplayValue("beta")).toBeInTheDocument();
        expect(screen.getByDisplayValue("debug")).toBeInTheDocument();

        // Save only patches logLevel, never reverts defaultInstance to "alpha"
        fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));
        await waitFor(() => {
            expect(invoke).toHaveBeenCalledWith("/config/control", "update", {
                logLevel: "debug",
            });
        });

        // Restart Control prompt appears and invokes /control/server#restart on confirmation
        fireEvent.click(await screen.findByRole("button", { name: "Restart Control" }));
        fireEvent.click(screen.getByRole("button", { name: "Confirm Restart" }));
        await waitFor(() => {
            expect(invoke).toHaveBeenCalledWith("/control/server", "restart", {});
        });
    });

    it("renders ConfigRootView on /config with Reload from disk and section shortcuts", async () => {
        const domains = new WebTestDomains();
        const invoke = vi.fn(async () => ({ reloaded: true }));
        const ctx = makeCtx(
            domains,
            [
                {
                    definitionId: "control.config",
                    kind: "state",
                    path: "/config",
                    revision: 1,
                    status: "active",
                    uuid: "cfg-root",
                },
            ],
            "/config",
            invoke,
            { methods: ["get", "reload"] },
        );

        render(
            <WebDomainProvider domains={domains.domains}>
                {resolveExplorerOverviewRenderer(ctx.node)(ctx)}
            </WebDomainProvider>,
        );

        fireEvent.click(screen.getByRole("button", { name: "Reload from disk" }));
        await waitFor(() => {
            expect(invoke).toHaveBeenCalledWith("/config", "reload", {});
        });

        fireEvent.click(screen.getByRole("button", { name: /Extensions/i }));
        expect(ctx.navigate).toHaveBeenCalledWith("/config/extensions");
    });

    it("omits token when switching /config/mcp oauth2.approval from token to tui and keeps JsonFieldInput edits intact on sibling updates", async () => {
        const domains = new WebTestDomains();
        const invoke = vi.fn(async (_path: string, method: string) => {
            if (method === "schema") {
                return {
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
                } as unknown as JsonValue;
            }
            return { ok: true };
        });

        const ctx = makeCtx(
            domains,
            [
                {
                    definitionId: "control.config.mcp",
                    kind: "state",
                    path: "/config/mcp",
                    revision: 1,
                    status: "active",
                    uuid: "cfg-mcp",
                },
            ],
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

        render(
            <WebDomainProvider domains={domains.domains}>
                <ConfigEditorView ctx={ctx} />
            </WebDomainProvider>,
        );

        // Wait for schema to load so byTool renders as JsonFieldInput and approval as <select>
        const byToolInput = (await screen.findByLabelText("By Tool JSON")) as HTMLTextAreaElement;
        const approvalSelect = screen.getByDisplayValue("token");
        fireEvent.change(approvalSelect, { target: { value: "tui" } });

        // Type invalid JSON in byTool, then edit sibling listenPort -> invalid JSON text must NOT reset
        fireEvent.change(byToolInput, { target: { value: "{invalid" } });
        fireEvent.change(screen.getByDisplayValue("17890"), { target: { value: "17891" } });
        expect(byToolInput.value).toBe("{invalid");

        // Fix byTool JSON and save -> oauth2 patch must omit token!
        fireEvent.change(byToolInput, { target: { value: '{"bash_run": 2048}' } });
        fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));

        await waitFor(() => {
            expect(invoke).toHaveBeenCalledWith("/config/mcp", "update", {
                listenPort: 17891,
                oauth2: { approval: "tui" },
            });
        });
    });

    it("clears nullable strings to null, omits non-nullable nested numbers, unwraps nullable object/enum schemas, and supports embedded Validate + Restart Instance", async () => {
        const domains = new WebTestDomains();
        const stopSpy = vi.fn(async () => undefined);
        const startSpy = vi.fn(async () => undefined);
        const runtime = domains.domains.runtime("box-one");
        vi.spyOn(runtime, "load").mockResolvedValue(undefined as never);
        vi.spyOn(runtime, "stop").mockImplementation(stopSpy as never);
        vi.spyOn(runtime, "start").mockImplementation(startSpy as never);
        const invoke = vi.fn(async (_path: string, method: string) => {
            if (method === "get") {
                return {
                    logs: { maxLines: 500 },
                    name: "box-one",
                    provider: "local",
                    publicBaseUrl: "https://old.example",
                    security: { mode: "restricted" },
                } as unknown as JsonValue;
            }
            if (method === "schema") {
                return {
                    schema: {
                        properties: {
                            logs: {
                                anyOf: [
                                    {
                                        properties: { maxLines: { type: "integer" } },
                                        type: "object",
                                    },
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
                                            {
                                                enum: ["restricted", "unrestricted"],
                                                type: "string",
                                            },
                                            { type: "null" },
                                        ],
                                    },
                                },
                                type: "object",
                            },
                        },
                        type: "object",
                    },
                } as unknown as JsonValue;
            }
            if (method === "update") return { reloadRequired: true };
            return { ok: true };
        });

        const ctx = makeCtx(
            domains,
            [
                {
                    definitionId: "instance-bundle",
                    kind: "state",
                    path: "/instances/box-one",
                    revision: 1,
                    status: "active",
                    uuid: "inst-1",
                },
            ],
            "/instances/box-one",
            invoke,
            { methods: ["get"] },
        );

        render(
            <WebDomainProvider domains={domains.domains}>
                <ConfigEditorView ctx={ctx} targetPath="/config/instances/box-one" />
            </WebDomainProvider>,
        );

        // Embedded mode exposes Validate
        expect(await screen.findByRole("button", { name: "Validate" })).toBeInTheDocument();

        // Clear nullable string -> emits null (NOT "")
        const urlInput = await screen.findByDisplayValue("https://old.example");
        fireEvent.change(urlInput, { target: { value: "" } });

        // Nullable object schema (`logs`) unwraps `.properties` and clearing non-nullable `maxLines` omits key
        const maxLinesInput = await screen.findByDisplayValue("500");
        fireEvent.change(maxLinesInput, { target: { value: "" } });

        // Nullable enum `<select>` exposes "— Unset —" and emits null
        const modeSelect = screen.getByDisplayValue("restricted");
        expect(screen.getByRole("option", { name: "— Unset —" })).toBeInTheDocument();
        fireEvent.change(modeSelect, { target: { value: "" } });

        fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));
        await waitFor(() => {
            expect(invoke).toHaveBeenCalledWith("/config/instances/box-one", "update", {
                logs: {},
                publicBaseUrl: null,
                security: { mode: null },
            });
        });

        // reloadRequired on instance config surfaces Restart Instance CTA
        fireEvent.click(await screen.findByRole("button", { name: "Restart Instance" }));
        fireEvent.click(screen.getByRole("button", { name: "Confirm Restart" }));
        await waitFor(() => {
            expect(stopSpy).toHaveBeenCalledTimes(1);
            expect(startSpy).toHaveBeenCalledTimes(1);
        });
    });
});
