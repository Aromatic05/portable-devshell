import { render } from "@testing-library/react";
import { asInstanceName, type ToolCallRecord } from "@portable-devshell/shared";
import type { WebRoute } from "../../src/app/Route.js";
import { Audit } from "../../src/view/page/activity/audit/Page.js";
import { WebStore } from "../../src/state/Store.js";
import { WebTestDomains, withWebDomains } from "./DomainHarness.js";

export function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<T>((yes, no) => {
        resolve = yes;
        reject = no;
    });
    return { promise, resolve, reject };
}

export function auditElement(
    domains: WebTestDomains,
    route: Extract<WebRoute, { page: "audit" }> = {
        page: "audit",
        view: "timeline",
        scope: { kind: "all" },
    },
    store: WebStore = new WebStore(domains.domains),
) {
    return withWebDomains(
        domains,
        <Audit navigate={() => undefined} route={route} store={store} />,
    );
}

export function renderAuditRoute(
    domains: WebTestDomains,
    route: Extract<WebRoute, { page: "audit" }> = {
        page: "audit",
        view: "timeline",
        scope: { kind: "all" },
    },
    store: WebStore = new WebStore(domains.domains),
) {
    return render(auditElement(domains, route, store));
}

export function configView() {
    return {
        control: {},
        mcp: {},
        web: {},
        restartControlRequired: false,
        instances: ["alpha", "beta"].map((name) => ({
            name,
            provider: "local",
            enabled: true,
            logs: { retentionDays: name === "alpha" ? 7 : 14 },
            workspace: { enabled: true },
        })),
    };
}

export const auditCall = {
    callId: "same-call",
    ctxId: "old-context",
    instance: asInstanceName("alpha"),
    source: "mcp" as const,
    toolName: "bash_run",
    status: "running" as const,
    startedAt: "2026-10-20T01:00:00Z",
    workspace: "/project/alpha",
    input: { command: "deploy" },
    inputSummary: '{"command":"deploy"}',
} satisfies ToolCallRecord;

export function setupAudit() {
    const domains = new WebTestDomains();
    domains.setInstances([{ name: "alpha", mcpEnabled: true }]);
    domains.setToolCalls("alpha", [auditCall]);
    domains.setApprovals("alpha", [
        {
            approvalId: "approval-alpha",
            callId: auditCall.callId,
            instance: asInstanceName("alpha"),
            toolName: "bash_run",
            reason: "Review deploy",
            inputSummary: '{"command":"deploy"}',
            ctxId: "old-context",
            status: "pending",
            source: "mcp",
            riskLevel: "high",
            createdAt: "2026-10-20T01:00:00Z",
            expiresAt: "2099-01-01T00:00:00Z",
        },
    ]);
    const store = new WebStore(domains.domains);
    const view = withWebDomains(
        domains,
        <Audit
            navigate={() => undefined}
            route={{
                page: "audit",
                view: "timeline",
                scope: {
                    kind: "context",
                    instance: "alpha",
                    ctxId: "old-context",
                },
            }}
            store={store}
        />,
    );
    return { domains, store, view, ...render(view) };
}
