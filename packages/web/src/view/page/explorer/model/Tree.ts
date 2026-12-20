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
    const inst = [...instances]
        .sort((a, b) => a.name.localeCompare(b.name))
        .map(({ name }): ExplorerSpaceOption => ({
            as: `instance:${name}`,
            id: `instance:${name}`,
            kind: "instance",
            label: `instance:${name}`,
        }));
    const ctxs = [...contexts]
        .sort((a, b) => a.ctxId.localeCompare(b.ctxId))
        .map(({ ctxId }): ExplorerSpaceOption => ({
            as: `ctx:${ctxId}`,
            id: `ctx:${ctxId}`,
            kind: "context",
            label: `ctx:${ctxId}`,
        }));
    return [ROOT_EXPLORER_SPACE, ...inst, ...ctxs];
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

export function isStreamOrLogHeader(header?: TreeObjectHeader): boolean {
    return header?.kind === "stream" || header?.definitionId === "instance.logs";
}

function matchesSelf(node: ExplorerTreeNode, query: string, filter: ExplorerFilter): boolean {
    if (filter === "issues" && node.header?.status !== "error") return false;
    if (filter === "streams" && !isStreamOrLogHeader(node.header)) return false;
    if (!query) return node.header !== undefined;
    const h = node.header;
    return (
        node.path.toLowerCase().includes(query) ||
        (h?.definitionId.toLowerCase().includes(query) ?? false) ||
        (h?.extensionId?.toLowerCase().includes(query) ?? false) ||
        (h?.status.toLowerCase().includes(query) ?? false) ||
        (h?.uuid.toLowerCase().includes(query) ?? false)
    );
}

export function filterExplorerTree(
    root: ExplorerTreeNode,
    rawQuery: string,
    filter: ExplorerFilter,
): ExplorerTreeNode {
    const query = rawQuery.trim().toLowerCase();
    if (!query && filter === "all") return root;
    const prune = (node: ExplorerTreeNode): ExplorerTreeNode | undefined => {
        const children = node.children
            .map(prune)
            .filter((c): c is ExplorerTreeNode => c !== undefined);
        if (children.length === 0 && !matchesSelf(node, query, filter)) return undefined;
        return { ...node, children };
    };
    return prune(root) ?? { ...root, children: [] };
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

export function isSubsidiaryNode(node: ExplorerTreeNode): boolean {
    if (node.children.length > 0 || !node.header) return false;
    if (node.header.definitionId === "instance.logs") return true;
    return node.header.kind === "stream" && (node.name === "events" || node.name === "logs");
}

export function attachedStreamPath(root: ExplorerTreeNode, path: string): string | undefined {
    for (const suffix of ["/events", "/logs"]) {
        const candidate = findExplorerNode(root, `${path}${suffix}`);
        if (candidate?.header?.kind === "stream") return candidate.path;
    }
    return undefined;
}

export function attachedLogsPath(root: ExplorerTreeNode, path: string): string | undefined {
    const candidate = findExplorerNode(root, `${path}/logs`);
    return candidate?.header?.definitionId === "instance.logs" ? candidate.path : undefined;
}

export function parentInstanceLogsPath(root: ExplorerTreeNode, path: string): string | undefined {
    const match = /^\/instances\/([^/]+)\/([^/]+)$/u.exec(path);
    if (!match || match[2] === "logs") return undefined;
    return attachedLogsPath(root, `/instances/${match[1]}`);
}

export function collectExplorerPaths(root: ExplorerTreeNode | undefined): readonly string[] {
    if (!root) return [];
    const out: string[] = [];
    const walk = (node: ExplorerTreeNode) => {
        if (node.header && !isSubsidiaryNode(node)) out.push(node.path);
        for (const child of node.children) walk(child);
    };
    walk(root);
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
        if (h && !isSubsidiaryNode(node) && !seen.has(node.path)) {
            const p = node.path;
            const isDirectControl = p === `/extensions/${extId}`;
            const isChildControl = p.startsWith(`/extensions/${extId}/`);
            const instMatch = /^\/instances\/([^/]+)\/([^/]+)$/u.exec(p);
            const ownedByHeader = h.extensionId === extId;
            if (
                ownedByHeader ||
                isDirectControl ||
                isChildControl ||
                (instMatch && instMatch[2] === extId)
            ) {
                seen.add(p);
                if (instMatch) {
                    found.push({
                        label: `${instMatch[1]} / ${instMatch[2]}`,
                        path: p,
                        scope: "Instance",
                        status: h.status,
                    });
                } else {
                    found.push({
                        label: isDirectControl ? extId : node.name,
                        path: p,
                        scope: "Control",
                        status: h.status,
                    });
                }
            }
        }
        for (const child of node.children) walk(child);
    };
    walk(root);
    return found.sort((a, b) => {
        if (a.scope !== b.scope) return a.scope === "Control" ? -1 : 1;
        return a.path.localeCompare(b.path);
    });
}
