import { useEffect, useRef, useState } from "react";
import type { TreeNodeKind } from "@portable-devshell/shared";

import { isSubsidiaryNode, type ExplorerTreeNode } from "../model/Tree.js";
import { ChevronIcon } from "./Primitives.js";

function NodeIcon({ isFolder, kind }: { isFolder: boolean; kind?: TreeNodeKind }) {
    if (isFolder && !kind) {
        return (
            <svg aria-hidden="true" className="explorer-icon folder" viewBox="0 0 24 24">
                <path d="M3 6.5A2.5 2.5 0 0 1 5.5 4h4l2 2h7A2.5 2.5 0 0 1 21 8.5v9A2.5 2.5 0 0 1 18.5 20h-13A2.5 2.5 0 0 1 3 17.5v-11Z" />
            </svg>
        );
    }
    if (kind === "stream") {
        return (
            <svg aria-hidden="true" className="explorer-icon stream" viewBox="0 0 24 24">
                <path
                    d="M4 12h3l2.2-5 3.6 10 2.2-5H20"
                    fill="none"
                    stroke="currentColor"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth="2"
                />
            </svg>
        );
    }
    if (kind === "collection") {
        return (
            <svg aria-hidden="true" className="explorer-icon muted" viewBox="0 0 24 24">
                <rect height="4" rx="1" width="16" x="4" y="5" />
                <rect height="4" rx="1" width="16" x="4" y="10.5" />
                <rect height="4" rx="1" width="16" x="4" y="16" />
            </svg>
        );
    }
    if (kind === "state") {
        return (
            <svg aria-hidden="true" className="explorer-icon state" viewBox="0 0 24 24">
                <ellipse
                    cx="12"
                    cy="6.5"
                    fill="none"
                    rx="7"
                    ry="2.8"
                    stroke="currentColor"
                    strokeWidth="1.8"
                />
                <path
                    d="M5 6.5v11c0 1.55 3.13 2.8 7 2.8s7-1.25 7-2.8v-11M5 12c0 1.55 3.13 2.8 7 2.8s7-1.25 7-2.8"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.8"
                />
            </svg>
        );
    }
    return (
        <svg aria-hidden="true" className="explorer-icon muted" viewBox="0 0 24 24">
            <path
                d="M12 3.5 19.5 7.8v8.4L12 20.5l-7.5-4.3V7.8L12 3.5Z"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.8"
            />
        </svg>
    );
}

