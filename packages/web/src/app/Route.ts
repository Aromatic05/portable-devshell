import { useEffect, useRef, useState } from "react";
import { isReverseInviteCode } from "@portable-devshell/shared";

import { confirmLeave } from "./UnsavedChanges.js";

export const webPages = [
    "overview",
    "instances",
    "terminal",
    "messages",
    "audit",
    "goals",
    "extensions",
    "explorer",
    "device",
] as const;

export type WebPage = (typeof webPages)[number];

export type WebTerminalTab = "instances" | "sessions";

export type AuditScope =
    | { kind: "all" }
    | { kind: "instance"; instance: string }
    | { kind: "context"; instance: string; ctxId: string };

export type WebRoute =
    | { page: "overview" }
    | { page: "device" }
    | { page: "extensions" }
    | { page: "extension"; id: string }
    | {
          page: "instances";
          instance?: string;
          view?: "config" | "connections";
      }
    | {
          page: "terminal";
          instance?: string;
          tab: WebTerminalTab;
          terminalId?: string;
      }
    | { page: "messages"; view: "contexts" }
    | { page: "messages"; view: "thread"; instance: string; ctxId: string }
    | { page: "audit"; view: "timeline"; scope: AuditScope }
    | {
          page: "audit";
          view: "call";
          instance: string;
          ctxId?: string;
          callId: string;
      }
    | { page: "explorer"; path?: string; space?: string }
    | { page: "goals" };

export function pageRoute(page: WebPage): WebRoute {
    switch (page) {
        case "terminal":
            return { page, tab: "sessions" };
        case "messages":
            return { page, view: "contexts" };
        case "audit":
            return { page, view: "timeline", scope: { kind: "all" } };
        default:
            return { page };
    }
}

