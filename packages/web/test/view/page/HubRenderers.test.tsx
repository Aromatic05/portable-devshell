import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { JsonValue } from "@portable-devshell/shared";

import { WebDomainProvider } from "../../../src/app/domain/Context.js";
import { WebStore } from "../../../src/state/Store.js";
import {
    buildExplorerTree,
    findExplorerNode,
    ROOT_EXPLORER_SPACE,
} from "../../../src/view/page/explorer/model/Tree.js";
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
): ExplorerNodeContext {
    const root = buildExplorerTree(headers);
    const node = findExplorerNode(root, targetPath);
    if (!node) throw new Error(`Missing test node ${targetPath}`);
    return {
        activeSpace: ROOT_EXPLORER_SPACE,
        explain: vi.fn(),
        invoke,
        navigate: vi.fn(),
        navigateRoute: vi.fn(),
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

describe("Hub & operational Explorer renderers", () => {
    it("ToolCallHubView renders 5-stage pipeline order and expands call execution trace timeline", async () => {
        const domains = new WebTestDomains();
        const invoke = vi.fn(async (path: string, method: string) => {
            if (path === "/control/toolcalls" && method === "pipeline") {
                return {
                    executors: ["bash_run"],
                    inboundReview: [{ hook: "policy-guard", id: "r1", owner: "security" }],
                    inboundRewrite: [{ hook: "secret-expand", id: "w1", owner: "secret" }],
                    outboundReview: [],
                    outboundRewrite: [{ hook: "redact", id: "w2", owner: "secret" }],
                };
            }
            if (path === "/control/toolcalls" && method === "recent") {
                return {
                    traces: [
                        {
                            callId: "call-42",
                            instance: "demo",
                            startedAtMs: Date.now(),
                            status: "completed",
                            steps: [
                                {
                                    decision: "continue",
                                    durationMs: 2,
                                    hook: "policy-guard",
                                    id: "r1",
                                    owner: "security",
                                    stage: "inbound-review",
                                },
                                {
                                    changed: true,
                                    changedPaths: ["command"],
                                    durationMs: 3,
                                    hook: "secret-expand",
                                    id: "w1",
                                    kindAfter: "json",
                                    kindBefore: "json",
                                    owner: "secret",
                                    stage: "inbound-rewrite",
                                },
                            ],
                            toolName: "bash_run",
                        },
                    ],
                };
            }
            return {};
        });
        const ctx = makeCtx(
            domains,
            [
                {
                    definitionId: "control.toolcalls",
                    kind: "state",
                    path: "/control/toolcalls",
                    revision: 1,
                    status: "active",
                    uuid: "tc",
                },
            ],
            "/control/toolcalls",
            invoke,
        );

        render(
            <WebDomainProvider domains={domains.domains}>
                {resolveExplorerOverviewRenderer(ctx.node)(ctx)}
            </WebDomainProvider>,
        );

        expect(await screen.findByText("policy-guard (security)")).toBeInTheDocument();
        expect(screen.getByText("secret-expand (secret)")).toBeInTheDocument();
        expect(screen.getByText("call-42")).toBeInTheDocument();

        fireEvent.click(screen.getByRole("button", { name: /bash_run/i }));
        expect(await screen.findByText("inbound-review")).toBeInTheDocument();
        expect(screen.getByText(/changed: command/)).toBeInTheDocument();
    });

    it("SkillHubView lists catalog, reads SKILL.md inline, and pushes skills to instances", async () => {
        const domains = new WebTestDomains();
        const invoke = vi.fn(async (_path: string, method: string) => {
            if (method === "catalog") {
                return {
                    skills: [
                        {
                            description: "Deploy helper",
                            files: ["SKILL.md", "notes.md"],
                            hash: "h-new",
                            name: "deploy",
                            source: "builtin:ops",
                        },
                    ],
                };
            }
            if (method === "projections") {
                return {
                    instances: [
                        {
                            enabled: true,
                            instance: "prod",
                            provider: "ssh",
                            skills: [
                                {
                                    hash: "h-old",
                                    inSync: false,
                                    localHash: "h-new",
                                    name: "deploy",
                                    projectedAt: "2026-12-20T00:00:00Z",
                                    source: "builtin:ops",
                                },
                            ],
                            tags: [],
                        },
                    ],
                };
            }
            if (method === "read") {
                return { content: "# Deploy Skill\nUse carefully." };
            }
            return { count: 1, failedCount: 0, instances: ["prod"], results: [] };
        });
        const ctx = makeCtx(
            domains,
            [
                {
                    definitionId: "control.skills",
                    kind: "state",
                    path: "/control/skills",
                    revision: 1,
                    status: "active",
                    uuid: "sk",
                },
            ],
            "/control/skills",
            invoke,
        );

        render(
            <WebDomainProvider domains={domains.domains}>
                {resolveExplorerOverviewRenderer(ctx.node)(ctx)}
            </WebDomainProvider>,
        );

        expect(await screen.findByText("builtin:ops")).toBeInTheDocument();
        expect(screen.getByText("out of sync")).toBeInTheDocument();

        fireEvent.click(screen.getByRole("button", { name: "Read SKILL.md" }));
        expect(await screen.findByText(/# Deploy Skill/)).toBeInTheDocument();

        fireEvent.click(screen.getByRole("button", { name: "Push All" }));
        await waitFor(() => {
            expect(invoke).toHaveBeenCalledWith("/control/skills", "push", {
                all: true,
                instance: "prod",
            });
        });
    });

    it("ExtensionDetailView displays 9-point contributions, secretSlots inline configure, and assets", async () => {
        const domains = new WebTestDomains();
        const invoke = vi.fn(async (path: string, method: string) => {
            if (path === "/extensions" && method === "get") {
                return {
                    assets: { bundles: [{ generation: "g1" }], declared: true },
                    capabilities: ["web.fetch"],
                    configPath: "/config/extensions/web",
                    contributions: {
                        "capability.objects": [{ id: "web.fetch", scopeLevel: "instance" }],
                        "toolcall.review": [{ id: "ssrf-guard", scopeLevel: "control" }],
                    },
                    enabled: true,
                    hasConfig: true,
                    id: "web",
                    secretSlots: [
                        {
                            configured: false,
                            key: "SEARCH_KEY",
                            optional: false,
                            summary: "Web search API key",
                            visibility: "extension",
                        },
                    ],
                    state: "active",
                    version: "2.0.0",
                };
            }
            return { ok: true };
        });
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

        expect(await screen.findByText("capability.objects")).toBeInTheDocument();
        expect(screen.getByText("ssrf-guard (control)")).toBeInTheDocument();
        expect(screen.getByText("gen g1")).toBeInTheDocument();

        fireEvent.click(screen.getByRole("button", { name: "Configure" }));
        fireEvent.change(screen.getByLabelText("Secret value for SEARCH_KEY"), {
            target: { value: "tok-123" },
        });
        fireEvent.click(screen.getByRole("button", { name: "Save Slot" }));

        await waitFor(() => {
            expect(invoke).toHaveBeenCalledWith("/control/secret", "persistentSet", {
                bytesBase64: btoa("tok-123"),
                key: "SEARCH_KEY",
                scope: "extension:web",
            });
        });
    });

    it("ContextDetailView supports renew, disable, mask, perspective switch, and context secrets", async () => {
        const domains = new WebTestDomains();
        const invoke = vi.fn(async (path: string, method: string) => {
            if (path === "/contexts/ctx-abc" && method === "get") {
                return {
                    ctxId: "ctx-abc",
                    environments: [{ handle: "ih-1", instance: "box-b", workspace: "/srv/b" }],
                    expiresAt: "2027-01-01T00:00:00Z",
                    status: "active",
                };
            }
            if (path === "/control/secret" && method === "list") {
                return { secrets: [{ key: "TEMP_TOKEN", source: "webui" }] };
            }
            return { ok: true };
        });
        const ctx = makeCtx(
            domains,
            [
                {
                    definitionId: "context",
                    kind: "state",
                    path: "/contexts/ctx-abc",
                    revision: 1,
                    status: "active",
                    uuid: "c1",
                },
            ],
            "/contexts/ctx-abc",
            invoke,
        );

        render(
            <WebDomainProvider domains={domains.domains}>
                {resolveExplorerOverviewRenderer(ctx.node)(ctx)}
            </WebDomainProvider>,
        );

        expect(await screen.findByText("TEMP_TOKEN")).toBeInTheDocument();
        expect(screen.getByText("ih-1")).toBeInTheDocument();

        fireEvent.click(screen.getByRole("button", { name: /Inspect as ctx:ctx-abc/i }));
        expect(ctx.navigateRoute).toHaveBeenCalledWith({
            page: "explorer",
            space: "ctx:ctx-abc",
        });

        fireEvent.click(screen.getByRole("button", { name: "Renew" }));
        await waitFor(() => {
            expect(invoke).toHaveBeenCalledWith("/contexts/ctx-abc", "renew", {});
        });

        fireEvent.click(screen.getByRole("button", { name: "Mask" }));
        fireEvent.click(screen.getByRole("button", { name: "Confirm Mask" }));
        await waitFor(() => {
            expect(invoke).toHaveBeenCalledWith("/contexts/ctx-abc", "mask", { handle: "ih-1" });
        });
    });

    it("WorkspaceEnvsView matches /instances/workspace-envs without colliding with InstanceOverviewView", async () => {
        const domains = new WebTestDomains();
        const invoke = vi.fn(async (_path: string, method: string) => {
            if (method === "list") {
                return [
                    {
                        environments: [{ instance: "box-b", workspace: "/srv/b" }],
                        instance: "box-a",
                        workspace: "/srv/a",
                    },
                ];
            }
            return { ok: true };
        });
        const ctx = makeCtx(
            domains,
            [
                {
                    definitionId: "instances.workspaceEnvs",
                    kind: "collection",
                    path: "/instances/workspace-envs",
                    revision: 1,
                    status: "active",
                    uuid: "ws-envs",
                },
            ],
            "/instances/workspace-envs",
            invoke,
        );

        render(
            <WebDomainProvider domains={domains.domains}>
                {resolveExplorerOverviewRenderer(ctx.node)(ctx)}
            </WebDomainProvider>,
        );

        expect(await screen.findByText("box-b:/srv/b")).toBeInTheDocument();
        fireEvent.click(screen.getByRole("button", { name: "Validate" }));
        await waitFor(() => {
            expect(invoke).toHaveBeenCalledWith("/instances/workspace-envs", "validate", {
                instance: "box-a",
                workspace: "/srv/a",
            });
        });

        // Target workspace is required for set
        fireEvent.change(screen.getByLabelText("Entry instance"), { target: { value: "box-a" } });
        fireEvent.change(screen.getByLabelText("Entry workspace"), { target: { value: "/srv/x" } });
        fireEvent.change(screen.getByLabelText("Target instance"), { target: { value: "box-b" } });
        expect(screen.getByRole("button", { name: "Save Binding" })).toBeDisabled();
        fireEvent.change(screen.getByLabelText("Target workspace"), {
            target: { value: "/srv/y" },
        });
        fireEvent.click(screen.getByRole("button", { name: "Save Binding" }));
        await waitFor(() => {
            expect(invoke).toHaveBeenCalledWith("/instances/workspace-envs", "set", {
                environments: [{ instance: "box-b", workspace: "/srv/y" }],
                instance: "box-a",
                workspace: "/srv/x",
            });
        });
    });

    it("Instance operational views handle approvals (with Deny confirm), GoalSnapshot tasks, and terminals", async () => {
        const domains = new WebTestDomains();
        const invoke = vi.fn(async (path: string, method: string) => {
            if (path === "/instances/demo/approvals" && method === "list") {
                return [{ id: "apr-7", status: "pending", toolName: "bash_run" }];
            }
            if (path === "/instances/demo/tasks" && method === "getGoals") {
                return {
                    goals: [
                        {
                            goalId: "goal-1",
                            note: "awaiting CI",
                            objective: "build release",
                            status: "active",
                            workspace: "/srv/repo",
                        },
                    ],
                };
            }
            if (path === "/instances/demo/tasks" && method === "getWaits") {
                return { waits: [{ ctxId: "ctx-1", status: "waiting", waitId: "wait-1" }] };
            }
            if (path === "/instances/demo/terminals" && method === "list") {
                return [{ generation: 2, state: "running", terminalId: "term-9", version: 3 }];
            }
            return { ok: true };
        });

        const headers = [
            {
                definitionId: "instance.approvals",
                kind: "state" as const,
                path: "/instances/demo/approvals",
                revision: 1,
                status: "active" as const,
                uuid: "a",
            },
            {
                definitionId: "instance.tasks",
                kind: "state" as const,
                path: "/instances/demo/tasks",
                revision: 1,
                status: "active" as const,
                uuid: "t",
            },
            {
                definitionId: "instance.terminals",
                kind: "state" as const,
                path: "/instances/demo/terminals",
                revision: 1,
                status: "active" as const,
                uuid: "p",
            },
        ];

        const aprCtx = makeCtx(domains, headers, "/instances/demo/approvals", invoke);
        render(
            <WebDomainProvider domains={domains.domains}>
                {resolveExplorerOverviewRenderer(aprCtx.node)(aprCtx)}
            </WebDomainProvider>,
        );
        fireEvent.click(await screen.findByRole("button", { name: "Deny" }));
        expect(invoke).not.toHaveBeenCalledWith("/instances/demo/approvals", "decide", {
            approvalId: "apr-7",
            decision: "deny",
        });
        fireEvent.click(screen.getByRole("button", { name: "Confirm Deny" }));
        await waitFor(() => {
            expect(invoke).toHaveBeenCalledWith("/instances/demo/approvals", "decide", {
                approvalId: "apr-7",
                decision: "deny",
            });
        });

        const taskCtx = makeCtx(domains, headers, "/instances/demo/tasks", invoke);
        render(
            <WebDomainProvider domains={domains.domains}>
                {resolveExplorerOverviewRenderer(taskCtx.node)(taskCtx)}
            </WebDomainProvider>,
        );
        expect(await screen.findByText("goal-1")).toBeInTheDocument();
        expect(screen.getByText("build release")).toBeInTheDocument();
        expect(screen.getByText("/srv/repo")).toBeInTheDocument();
        expect(screen.getByText("awaiting CI")).toBeInTheDocument();
        fireEvent.change(screen.getByLabelText("Context ID for waits"), {
            target: { value: "ctx-1" },
        });
        fireEvent.click(screen.getByRole("button", { name: "Load Waits" }));
        expect(await screen.findByText("wait-1")).toBeInTheDocument();

        const termCtx = makeCtx(domains, headers, "/instances/demo/terminals", invoke);
        render(
            <WebDomainProvider domains={domains.domains}>
                {resolveExplorerOverviewRenderer(termCtx.node)(termCtx)}
            </WebDomainProvider>,
        );
        fireEvent.click(await screen.findByRole("button", { name: "Kill" }));
        fireEvent.click(screen.getByRole("button", { name: "Confirm Kill" }));
        await waitFor(() => {
            expect(invoke).toHaveBeenCalledWith("/instances/demo/terminals", "kill", {
                generation: 2,
                terminalId: "term-9",
                version: 3,
            });
        });
    });

    it("closes UX loops: Skill drift inspector + failedCount error, WorkspaceEnvs ok=false issues, Approval context fields, Goal ctxId Inspect Waits", async () => {
        const domains = new WebTestDomains();
        const invoke = vi.fn(async (path: string, method: string) => {
            if (path === "/control/skills" && method === "catalog") {
                return {
                    skills: [
                        {
                            description: "Ops",
                            files: ["SKILL.md"],
                            hash: "cat-hash-1",
                            name: "ops",
                            source: "builtin:ops",
                        },
                    ],
                };
            }
            if (path === "/control/skills" && method === "projections") {
                return {
                    instances: [
                        {
                            enabled: true,
                            instance: "prod",
                            provider: "ssh",
                            skills: [
                                {
                                    hash: "cat-hash-1",
                                    inSync: false,
                                    localHash: "local-old-9",
                                    name: "ops",
                                    projectedAt: "2026-12-20T00:00:00Z",
                                    source: "builtin:ops",
                                },
                            ],
                            tags: [],
                        },
                    ],
                };
            }
            if (path === "/control/skills" && method === "push") {
                return {
                    count: 0,
                    failedCount: 1,
                    results: [
                        { error: "worker offline", instance: "prod", name: "ops", ok: false },
                    ],
                };
            }
            if (path === "/instances/workspace-envs" && method === "list") {
                return [
                    {
                        environments: [{ instance: "box-b", workspace: "/srv/b" }],
                        instance: "box-a",
                        workspace: "/srv/a",
                    },
                ];
            }
            if (path === "/instances/workspace-envs" && method === "validate") {
                return { issues: ["Target workspace /srv/b not found"], ok: false };
            }
            if (path === "/instances/demo/approvals" && method === "list") {
                return [
                    {
                        id: "apr-ctx",
                        inputSummary: "rm -rf /tmp/cache",
                        reason: "destructive shell command",
                        riskLevel: "high",
                        source: "mcp",
                        status: "pending",
                        toolName: "bash_run",
                    },
                ];
            }
            if (path === "/instances/demo/tasks" && method === "getGoals") {
                return {
                    goals: [
                        {
                            ctxId: "ctx-goal-9",
                            goalId: "goal-9",
                            objective: "ship release",
                            status: "active",
                        },
                    ],
                };
            }
            if (path === "/instances/demo/tasks" && method === "getWaits") {
                return { waits: [{ ctxId: "ctx-goal-9", status: "waiting", waitId: "wait-9" }] };
            }
            return {};
        });

        const headers = [
            {
                definitionId: "control.skills",
                kind: "state" as const,
                path: "/control/skills",
                revision: 1,
                status: "active" as const,
                uuid: "sk",
            },
            {
                definitionId: "instances.workspaceEnvs",
                kind: "collection" as const,
                path: "/instances/workspace-envs",
                revision: 1,
                status: "active" as const,
                uuid: "ws",
            },
            {
                definitionId: "instance.approvals",
                kind: "state" as const,
                path: "/instances/demo/approvals",
                revision: 1,
                status: "active" as const,
                uuid: "ap",
            },
            {
                definitionId: "instance.tasks",
                kind: "state" as const,
                path: "/instances/demo/tasks",
                revision: 1,
                status: "active" as const,
                uuid: "tk",
            },
        ];

        // 1. SkillHubView projection pill opens drift inspector instead of unconfirmed push, and surfaces failedCount > 0
        const skillCtx = makeCtx(domains, headers, "/control/skills", invoke);
        const skillView = render(
            <WebDomainProvider domains={domains.domains}>
                {resolveExplorerOverviewRenderer(skillCtx.node)(skillCtx)}
            </WebDomainProvider>,
        );
        const pill = await screen.findByTitle(/Inspect projection drift for ops on prod/i);
        fireEvent.click(pill);
        expect(invoke).not.toHaveBeenCalledWith("/control/skills", "push", expect.anything());
        expect(screen.getByText("cat-hash-1")).toBeInTheDocument();
        expect(screen.getByText("local-old-9")).toBeInTheDocument();
        fireEvent.click(screen.getByRole("button", { name: "Push / Overwrite" }));
        fireEvent.click(screen.getByRole("button", { name: "Confirm Push" }));
        expect(await screen.findByRole("alert")).toHaveTextContent(/worker offline/i);
        skillView.unmount();

        // 2. WorkspaceEnvsView validate surfaces real issues when ok=false
        const wsCtx = makeCtx(domains, headers, "/instances/workspace-envs", invoke);
        const wsView = render(
            <WebDomainProvider domains={domains.domains}>
                {resolveExplorerOverviewRenderer(wsCtx.node)(wsCtx)}
            </WebDomainProvider>,
        );
        fireEvent.click(await screen.findByRole("button", { name: "Validate" }));
        expect(await screen.findByRole("alert")).toHaveTextContent(
            /Target workspace \/srv\/b not found/i,
        );
        wsView.unmount();

        // 3. InstanceApprovalsView shows inputSummary, reason, riskLevel, source
        const aprCtx = makeCtx(domains, headers, "/instances/demo/approvals", invoke);
        const aprView = render(
            <WebDomainProvider domains={domains.domains}>
                {resolveExplorerOverviewRenderer(aprCtx.node)(aprCtx)}
            </WebDomainProvider>,
        );
        expect(await screen.findByText("rm -rf /tmp/cache")).toBeInTheDocument();
        expect(screen.getByText(/destructive shell command/i)).toBeInTheDocument();
        expect(screen.getByText(/risk: high/i)).toBeInTheDocument();
        expect(screen.getByText(/source: mcp/i)).toBeInTheDocument();
        aprView.unmount();

        // 4. InstanceTasksView wires GoalSnapshot.ctxId to Inspect Waits
        const taskCtx = makeCtx(domains, headers, "/instances/demo/tasks", invoke);
        render(
            <WebDomainProvider domains={domains.domains}>
                {resolveExplorerOverviewRenderer(taskCtx.node)(taskCtx)}
            </WebDomainProvider>,
        );
        fireEvent.click(await screen.findByRole("button", { name: "Inspect Waits" }));
        expect(await screen.findByText("wait-9")).toBeInTheDocument();
        expect(invoke).toHaveBeenCalledWith("/instances/demo/tasks", "getWaits", {
            ctxId: "ctx-goal-9",
        });
    });
});
