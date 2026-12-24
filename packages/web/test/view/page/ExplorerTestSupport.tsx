import { fireEvent, render, screen, within } from "@testing-library/react";
import type { ReactElement } from "react";
import { vi } from "vitest";
import type {
    JsonValue,
    ObjectClient,
    ObjectHeader,
    VisibleObjectSummary,
} from "@portable-devshell/shared";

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

export function objHeader(
    path: string,
    definitionId: string,
    kind: ObjectHeader["kind"] = "state",
    extra: Partial<ObjectHeader> = {},
): ObjectHeader {
    return {
        definitionId,
        kind,
        path,
        revision: 1,
        status: "active",
        uuid: path.replace(/[^a-z0-9]+/giu, "-"),
        ...extra,
    };
}

export function makeExplorerContext(
    domains: WebTestDomains,
    headers: Parameters<typeof buildExplorerTree>[0],
    targetPath: string,
    invoke: ExplorerNodeContext["invoke"] = vi.fn(async () => ({ ok: true })),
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
        navigateRoute: vi.fn(),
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

export function renderWithDomains(domains: WebTestDomains, element: ReactElement) {
    const view = render(<WebDomainProvider domains={domains.domains}>{element}</WebDomainProvider>);
    return {
        ...view,
        rerenderWithDomains: (next: ReactElement) =>
            view.rerender(<WebDomainProvider domains={domains.domains}>{next}</WebDomainProvider>),
    };
}

export function renderExplorerOverview(
    domains: WebTestDomains,
    headers: Parameters<typeof buildExplorerTree>[0],
    targetPath: string,
    invoke: ExplorerNodeContext["invoke"] = vi.fn(async () => ({ ok: true })),
    options?: { methods?: readonly string[]; stateSnapshot?: JsonValue },
) {
    const ctx = makeExplorerContext(domains, headers, targetPath, invoke, options);
    const view = renderWithDomains(domains, resolveExplorerOverviewRenderer(ctx.node)(ctx));
    return { ctx, ...view };
}

export type InvokeRouteValue =
    | JsonValue
    | ((path: string, method: string, input?: JsonValue) => JsonValue | Promise<JsonValue>);

export function createInvokeMock(
    routes: Record<string, InvokeRouteValue>,
    fallback: InvokeRouteValue = { ok: true },
) {
    return vi.fn(async (path: string, method: string, input?: JsonValue) => {
        const key = `${path}#${method}`;
        const hit = key in routes ? routes[key] : method in routes ? routes[method] : fallback;
        return typeof hit === "function" ? await hit(path, method, input) : (hit as JsonValue);
    });
}

export function createMockObjectClient(
    objects: ObjectHeader[],
    options?: {
        describeMethods?: VisibleObjectSummary["methods"];
        describePath?: string;
        invoke?: ObjectClient["invoke"];
        revision?: number;
        subscribe?: ObjectClient["subscribe"];
    },
): ObjectClient {
    const first = objects[0];
    const targetPath = options?.describePath ?? first?.path ?? "/";
    const defId = first?.definitionId ?? "control";
    return {
        describe: vi.fn(async () => ({
            definition: { id: defId, kind: "control", scope: "control" },
            handle: {
                definitionId: defId,
                kind: "control",
                objectId: targetPath,
                path: targetPath,
                uuid: first?.uuid ?? "u",
            },
            methods: options?.describeMethods ?? [],
        })),
        invoke: options?.invoke ?? vi.fn(async () => null),
        list: vi.fn(async () => ({ objects, revision: options?.revision ?? 1 })),
        subscribe:
            options?.subscribe ??
            vi.fn(async () => {
                throw new Error("no stream in unit test");
            }),
    };
}

export function clickConfirmed(action: string, confirm = `Confirm ${action}`, scope?: HTMLElement) {
    const q = scope ? within(scope) : screen;
    fireEvent.click(q.getByRole("button", { name: action }));
    fireEvent.click(q.getByRole("button", { name: confirm }));
}
