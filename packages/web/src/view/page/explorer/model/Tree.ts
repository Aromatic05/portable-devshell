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
    artifacts: 7,
    debug: 8,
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
    const ctxs = contexts
        .filter(({ ctxId }) => !ctxId.startsWith("stateless-"))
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
        let streamCount = node.header?.kind === "stream" ? 1 : 0;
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

function matchesSelf(node: ExplorerTreeNode, query: string, filter: ExplorerFilter): boolean {
    if (filter === "issues" && node.header?.status !== "error") return false;
    if (filter === "streams" && node.header?.kind !== "stream") return false;
    if (!query) return node.header !== undefined;
    const h = node.header;
    return (
        node.path.toLowerCase().includes(query) ||
        (h?.definitionId.toLowerCase().includes(query) ?? false) ||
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
    const inst = /^\/instances\/([^/]+)$/u.exec(path);
    if (inst) candidates.push({ label: "Config", path: `/config/instances/${inst[1]}` });
    const cfgInst = /^\/config\/instances\/([^/]+)$/u.exec(path);
    if (cfgInst) candidates.push({ label: "Runtime", path: `/instances/${cfgInst[1]}` });
    const ext = /^\/extensions\/([^/]+)$/u.exec(path);
    if (ext) candidates.push({ label: "Config", path: `/config/extensions/${ext[1]}` });
    const cfgExt = /^\/config\/extensions\/([^/]+)$/u.exec(path);
    if (cfgExt) candidates.push({ label: "Extension", path: `/extensions/${cfgExt[1]}` });
    return candidates.filter((c) => findExplorerNode(root, c.path)?.header !== undefined);
}

export function isSubsidiaryStreamNode(node: ExplorerTreeNode): boolean {
    return (
        node.header?.kind === "stream" &&
        (node.name === "events" || node.name === "logs") &&
        node.children.length === 0
    );
}

export function isInternalStatelessContextNode(node: ExplorerTreeNode): boolean {
    return /^\/contexts\/stateless-/u.test(node.path);
}

export function attachedStreamPath(root: ExplorerTreeNode, path: string): string | undefined {
    for (const suffix of ["/logs", "/events"]) {
        const candidate = findExplorerNode(root, `${path}${suffix}`);
        if (candidate?.header?.kind === "stream") return candidate.path;
    }
    return undefined;
}

export function attachedConfigPath(root: ExplorerTreeNode, path: string): string | undefined {
    const inst = /^\/instances\/([^/]+)$/u.exec(path);
    if (inst) {
        const candidate = `/config/instances/${inst[1]}`;
        return findExplorerNode(root, candidate)?.header ? candidate : undefined;
    }
    const ext = /^\/extensions\/([^/]+)$/u.exec(path);
    if (ext) {
        const candidate = `/config/extensions/${ext[1]}`;
        return findExplorerNode(root, candidate)?.header ? candidate : undefined;
    }
    return undefined;
}
