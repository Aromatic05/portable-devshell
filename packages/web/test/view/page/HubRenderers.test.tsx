import { fireEvent, screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { InstanceApprovalsView } from "../../../src/view/page/explorer/renderer/HubRenderers.js";
import { WebTestDomains } from "../../support/DomainHarness.js";
import {
    clickConfirmed,
    createInvokeMock,
    makeExplorerContext,
    objHeader,
    renderExplorerOverview,
    renderWithDomains,
} from "./ExplorerTestSupport.js";

describe("Hub & operational Explorer renderers", () => {
    it("ToolCallHubView renders 5-stage pipeline order and expands call execution trace timeline", async () => {
        const invoke = createInvokeMock(
            {
                "/control/toolcalls#pipeline": {
                    executors: ["bash_run"],
                    inboundReview: [{ hook: "policy-guard", id: "r1", owner: "security" }],
                    inboundRewrite: [{ hook: "secret-expand", id: "w1", owner: "secret" }],
                    outboundReview: [],
                    outboundRewrite: [{ hook: "redact", id: "w2", owner: "secret" }],
                },
                "/control/toolcalls#recent": {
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
                },
            },
            {},
        );
        renderExplorerOverview(
            new WebTestDomains(),
            [objHeader("/control/toolcalls", "control.toolcalls")],
            "/control/toolcalls",
            invoke,
        );

        expect(await screen.findByText("policy-guard (security)")).toBeInTheDocument();
        expect(screen.getByText("secret-expand (secret)")).toBeInTheDocument();
        expect(screen.getByText("call-42")).toBeInTheDocument();

        fireEvent.click(screen.getByRole("button", { name: /bash_run/i }));
        expect(await screen.findByText("inbound-review")).toBeInTheDocument();
        expect(screen.getByText(/changed: command/)).toBeInTheDocument();
    });

    it("SkillHubView lists catalog, reads SKILL.md inline, and pushes skills to instances", async () => {
        const invoke = createInvokeMock(
            {
                catalog: {
                    skills: [
                        {
                            description: "Deploy helper",
                            files: ["SKILL.md", "notes.md"],
                            hash: "h-new",
                            name: "deploy",
                            source: "builtin:ops",
                        },
                    ],
                },
                projections: {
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
                },
                read: { content: "# Deploy Skill\nUse carefully." },
            },
            { count: 1, failedCount: 0, instances: ["prod"], results: [] },
        );
        renderExplorerOverview(
            new WebTestDomains(),
            [objHeader("/control/skills", "control.skills")],
            "/control/skills",
            invoke,
        );

        expect(await screen.findByText("builtin:ops")).toBeInTheDocument();
        expect(screen.getByText("out of sync")).toBeInTheDocument();

        fireEvent.click(screen.getByRole("button", { name: "Read SKILL.md" }));
        expect(await screen.findByText(/# Deploy Skill/)).toBeInTheDocument();

        fireEvent.click(screen.getByRole("button", { name: "Push All" }));
        await waitFor(() =>
            expect(invoke).toHaveBeenCalledWith("/control/skills", "push", {
                all: true,
                instance: "prod",
            }),
        );
    });

    it("ExtensionDetailView displays 9-point contributions, secretSlots inline configure, and assets", async () => {
        const invoke = createInvokeMock({
            "/extensions#get": {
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
            },
        });
        renderExplorerOverview(
            new WebTestDomains(),
            [objHeader("/extensions/web", "extension.item")],
            "/extensions/web",
            invoke,
        );

        expect(await screen.findByText("capability.objects")).toBeInTheDocument();
        expect(screen.getByText("ssrf-guard (control)")).toBeInTheDocument();
        expect(screen.getByText("gen g1")).toBeInTheDocument();

        fireEvent.click(screen.getByRole("button", { name: "Configure" }));
        fireEvent.change(screen.getByLabelText("Secret value for SEARCH_KEY"), {
            target: { value: "tok-123" },
        });
        fireEvent.click(screen.getByRole("button", { name: "Save Slot" }));
        await waitFor(() =>
            expect(invoke).toHaveBeenCalledWith("/control/secret", "persistentSet", {
                bytesBase64: btoa("tok-123"),
                key: "SEARCH_KEY",
                scope: "extension:web",
            }),
        );
    });

    it("ContextDetailView supports renew, disable, mask, perspective switch, and context secrets", async () => {
        const invoke = createInvokeMock({
            "/contexts/ctx-abc#get": {
                ctxId: "ctx-abc",
                environments: [{ handle: "ih-1", instance: "box-b", workspace: "/srv/b" }],
                expiresAt: "2027-01-01T00:00:00Z",
                status: "active",
            },
            "/control/secret#list": { secrets: [{ key: "TEMP_TOKEN", source: "webui" }] },
        });
        const { ctx } = renderExplorerOverview(
            new WebTestDomains(),
            [objHeader("/contexts/ctx-abc", "context")],
            "/contexts/ctx-abc",
            invoke,
        );

        expect(await screen.findByText("TEMP_TOKEN")).toBeInTheDocument();
        expect(screen.getByText("ih-1")).toBeInTheDocument();

        fireEvent.click(screen.getByRole("button", { name: /Inspect as ctx:ctx-abc/i }));
        expect(ctx.navigateRoute).toHaveBeenCalledWith({ page: "explorer", space: "ctx:ctx-abc" });

        fireEvent.click(screen.getByRole("button", { name: "Renew" }));
        await waitFor(() => expect(invoke).toHaveBeenCalledWith("/contexts/ctx-abc", "renew", {}));

        clickConfirmed("Mask");
        await waitFor(() =>
            expect(invoke).toHaveBeenCalledWith("/contexts/ctx-abc", "mask", { handle: "ih-1" }),
        );
    });

    it("WorkspaceEnvsView matches /instances/workspace-envs without colliding with InstanceOverviewView", async () => {
        const invoke = createInvokeMock({
            list: [
                {
                    environments: [{ instance: "box-b", workspace: "/srv/b" }],
                    instance: "box-a",
                    workspace: "/srv/a",
                },
            ],
        });
        renderExplorerOverview(
            new WebTestDomains(),
            [objHeader("/instances/workspace-envs", "instances.workspaceEnvs", "collection")],
            "/instances/workspace-envs",
            invoke,
        );

        expect(await screen.findByText("box-b:/srv/b")).toBeInTheDocument();
        fireEvent.click(screen.getByRole("button", { name: "Validate" }));
        await waitFor(() =>
            expect(invoke).toHaveBeenCalledWith("/instances/workspace-envs", "validate", {
                instance: "box-a",
                workspace: "/srv/a",
            }),
        );

        for (const [label, value] of [
            ["Entry instance", "box-a"],
            ["Entry workspace", "/srv/x"],
            ["Target instance", "box-b"],
        ] as const) {
            fireEvent.change(screen.getByLabelText(label), { target: { value } });
        }
        expect(screen.getByRole("button", { name: "Save Binding" })).toBeDisabled();
        fireEvent.change(screen.getByLabelText("Target workspace"), {
            target: { value: "/srv/y" },
        });
        fireEvent.click(screen.getByRole("button", { name: "Save Binding" }));
        await waitFor(() =>
            expect(invoke).toHaveBeenCalledWith("/instances/workspace-envs", "set", {
                environments: [{ instance: "box-b", workspace: "/srv/y" }],
                instance: "box-a",
                workspace: "/srv/x",
            }),
        );
    });

    it("Instance operational views handle approvals (with Deny confirm), GoalSnapshot tasks, and terminals", async () => {
        const domains = new WebTestDomains();
        const invoke = createInvokeMock({
            "/instances/demo/approvals#list": [
                { id: "apr-7", status: "pending", toolName: "bash_run" },
            ],
            "/instances/demo/tasks#getGoals": {
                goals: [
                    {
                        goalId: "goal-1",
                        note: "awaiting CI",
                        objective: "build release",
                        status: "active",
                        workspace: "/srv/repo",
                    },
                ],
            },
            "/instances/demo/tasks#getWaits": {
                waits: [{ ctxId: "ctx-1", status: "waiting", waitId: "wait-1" }],
            },
            "/instances/demo/terminals#list": [
                { generation: 2, state: "running", terminalId: "term-9", version: 3 },
            ],
        });
        const headers = [
            objHeader("/instances/demo/approvals", "instance.approvals"),
            objHeader("/instances/demo/tasks", "instance.tasks"),
            objHeader("/instances/demo/terminals", "instance.terminals"),
        ];

        renderExplorerOverview(domains, headers, "/instances/demo/approvals", invoke);
        fireEvent.click(await screen.findByRole("button", { name: "Deny" }));
        expect(invoke).not.toHaveBeenCalledWith("/instances/demo/approvals", "decide", {
            approvalId: "apr-7",
            decision: "deny",
        });
        fireEvent.click(screen.getByRole("button", { name: "Confirm Deny" }));
        await waitFor(() =>
            expect(invoke).toHaveBeenCalledWith("/instances/demo/approvals", "decide", {
                approvalId: "apr-7",
                decision: "deny",
            }),
        );

        renderExplorerOverview(domains, headers, "/instances/demo/tasks", invoke);
        for (const text of ["goal-1", "build release", "/srv/repo", "awaiting CI"]) {
            expect(await screen.findByText(text)).toBeInTheDocument();
        }
        fireEvent.change(screen.getByLabelText("Context ID for waits"), {
            target: { value: "ctx-1" },
        });
        fireEvent.click(screen.getByRole("button", { name: "Load Waits" }));
        expect(await screen.findByText("wait-1")).toBeInTheDocument();

        renderExplorerOverview(domains, headers, "/instances/demo/terminals", invoke);
        fireEvent.click(await screen.findByRole("button", { name: "Kill" }));
        fireEvent.click(screen.getByRole("button", { name: "Confirm Kill" }));
        await waitFor(() =>
            expect(invoke).toHaveBeenCalledWith("/instances/demo/terminals", "kill", {
                generation: 2,
                terminalId: "term-9",
                version: 3,
            }),
        );
    });

    it("closes UX loops: Skill drift inspector + failedCount error, WorkspaceEnvs ok=false issues, Approval context fields, Goal ctxId Inspect Waits", async () => {
        const domains = new WebTestDomains();
        const invoke = createInvokeMock(
            {
                "/control/skills#catalog": {
                    skills: [
                        {
                            description: "Ops",
                            files: ["SKILL.md"],
                            hash: "cat-hash-1",
                            name: "ops",
                            source: "builtin:ops",
                        },
                    ],
                },
                "/control/skills#projections": {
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
                },
                "/control/skills#push": {
                    count: 0,
                    failedCount: 1,
                    results: [
                        { error: "worker offline", instance: "prod", name: "ops", ok: false },
                    ],
                },
                "/instances/workspace-envs#list": [
                    {
                        environments: [{ instance: "box-b", workspace: "/srv/b" }],
                        instance: "box-a",
                        workspace: "/srv/a",
                    },
                ],
                "/instances/workspace-envs#validate": {
                    issues: ["Target workspace /srv/b not found"],
                    ok: false,
                },
                "/instances/demo/approvals#list": [
                    {
                        id: "apr-ctx",
                        inputSummary: "rm -rf /tmp/cache",
                        originalInput: '{"command":"rm -rf /tmp/cache --verbose"}',
                        reason: "destructive shell command",
                        riskLevel: "high",
                        source: "mcp",
                        status: "pending",
                        toolName: "bash_run",
                    },
                ],
                "/instances/demo/tasks#getGoals": {
                    goals: [
                        {
                            ctxId: "ctx-goal-9",
                            goalId: "goal-9",
                            objective: "ship release",
                            status: "active",
                        },
                    ],
                },
                "/instances/demo/tasks#getWaits": {
                    waits: [{ ctxId: "ctx-goal-9", status: "waiting", waitId: "wait-9" }],
                },
            },
            {},
        );
        const headers = [
            objHeader("/control/skills", "control.skills"),
            objHeader("/instances/workspace-envs", "instances.workspaceEnvs", "collection"),
            objHeader("/instances/demo/approvals", "instance.approvals"),
            objHeader("/instances/demo/tasks", "instance.tasks"),
        ];

        const skillView = renderExplorerOverview(domains, headers, "/control/skills", invoke);
        fireEvent.click(await screen.findByTitle(/Inspect projection drift for ops on prod/i));
        expect(invoke).not.toHaveBeenCalledWith("/control/skills", "push", expect.anything());
        expect(screen.getByText("cat-hash-1")).toBeInTheDocument();
        expect(screen.getByText("local-old-9")).toBeInTheDocument();
        clickConfirmed("Push / Overwrite", "Confirm Push");
        expect(await screen.findByRole("alert")).toHaveTextContent(/worker offline/i);
        skillView.unmount();

        const wsView = renderExplorerOverview(
            domains,
            headers,
            "/instances/workspace-envs",
            invoke,
        );
        fireEvent.click(await screen.findByRole("button", { name: "Validate" }));
        expect(await screen.findByRole("alert")).toHaveTextContent(
            /Target workspace \/srv\/b not found/i,
        );
        wsView.unmount();

        const aprView = renderExplorerOverview(
            domains,
            headers,
            "/instances/demo/approvals",
            invoke,
        );
        expect(await screen.findByText("rm -rf /tmp/cache")).toBeInTheDocument();
        expect(screen.getByText(/destructive shell command/i)).toBeInTheDocument();
        expect(screen.getByText(/risk: high/i)).toBeInTheDocument();
        expect(screen.getByText(/source: mcp/i)).toBeInTheDocument();
        expect(screen.queryByLabelText("Original approval input")).not.toBeInTheDocument();
        fireEvent.click(screen.getByRole("button", { name: "Show full input" }));
        expect(screen.getByLabelText("Original approval input")).toHaveTextContent(
            '{"command":"rm -rf /tmp/cache --verbose"}',
        );
        fireEvent.click(screen.getByRole("button", { name: "Hide full input" }));
        expect(screen.queryByLabelText("Original approval input")).not.toBeInTheDocument();

        fireEvent.click(screen.getByRole("button", { name: "Approve" }));
        expect(invoke).not.toHaveBeenCalledWith("/instances/demo/approvals", "decide", {
            approvalId: "apr-ctx",
            decision: "approve",
        });
        fireEvent.click(screen.getByRole("button", { name: "Confirm Approve" }));
        await waitFor(() =>
            expect(invoke).toHaveBeenCalledWith("/instances/demo/approvals", "decide", {
                approvalId: "apr-ctx",
                decision: "approve",
            }),
        );
        aprView.unmount();

        renderExplorerOverview(domains, headers, "/instances/demo/tasks", invoke);
        fireEvent.click(await screen.findByRole("button", { name: "Inspect Waits" }));
        expect(await screen.findByText("wait-9")).toBeInTheDocument();
        expect(invoke).toHaveBeenCalledWith("/instances/demo/tasks", "getWaits", {
            ctxId: "ctx-goal-9",
        });
    });

    it("InstanceApprovalsView keeps Approve/Deny mutually exclusive and resets armed/expanded state on instance switch", async () => {
        const domains = new WebTestDomains();
        const invoke = createInvokeMock({
            "/instances/alpha/approvals#list": [
                {
                    id: "apr-1",
                    originalInput: '{"command":"alpha-cmd"}',
                    status: "pending",
                    toolName: "bash_run",
                },
            ],
            "/instances/beta/approvals#list": [
                {
                    id: "apr-1",
                    originalInput: '{"command":"beta-cmd"}',
                    status: "pending",
                    toolName: "bash_run",
                },
            ],
        });
        const headers = [
            objHeader("/instances/alpha/approvals", "instance.approvals"),
            objHeader("/instances/beta/approvals", "instance.approvals"),
        ];
        const ctxAlpha = makeExplorerContext(
            domains,
            headers,
            "/instances/alpha/approvals",
            invoke,
        );
        const ctxBeta = makeExplorerContext(domains, headers, "/instances/beta/approvals", invoke);

        const { rerenderWithDomains } = renderWithDomains(
            domains,
            <InstanceApprovalsView ctx={ctxAlpha} instance="alpha" />,
        );
        fireEvent.click(await screen.findByRole("button", { name: "Show full input" }));
        expect(screen.getByLabelText("Original approval input")).toHaveTextContent("alpha-cmd");

        // Arming Approve then Deny keeps only one armed at a time.
        fireEvent.click(screen.getByRole("button", { name: "Approve" }));
        expect(screen.getByRole("button", { name: "Confirm Approve" })).toBeInTheDocument();
        fireEvent.click(screen.getByRole("button", { name: "Deny" }));
        expect(screen.getByRole("button", { name: "Confirm Deny" })).toBeInTheDocument();
        expect(screen.queryByRole("button", { name: "Confirm Approve" })).not.toBeInTheDocument();

        // Switching instance with a colliding approval id disarms confirmation and collapses full input.
        rerenderWithDomains(<InstanceApprovalsView ctx={ctxBeta} instance="beta" />);
        await waitFor(() =>
            expect(invoke).toHaveBeenCalledWith("/instances/beta/approvals", "list", {}),
        );
        expect(screen.queryByRole("button", { name: "Confirm Deny" })).not.toBeInTheDocument();
        expect(screen.queryByLabelText("Original approval input")).not.toBeInTheDocument();
    });
});
