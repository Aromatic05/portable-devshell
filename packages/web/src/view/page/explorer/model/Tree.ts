import type { TreeObjectHeader } from "@portable-devshell/shared";

export type ExplorerFilter = "all" | "issues" | "streams";

export interface ExplorerSpaceOption {
    readonly as?: string;
    readonly id: string;
    readonly kind: "context" | "instance" | "root";
    readonly label: string;
}

export interface ExplorerTreeNode {
    readonly children: readonly ExplorerTreeNode[];
    readonly errorCount: number;
    readonly header?: TreeObjectHeader;
    readonly name: string;
    readonly path: string;
    readonly streamCount: number;
    readonly totalCount: number;
}

export interface MountedExtensionCapability {
    readonly label: string;
    readonly path: string;
    readonly scope: "Control" | "Instance";
    readonly status: string;
}

export const ROOT_EXPLORER_SPACE: ExplorerSpaceOption = Object.freeze({
    id: "root",
    kind: "root",
    label: "root",
});

const ROOT_PARTITION_ORDER: Readonly<Record<string, number>> = {
    control: 1,
    instances: 2,
    config: 3,
    extensions: 4,
    network: 5,
    contexts: 6,
    debug: 7,
};

function compareTreeNodes(parentPath: string, a: MutableNode, b: MutableNode): number {
    if (parentPath === "/") {
        const oa = ROOT_PARTITION_ORDER[a.name] ?? 99;
        const ob = ROOT_PARTITION_ORDER[b.name] ?? 99;
        if (oa !== ob) return oa - ob;
    }
    return a.name.localeCompare(b.name);
}

export function buildExplorerSpaces(
    instances: readonly { readonly name: string }[],
    contexts: readonly { readonly ctxId: string }[],
): readonly ExplorerSpaceOption[] {
    const mk = (
        kind: "context" | "instance",
        prefix: string,
        ids: string[],
    ): ExplorerSpaceOption[] =>
        ids
            .sort((a, b) => a.localeCompare(b))
            .map((id) => {
                const key = `${prefix}:${id}`;
                return { as: key, id: key, kind, label: key };
            });
    return [
        ROOT_EXPLORER_SPACE,
        ...mk(
            "instance",
            "instance",
            instances.map((i) => i.name),
        ),
        ...mk(
            "context",
            "ctx",
            contexts.map((c) => c.ctxId),
        ),
    ];
}

interface MutableNode {
    children: Map<string, MutableNode>;
    header?: TreeObjectHeader;
    name: string;
    path: string;
}

export function buildExplorerTree(
    headers: readonly TreeObjectHeader[],
    rootLabel = "root",
): ExplorerTreeNode {
    const root: MutableNode = { children: new Map(), name: rootLabel, path: "/" };
    for (const header of headers) {
        const segments = header.path.split("/").filter(Boolean);
        let cursor = root;
        let currentPath = "";
        for (const segment of segments) {
            currentPath += `/${segment}`;
            let child = cursor.children.get(segment);
            if (!child) {
                child = { children: new Map(), name: segment, path: currentPath };
                cursor.children.set(segment, child);
            }
            cursor = child;
        }
        cursor.header = header;
    }
    const freeze = (node: MutableNode): ExplorerTreeNode => {
        const children = [...node.children.values()]
            .sort((a, b) => compareTreeNodes(node.path, a, b))
            .map(freeze);
        let errorCount = node.header?.status === "error" ? 1 : 0;
        let streamCount = isStreamOrLogHeader(node.header) ? 1 : 0;
        let totalCount = node.header ? 1 : 0;
        for (const child of children) {
            errorCount += child.errorCount;
            streamCount += child.streamCount;
            totalCount += child.totalCount;
        }
        return {
            children,
            errorCount,
            ...(node.header === undefined ? {} : { header: node.header }),
            name: node.name,
            path: node.path,
            streamCount,
            totalCount,
        };
    };
    return freeze(root);
}

export const isStreamOrLogHeader = (h?: TreeObjectHeader) =>
    h?.kind === "stream" || h?.definitionId === "instance.logs";

export const isLiveIssueStatus = (status?: string) =>
    status === "error" || status === "degraded" || status === "failed";

