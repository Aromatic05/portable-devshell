import { useEffect, useRef, useState } from "react";
import type { TreeNodeKind } from "@portable-devshell/shared";

import { collectExpandablePaths, isSubsidiaryNode, type ExplorerTreeNode } from "../model/Tree.js";
import { ChevronIcon } from "./Primitives.js";

const STROKE = { fill: "none", stroke: "currentColor", strokeWidth: "1.8" } as const;
const NODE_ICONS = {
    capability: [
        "muted",
        <path d="M12 3.5 19.5 7.8v8.4L12 20.5l-7.5-4.3V7.8L12 3.5Z" {...STROKE} />,
    ],
    collection: [
        "muted",
        <>
            {[5, 10.5, 16].map((y) => (
                <rect height="4" key={y} rx="1" width="16" x="4" y={y} />
            ))}
        </>,
    ],
    folder: [
        "folder",
        <path d="M3 6.5A2.5 2.5 0 0 1 5.5 4h4l2 2h7A2.5 2.5 0 0 1 21 8.5v9A2.5 2.5 0 0 1 18.5 20h-13A2.5 2.5 0 0 1 3 17.5v-11Z" />,
    ],
    state: [
        "state",
        <>
            <ellipse cx="12" cy="6.5" rx="7" ry="2.8" {...STROKE} />
            <path
                d="M5 6.5v11c0 1.55 3.13 2.8 7 2.8s7-1.25 7-2.8v-11M5 12c0 1.55 3.13 2.8 7 2.8s7-1.25 7-2.8"
                {...STROKE}
            />
        </>,
    ],
    stream: [
        "stream",
        <path
            d="M4 12h3l2.2-5 3.6 10 2.2-5H20"
            {...STROKE}
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth="2"
        />,
    ],
} as const;

function NodeIcon({ isFolder, kind }: { isFolder: boolean; kind?: TreeNodeKind }) {
    const key = isFolder && !kind ? "folder" : kind && kind in NODE_ICONS ? kind : "capability";
    const [cls, body] = NODE_ICONS[key];
    return (
        <svg aria-hidden="true" className={`explorer-icon ${cls}`} viewBox="0 0 24 24">
            {body}
        </svg>
    );
}

const LIVE_DOT: Readonly<Record<string, string>> = {
    degraded: "degraded",
    disabled: "disabled",
    error: "error",
    failed: "error",
    ready: "active",
    starting: "degraded",
    stopped: "disabled",
};

interface TreeShared {
    readonly expanded: ReadonlySet<string>;
    readonly foldSubsidiaryStreams: boolean;
    readonly forceExpand: boolean;
    readonly nodeStatuses?: ReadonlyMap<string, string>;
    onMoveFocus(current: HTMLElement, delta: "end" | "home" | -1 | 1): void;
    onSelect(path: string): void;
    onToggle(path: string): void;
    readonly selectedPath?: string;
}

export function ExplorerTree(p: {
    expandCommand?: { readonly action: "collapse" | "expand"; readonly seq: number };
    foldSubsidiaryStreams?: boolean;
    forceExpand: boolean;
    nodeStatuses?: ReadonlyMap<string, string>;
    onSelect(path: string): void;
    root: ExplorerTreeNode;
    selectedPath?: string;
}) {
    const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set(["/"]));
    const listRef = useRef<HTMLUListElement>(null);
    const didInitExpandRef = useRef(false);
    const foldSubsidiaryStreams = p.foldSubsidiaryStreams ?? true;

    useEffect(() => {
        if (p.root.children.length === 0) {
            didInitExpandRef.current = false;
            return;
        }
        if (didInitExpandRef.current) return;
        didInitExpandRef.current = true;
        setExpanded((prev) => new Set([...prev, "/", ...p.root.children.map((c) => c.path)]));
    }, [p.root.children]);

    useEffect(() => {
        if (!p.expandCommand) return;
        setExpanded(
            p.expandCommand.action === "expand"
                ? new Set(["/", ...collectExpandablePaths(p.root, foldSubsidiaryStreams)])
                : new Set(["/"]),
        );
    }, [p.expandCommand]);

    useEffect(() => {
        if (!p.selectedPath) return;
        const segments = p.selectedPath.split("/").filter(Boolean);
        setExpanded((prev) => {
            const next = new Set(prev);
            let changed = !next.has("/");
            next.add("/");
            let cur = "";
            for (let i = 0; i < segments.length - 1; i++) {
                cur += `/${segments[i]}`;
                if (!next.has(cur)) {
                    next.add(cur);
                    changed = true;
                }
            }
            return changed ? next : prev;
        });
    }, [p.selectedPath]);

    useEffect(() => {
        if (!p.selectedPath || !listRef.current) return;
        const sel = listRef.current.querySelector<HTMLElement>(".explorer-tree-row.selected");
        if (sel && typeof sel.scrollIntoView === "function")
            sel.scrollIntoView({ block: "nearest" });
    }, [p.selectedPath, expanded]);

    const shared: TreeShared = {
        expanded,
        foldSubsidiaryStreams,
        forceExpand: p.forceExpand,
        nodeStatuses: p.nodeStatuses,
        onMoveFocus: (current, delta) => {
            const rows = Array.from(
                listRef.current?.querySelectorAll<HTMLElement>(".explorer-tree-row") ?? [],
            );
            if (rows.length === 0) return;
            const idx = rows.indexOf(current);
            const target =
                delta === "home"
                    ? rows[0]
                    : delta === "end"
                      ? rows[rows.length - 1]
                      : rows[Math.min(rows.length - 1, Math.max(0, idx + delta))];
            target?.focus();
        },
        onSelect: p.onSelect,
        onToggle: (path) =>
            setExpanded((prev) => {
                const next = new Set(prev);
                if (next.has(path)) next.delete(path);
                else next.add(path);
                return next;
            }),
        selectedPath: p.selectedPath,
    };

    if (p.root.children.length === 0)
        return <p className="explorer-empty-hint">No matching objects in this space.</p>;
    return (
        <ul aria-label="Object tree" className="explorer-tree-list" ref={listRef} role="tree">
            <TreeBranch isRoot node={p.root} shared={shared} />
        </ul>
    );
}