export function ExplorerTree({
    foldSubsidiaryStreams = true,
    forceExpand,
    nodeStatuses,
    onSelect,
    root,
    selectedPath,
}: {
    foldSubsidiaryStreams?: boolean;
    forceExpand: boolean;
    nodeStatuses?: ReadonlyMap<string, string>;
    onSelect(path: string): void;
    root: ExplorerTreeNode;
    selectedPath?: string;
}) {
    const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set(["/"]));
    const listRef = useRef<HTMLUListElement>(null);

    useEffect(() => {
        if (root.children.length === 0) return;
        setExpanded((prev) => {
            if (prev.size > 1) return prev;
            const next = new Set(prev);
            next.add("/");
            for (const child of root.children) next.add(child.path);
            return next;
        });
    }, [root.children]);

    useEffect(() => {
        if (!selectedPath) return;
        const segments = selectedPath.split("/").filter(Boolean);
        setExpanded((prev) => {
            let changed = false;
            const next = new Set(prev);
            if (!next.has("/")) {
                next.add("/");
                changed = true;
            }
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
    }, [selectedPath]);

    useEffect(() => {
        if (!selectedPath || !listRef.current) return;
        const selected = listRef.current.querySelector<HTMLElement>(".explorer-tree-row.selected");
        if (selected && typeof selected.scrollIntoView === "function") {
            selected.scrollIntoView({ block: "nearest" });
        }
    }, [selectedPath, expanded]);

    const toggle = (path: string) => {
        setExpanded((prev) => {
            const next = new Set(prev);
            if (next.has(path)) next.delete(path);
            else next.add(path);
            return next;
        });
    };

    const moveFocus = (current: HTMLElement, delta: "end" | "home" | -1 | 1) => {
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
    };

    if (root.children.length === 0) {
        return <p className="explorer-empty-hint">No matching objects in this space.</p>;
    }

    return (
        <ul aria-label="Object tree" className="explorer-tree-list" ref={listRef} role="tree">
            <TreeBranch
                expanded={expanded}
                foldSubsidiaryStreams={foldSubsidiaryStreams}
                forceExpand={forceExpand}
                isRoot
                node={root}
                nodeStatuses={nodeStatuses}
                onMoveFocus={moveFocus}
                onSelect={onSelect}
                onToggle={toggle}
                selectedPath={selectedPath}
            />
        </ul>
    );
}

function TreeBranch({
    expanded,
    foldSubsidiaryStreams,
    forceExpand,
    isRoot = false,
    node,
    nodeStatuses,
    onMoveFocus,
    onSelect,
    onToggle,
    selectedPath,
}: {
    expanded: ReadonlySet<string>;
    foldSubsidiaryStreams: boolean;
    forceExpand: boolean;
    isRoot?: boolean;
    node: ExplorerTreeNode;
    nodeStatuses?: ReadonlyMap<string, string>;
    onMoveFocus(current: HTMLElement, delta: "end" | "home" | -1 | 1): void;
    onSelect(path: string): void;
    onToggle(path: string): void;
    selectedPath?: string;
}) {
    const visibleChildren = foldSubsidiaryStreams
        ? node.children.filter((c) => !isSubsidiaryNode(c))
        : node.children;
    const hasChildren = visibleChildren.length > 0;
    const isOpen = forceExpand || expanded.has(node.path);
    const isSelected = selectedPath === node.path;
    const liveStatus = nodeStatuses?.get(node.path);
    const status = liveStatus ?? node.header?.status;
    const dotClass =
        liveStatus === "ready"
            ? "active"
            : liveStatus === "starting" || liveStatus === "degraded"
              ? "degraded"
              : liveStatus === "failed" || liveStatus === "error"
                ? "error"
                : liveStatus === "stopped" || liveStatus === "disabled"
                  ? "disabled"
                  : status;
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
                onClick={() => {
                    if (hasChildren && !isOpen) onToggle(node.path);
                    onSelect(node.path);
                }}
                onDoubleClick={hasChildren ? () => onToggle(node.path) : undefined}
                onKeyDown={(event) => {
                    if (event.key === "Enter" || event.key === " ") {
                        event.preventDefault();
                        onSelect(node.path);
                    } else if (event.key === "ArrowDown") {
                        event.preventDefault();
                        onMoveFocus(event.currentTarget, 1);
                    } else if (event.key === "ArrowUp") {
                        event.preventDefault();
                        onMoveFocus(event.currentTarget, -1);
                    } else if (event.key === "Home") {
                        event.preventDefault();
                        onMoveFocus(event.currentTarget, "home");
                    } else if (event.key === "End") {
                        event.preventDefault();
                        onMoveFocus(event.currentTarget, "end");
                    } else if (event.key === "ArrowRight" && hasChildren && !isOpen) {
                        event.preventDefault();
                        onToggle(node.path);
                    } else if (event.key === "ArrowLeft" && hasChildren && isOpen) {
                        event.preventDefault();
                        onToggle(node.path);
                    }
                }}
                tabIndex={isSelected || (!selectedPath && isRoot) ? 0 : -1}
                title={node.path}
            >
                {hasChildren ? (
                    <span
                        aria-hidden="true"
                        className="explorer-tree-chevron"
                        onClick={(e) => {
                            e.stopPropagation();
                            onToggle(node.path);
                        }}
                        title={isOpen ? `Collapse ${node.name}` : `Expand ${node.name}`}
                    >
                        <ChevronIcon open={isOpen} />
                    </span>
                ) : (
                    <span className="explorer-tree-chevron placeholder" />
                )}
                <NodeIcon isFolder={hasChildren || isRoot} kind={node.header?.kind} />
                {showDot && dotClass ? (
                    <span className={`explorer-dot ${dotClass}`} title={status} />
                ) : null}
                <span className="explorer-row-label">{node.name}</span>
                <span className="explorer-row-badges">
                    {node.errorCount > 0 ? (
                        <span
                            className="explorer-badge error"
                            title={`${node.errorCount} error(s)`}
                        >
                            {node.errorCount}
                        </span>
                    ) : null}
                    {!node.header && hasChildren ? (
                        <span className="explorer-row-count">{visibleChildren.length}</span>
                    ) : null}
                </span>
            </div>
            {hasChildren && isOpen ? (
                <ul className="explorer-tree-children" role="group">
                    {visibleChildren.map((child) => (
                        <TreeBranch
                            expanded={expanded}
                            foldSubsidiaryStreams={foldSubsidiaryStreams}
                            forceExpand={forceExpand}
                            key={child.path}
                            node={child}
                            nodeStatuses={nodeStatuses}
                            onMoveFocus={onMoveFocus}
                            onSelect={onSelect}
                            onToggle={onToggle}
                            selectedPath={selectedPath}
                        />
                    ))}
                </ul>
            ) : null}
        </li>
    );
}