export const EXPLORER_PARTITION_META: Readonly<Record<string, string>> = {
    "/config": "Configuration|Controller, instance, extension, network, and web settings",
    "/config/control": "Control Configuration|Core controller daemon settings and runtime defaults",
    "/config/extensions":
        "Extension Configuration|Extension enablement, trust policy, and registry config",
    "/config/instances":
        "Instance Configuration|Per-instance workspace, security, and tool configuration",
    "/config/mcp": "MCP Configuration|MCP server connections and client settings",
    "/config/network":
        "Network Configuration|Reverse tunnel, direct transport, and peer networking",
    "/config/web": "Web Configuration|Web UI listener, CORS, and session settings",
    "/contexts": "Contexts|Persistent workspaces and multi-turn execution contexts",
    "/control":
        "Control|Controller health overview, server lifecycle, auth, skills, tool calls, and secrets",
    "/control/auth":
        "Authentication & Sessions|Access tokens, OAuth approvals, web sessions, and mobile pairing",
    "/control/overview": "System Overview|Live system summary, instance status, and active alerts",
    "/control/secret": "Secret Vault|Encrypted secret vault and credential bindings",
    "/control/server": "Control Server|Control daemon status, memory usage, restart, and shutdown",
    "/control/skills": "Skills|Reusable skill catalog and per-instance projection status",
    "/control/toolcalls":
        "Tool Calls|Cross-instance tool call history, failure summaries, and traces",
    "/debug": "Diagnostics|Runtime memory diagnostics, audit trail, leases, and projections",
    "/debug/audit": "Audit Stream|Security and tool-call audit log stream",
    "/debug/leases": "Capability Leases|Active capability and MCP App revocation leases",
    "/debug/patches": "Runtime Patches|Loaded runtime hot-patches",
    "/debug/projection": "Object Projection|Object graph projection state and sync diagnostics",
    "/debug/runtime": "Runtime Metrics|Process PID, uptime, and V8/RSS memory breakdown",
    "/extensions": "Extensions|Installed extensions, versions, reload, and enable/disable controls",
    "/extensions/access":
        "Access Tunnels|Managed remote access tunnels (Cloudflare, FRP, SSH reverse) and public endpoints",
    "/extensions/artifact":
        "Artifacts & Shares|Shared files, artifact transfers, and on-demand download links",
    "/instances": "Instances|Managed worker instances, terminals, and process lifecycle",
    "/instances/workspace-envs":
        "Workspace Envs|Reusable workspace environment presets, validation, and instance bindings",
    "/network": "Network|Reverse invites, peer nodes, and direct transport endpoints",
    "/network/direct": "Direct Transport|Direct transport listener, port, and SPKI fingerprint",
    "/network/peers": "Peers|Registered peer nodes and mesh connectivity",
    "/network/reverse": "Reverse Invites|Reverse tunnel invite codes and remote worker onboarding",
};

function matchesSelf(
    node: ExplorerTreeNode,
    query: string,
    filter: ExplorerFilter,
    nodeStatuses?: ReadonlyMap<string, string>,
): boolean {
    const h = node.header;
    const liveStatus = nodeStatuses?.get(node.path);
    const isIssue = h?.status === "error" || isLiveIssueStatus(liveStatus);
    if (filter === "issues" && !isIssue) return false;
    if (filter === "streams" && !isStreamOrLogHeader(h)) return false;
    if (!query) return h !== undefined || isIssue;
    return [
        node.path,
        h?.definitionId,
        h?.extensionId,
        h?.status,
        h?.uuid,
        liveStatus,
        EXPLORER_PARTITION_META[node.path],
    ].some((s) => s?.toLowerCase().includes(query));
}

export function countTreeIssues(
    root: ExplorerTreeNode,
    nodeStatuses?: ReadonlyMap<string, string>,
): number {
    let count = 0;
    const walk = (node: ExplorerTreeNode) => {
        if (node.header?.status === "error" || isLiveIssueStatus(nodeStatuses?.get(node.path))) {
            count += 1;
        }
        for (const child of node.children) walk(child);
    };
    walk(root);
    return count;
}

export function filterExplorerTree(
    root: ExplorerTreeNode,
    rawQuery: string,
    filter: ExplorerFilter,
    nodeStatuses?: ReadonlyMap<string, string>,
): ExplorerTreeNode {
    const query = rawQuery.trim().toLowerCase();
    if (!query && filter === "all") return root;
    const prune = (node: ExplorerTreeNode): ExplorerTreeNode | undefined => {
        const children = node.children
            .map(prune)
            .filter((c): c is ExplorerTreeNode => c !== undefined);
        if (children.length === 0 && !matchesSelf(node, query, filter, nodeStatuses))
            return undefined;
        return { ...node, children };
    };
    return prune(root) ?? { ...root, children: [] };
}

function matchesDirect(
    node: ExplorerTreeNode,
    query: string,
    nodeStatuses?: ReadonlyMap<string, string>,
): boolean {
    const h = node.header;
    const liveStatus = nodeStatuses?.get(node.path);
    return [node.path, h?.definitionId, h?.extensionId, h?.status, h?.uuid, liveStatus].some((s) =>
        s?.toLowerCase().includes(query),
    );
}

export function findFirstMatchingPath(
    root: ExplorerTreeNode,
    rawQuery: string,
    filter: ExplorerFilter,
    nodeStatuses?: ReadonlyMap<string, string>,
): string | undefined {
    const query = rawQuery.trim().toLowerCase();
    if (!query && filter === "all") return undefined;
    let firstDirect: string | undefined;
    let firstMetaLeaf: string | undefined;
    let firstAny: string | undefined;
    const walk = (node: ExplorerTreeNode): boolean => {
        let childMatched = false;
        for (const child of node.children) {
            if (walk(child)) childMatched = true;
        }
        const selfMatched = node.path !== "/" && matchesSelf(node, query, filter, nodeStatuses);
        if (selfMatched) {
            if (firstAny === undefined) firstAny = node.path;
            if (!query || matchesDirect(node, query, nodeStatuses)) {
                if (firstDirect === undefined) firstDirect = node.path;
            } else if (!childMatched && firstMetaLeaf === undefined) {
                firstMetaLeaf = node.path;
            }
        }
        return selfMatched || childMatched;
    };
    walk(root);
    return firstDirect ?? firstMetaLeaf ?? firstAny;
}