function TreeBranch({
    isRoot = false,
    node,
    shared,
}: {
    isRoot?: boolean;
    node: ExplorerTreeNode;
    shared: TreeShared;
}) {
    const visibleChildren = shared.foldSubsidiaryStreams
        ? node.children.filter((c) => !isSubsidiaryNode(c))
        : node.children;
    const hasChildren = visibleChildren.length > 0;
    const isOpen = shared.forceExpand || shared.expanded.has(node.path);
    const isSelected = shared.selectedPath === node.path;
    const liveStatus = shared.nodeStatuses?.get(node.path);
    const status = liveStatus ?? node.header?.status;
    const dotClass = (liveStatus !== undefined ? LIVE_DOT[liveStatus] : undefined) ?? status;
    const showDot = liveStatus !== undefined || (status !== undefined && status !== "active");
    const level = node.path === "/" ? 1 : node.path.split("/").filter(Boolean).length + 1;

    return (
        <li
            aria-expanded={hasChildren ? isOpen : undefined}
            aria-level={level}
            aria-selected={isSelected}
            className="explorer-tree-branch"
            role="treeitem"
        >
            <div
                aria-label={node.path === "/" ? "Object root" : node.path}
                className={`explorer-tree-row${isSelected ? " selected" : ""}${status === "error" ? " is-error" : ""}`}
                onClick={() => (
                    hasChildren && !isOpen && shared.onToggle(node.path),
                    shared.onSelect(node.path)
                )}
                onDoubleClick={hasChildren ? () => shared.onToggle(node.path) : undefined}
                onKeyDown={(e) => {
                    const ops: Record<string, (() => void) | undefined> = {
                        " ": () => shared.onSelect(node.path),
                        ArrowDown: () => shared.onMoveFocus(e.currentTarget, 1),
                        ArrowLeft:
                            hasChildren && isOpen ? () => shared.onToggle(node.path) : undefined,
                        ArrowRight:
                            hasChildren && !isOpen ? () => shared.onToggle(node.path) : undefined,
                        ArrowUp: () => shared.onMoveFocus(e.currentTarget, -1),
                        End: () => shared.onMoveFocus(e.currentTarget, "end"),
                        Enter: () => shared.onSelect(node.path),
                        Home: () => shared.onMoveFocus(e.currentTarget, "home"),
                    };
                    const fn = ops[e.key];
                    if (fn) {
                        e.preventDefault();
                        fn();
                    }
                }}
                tabIndex={isSelected || (!shared.selectedPath && isRoot) ? 0 : -1}
                title={node.path}
            >
                {hasChildren ? (
                    <span
                        aria-hidden="true"
                        className="explorer-tree-chevron"
                        onClick={(e) => (e.stopPropagation(), shared.onToggle(node.path))}
                        title={isOpen ? `Collapse ${node.name}` : `Expand ${node.name}`}
                    >
                        <ChevronIcon open={isOpen} />
                    </span>
                ) : (
                    <span className="explorer-tree-chevron placeholder" />
                )}
                <NodeIcon isFolder={hasChildren || isRoot} kind={node.header?.kind} />
                {showDot && dotClass && (
                    <span className={`explorer-dot ${dotClass}`} title={status} />
                )}
                <span className="explorer-row-label">{node.name}</span>
                <span className="explorer-row-badges">
                    {node.errorCount > 0 && (
                        <span
                            className="explorer-badge error"
                            title={`${node.errorCount} error(s)`}
                        >
                            {node.errorCount}
                        </span>
                    )}
                    {!node.header && hasChildren && (
                        <span className="explorer-row-count">{visibleChildren.length}</span>
                    )}
                </span>
            </div>
            {hasChildren && isOpen && (
                <ul className="explorer-tree-children" role="group">
                    {visibleChildren.map((child) => (
                        <TreeBranch key={child.path} node={child} shared={shared} />
                    ))}
                </ul>
            )}
        </li>
    );
}