export function readSharedInvite(
    hash: string,
): { code: string; controllerUrl: string } | undefined {
    const [path, query = ""] = hash.replace(/^#\/?/u, "").split("?", 2);
    if (path !== "connect") return undefined;
    const params = new URLSearchParams(query);
    const code = params.get("invite");
    const controllerUrl = params.get("controller");
    if (code === null || !isReverseInviteCode(code) || controllerUrl === null) return undefined;
    try {
        const url = new URL(controllerUrl);
        if (
            !/^https?:$/u.test(url.protocol) ||
            url.username ||
            url.password ||
            url.search ||
            url.hash
        )
            return undefined;
        return { code, controllerUrl };
    } catch {
        return undefined;
    }
}

export function readHashRoute(hash = window.location.hash): WebRoute {
    const [path, query = ""] = hash.replace(/^#\/?/, "").split("?", 2);
    const segments = path.split("/").filter(Boolean).map(decodeSegment);
    const [page, first, second, third, fourth] = segments;
    const searchParams = new URLSearchParams(query);
    const view = searchParams.get("view");
    const tabParam = searchParams.get("tab");
    if (page === "extensions" && first !== undefined) {
        return { page: "extension", id: first };
    }
    if (page === "explorer") {
        const targetPath = searchParams.get("path") ?? undefined;
        const space = searchParams.get("space") ?? undefined;
        return {
            page,
            ...(targetPath ? { path: targetPath } : {}),
            ...(space ? { space } : {}),
        };
    }
    if (page === "instances") {
        return {
            page,
            ...(first === undefined ? {} : { instance: first }),
            ...(view === "config" || view === "connections" ? { view } : {}),
        };
    }
    if (page === "terminal") {
        if (first !== undefined && second === "sessions" && third !== undefined) {
            return {
                page,
                instance: first,
                tab: "sessions",
                terminalId: third,
            };
        }
        const tab: WebTerminalTab = tabParam === "instances" ? "instances" : "sessions";
        return {
            page,
            ...(first === undefined ? {} : { instance: first }),
            tab,
        };
    }
    if (page === "messages") {
        return first !== undefined && second !== undefined
            ? { page, view: "thread", instance: first, ctxId: second }
            : pageRoute(page);
    }
    if (page === "audit") {
        if (first === "context" && second !== undefined && third !== undefined) {
            if (segments[4] === "call" && segments[5] !== undefined) {
                return {
                    page,
                    view: "call",
                    instance: second,
                    ctxId: third,
                    callId: segments[5],
                };
            }
            return {
                page,
                view: "timeline",
                scope: { kind: "context", instance: second, ctxId: third },
            };
        }
        if (first === "instance" && second !== undefined) {
            if (third === "call" && fourth !== undefined) {
                return { page, view: "call", instance: second, callId: fourth };
            }
            return {
                page,
                view: "timeline",
                scope: { kind: "instance", instance: second },
            };
        }
        return pageRoute(page);
    }
    return webPages.includes(page as WebPage) &&
        page !== "terminal" &&
        page !== "messages" &&
        page !== "audit"
        ? pageRoute(page as Exclude<WebPage, "terminal" | "messages" | "audit">)
        : pageRoute("overview");
}

export function webRouteHref(route: WebRoute): string {
    switch (route.page) {
        case "extension":
            return `#/extensions/${encodeSegment(route.id)}`;
        case "explorer": {
            const params = new URLSearchParams();
            if (route.space) params.set("space", route.space);
            if (route.path) params.set("path", route.path);
            const qs = params.toString();
            return qs ? `#/explorer?${qs}` : "#/explorer";
        }
        case "instances": {
            const base =
                route.instance === undefined
                    ? "#/instances"
                    : `#/instances/${encodeSegment(route.instance)}`;
            return route.view === undefined ? base : `${base}?view=${route.view}`;
        }
        case "terminal": {
            if (
                route.tab === "sessions" &&
                route.instance !== undefined &&
                route.terminalId !== undefined
            ) {
                return `#/terminal/${encodeSegment(route.instance)}/sessions/${encodeSegment(route.terminalId)}`;
            }
            const base =
                route.instance === undefined
                    ? "#/terminal"
                    : `#/terminal/${encodeSegment(route.instance)}`;
            return route.tab === "instances" ? `${base}?tab=instances` : base;
        }
        case "messages":
            return route.view === "contexts"
                ? "#/messages"
                : `#/messages/${encodeSegment(route.instance)}/${encodeSegment(route.ctxId)}`;
        case "audit": {
            if (route.view === "call") {
                return route.ctxId === undefined
                    ? `#/audit/instance/${encodeSegment(route.instance)}/call/${encodeSegment(route.callId)}`
                    : `#/audit/context/${encodeSegment(route.instance)}/${encodeSegment(route.ctxId)}/call/${encodeSegment(route.callId)}`;
            }
            if (route.scope.kind === "instance") {
                return `#/audit/instance/${encodeSegment(route.scope.instance)}`;
            }
            if (route.scope.kind === "context") {
                return `#/audit/context/${encodeSegment(route.scope.instance)}/${encodeSegment(route.scope.ctxId)}`;
            }
            return "#/audit";
        }
        default:
            return `#/${route.page}`;
    }
}

export function useHashRoute(): [WebRoute, (route: WebRoute) => boolean] {
    const [route, setRoute] = useState(readHashRoute);
    const acceptedHash = useRef(window.location.hash);

    useEffect(() => {
        const update = () => {
            const hash = window.location.hash;
            if (hash === acceptedHash.current) return;
            if (!confirmLeave()) {
                window.history.replaceState(
                    window.history.state,
                    "",
                    acceptedHash.current || window.location.pathname + window.location.search,
                );
                return;
            }
            acceptedHash.current = hash;
            setRoute(readHashRoute(hash));
        };
        window.addEventListener("hashchange", update, true);
        window.addEventListener("popstate", update, true);
        return () => {
            window.removeEventListener("hashchange", update, true);
            window.removeEventListener("popstate", update, true);
        };
    }, []);

    return [
        route,
        (nextRoute) => {
            const hash = webRouteHref(nextRoute);
            if (hash === acceptedHash.current) return true;
            if (!confirmLeave()) return false;
            window.location.hash = hash;
            acceptedHash.current = window.location.hash;
            setRoute(nextRoute);
            return true;
        },
    ];
}

function encodeSegment(value: string): string {
    return encodeURIComponent(value);
}

function decodeSegment(value: string): string {
    try {
        return decodeURIComponent(value);
    } catch {
        return value;
    }
}