export function collectExpandablePaths(
    root: ExplorerTreeNode,
    foldSubsidiary = true,
): readonly string[] {
    const out: string[] = [];
    const walk = (node: ExplorerTreeNode) => {
        const visible = foldSubsidiary
            ? node.children.filter((c) => !isSubsidiaryNode(c))
            : node.children;
        if (visible.length > 0) {
            out.push(node.path);
            for (const child of visible) walk(child);
        }
    };
    walk(root);
    return out;
}

export function findExplorerNode(
    root: ExplorerTreeNode,
    path: string,
): ExplorerTreeNode | undefined {
    if (root.path === path) return root;
    for (const child of root.children) {
        if (path === child.path || path.startsWith(`${child.path}/`)) {
            const found = findExplorerNode(child, path);
            if (found) return found;
        }
    }
    return undefined;
}

export function relatedExplorerPaths(
    root: ExplorerTreeNode,
    path: string,
): readonly { readonly label: string; readonly path: string }[] {
    const candidates: { readonly label: string; readonly path: string }[] = [];
    const cfgInst = /^\/config\/instances\/([^/]+)$/u.exec(path);
    if (cfgInst) candidates.push({ label: "Instance", path: `/instances/${cfgInst[1]}` });
    const ext = /^\/extensions\/([^/]+)$/u.exec(path);
    if (ext) {
        candidates.push({ label: "Config", path: `/config/extensions/${ext[1]}` });
        if (
            !findExplorerNode(root, `/config/extensions/${ext[1]}`)?.header &&
            findExplorerNode(root, `/config/${ext[1]}`)?.header
        ) {
            candidates.push({ label: "Config", path: `/config/${ext[1]}` });
        }
    }
    const cfgExt = /^\/config\/extensions\/([^/]+)$/u.exec(path);
    if (cfgExt) candidates.push({ label: "Extension", path: `/extensions/${cfgExt[1]}` });
    return candidates.filter((c) => {
        const target = findExplorerNode(root, c.path);
        return (
            target !== undefined &&
            (target.header !== undefined || /^\/extensions\/[^/]+$/u.test(c.path))
        );
    });
}

export const isSubsidiaryNode = (node: ExplorerTreeNode) =>
    node.children.length === 0 &&
    Boolean(node.header) &&
    (node.header!.definitionId === "instance.logs" ||
        (node.header!.kind === "stream" && (node.name === "events" || node.name === "logs")));

export const attachedStreamPath = (root: ExplorerTreeNode, path: string) =>
    ["/events", "/logs"]
        .map((s) => findExplorerNode(root, `${path}${s}`))
        .find((c) => c?.header?.kind === "stream")?.path;

export const attachedLogsPath = (root: ExplorerTreeNode, path: string) => {
    const c = findExplorerNode(root, `${path}/logs`);
    return c?.header?.definitionId === "instance.logs" ? c.path : undefined;
};

export const parentInstanceLogsPath = (root: ExplorerTreeNode, path: string) => {
    const m = /^\/instances\/([^/]+)\/([^/]+)$/u.exec(path);
    return m && m[2] !== "logs" ? attachedLogsPath(root, `/instances/${m[1]}`) : undefined;
};

export function collectExplorerPaths(root: ExplorerTreeNode | undefined): readonly string[] {
    const out: string[] = [];
    const walk = (node: ExplorerTreeNode) => {
        if (node.header && !isSubsidiaryNode(node)) out.push(node.path);
        for (const child of node.children) walk(child);
    };
    if (root) walk(root);
    return out;
}

export function findMountedExtensionCapabilities(
    root: ExplorerTreeNode | undefined,
    extId: string,
): readonly MountedExtensionCapability[] {
    if (!root) return [];
    const found: MountedExtensionCapability[] = [];
    const seen = new Set<string>();
    const walk = (node: ExplorerTreeNode) => {
        const h = node.header;
        const p = node.path;
        if (h && !isSubsidiaryNode(node) && !seen.has(p)) {
            const instMatch = /^\/instances\/([^/]+)\/([^/]+)$/u.exec(p);
            const isDirect = p === `/extensions/${extId}`;
            if (
                h.extensionId === extId ||
                isDirect ||
                p.startsWith(`/extensions/${extId}/`) ||
                instMatch?.[2] === extId
            ) {
                seen.add(p);
                found.push({
                    label: instMatch
                        ? `${instMatch[1]} / ${instMatch[2]}`
                        : isDirect
                          ? extId
                          : node.name,
                    path: p,
                    scope: instMatch ? "Instance" : "Control",
                    status: h.status,
                });
            }
        }
        for (const child of node.children) walk(child);
    };
    walk(root);
    return found.sort((a, b) =>
        a.scope !== b.scope ? (a.scope === "Control" ? -1 : 1) : a.path.localeCompare(b.path),
    );
}
