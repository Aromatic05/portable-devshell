import { useEffect, useState } from "react";
import type { TreeNodeKind } from "@portable-devshell/shared";

import {
    isInternalStatelessContextNode,
    isSubsidiaryStreamNode,
    type ExplorerTreeNode,
} from "../model/Tree.js";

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
                    d="M5 6.5v11c0 1.55 3.13 2.8 7 2.8s7-1.25 7-2.8v-11"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.8"
                />
                <path
                    d="M5 12c0 1.55 3.13 2.8 7 2.8s7-1.25 7-2.8"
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
    onSelect,
    root,
    selectedPath,
}: {
    foldSubsidiaryStreams?: boolean;
    forceExpand: boolean;
    onSelect(path: string): void;
    root: ExplorerTreeNode;
    selectedPath?: string;
}) {
    const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set(["/"]));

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

    const toggle = (path: string) => {
        setExpanded((prev) => {
            const next = new Set(prev);
            if (next.has(path)) next.delete(path);
            else next.add(path);
            return next;
        });
    };

    if (root.children.length === 0) {
        return <p className="explorer-empty-hint">No matching objects in this space.</p>;
    }

    return (
        <ul className="explorer-tree-list" role="tree" aria-label="Object tree">
            <TreeBranch
                expanded={expanded}
                foldSubsidiaryStreams={foldSubsidiaryStreams}
                forceExpand={forceExpand}
                isRoot
                node={root}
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
    onSelect,
    onToggle,
    selectedPath,
}: {
    expanded: ReadonlySet<string>;
    foldSubsidiaryStreams: boolean;
    forceExpand: boolean;
    isRoot?: boolean;
    node: ExplorerTreeNode;
    onSelect(path: string): void;
    onToggle(path: string): void;
    selectedPath?: string;
}) {
    const visibleChildren = node.children.filter((c) => {
        if (foldSubsidiaryStreams && isSubsidiaryStreamNode(c)) return false;
        if (!forceExpand && isInternalStatelessContextNode(c)) return false;
        return true;
    });
    const hasChildren = visibleChildren.length > 0;
    const isOpen = forceExpand || expanded.has(node.path);
    const isSelected = selectedPath === node.path;
    const status = node.header?.status;
    const level = node.path === "/" ? 1 : node.path.split("/").filter(Boolean).length + 1;

    return (
        <li
            aria-level={level}
            aria-expanded={hasChildren ? isOpen : undefined}
            aria-selected={isSelected}
            className="explorer-tree-branch"
            role="treeitem"
        >
            <div
                aria-label={node.path === "/" ? "Object root" : node.path}
                className={`explorer-tree-row${isSelected ? " selected" : ""}${status === "error" ? " is-error" : ""}`}
                onKeyDown={(event) => {
                    if (event.key === "Enter" || event.key === " ") {
                        event.preventDefault();
                        onSelect(node.path);
                        return;
                    }
                    if (event.key === "ArrowRight" && hasChildren && !isOpen) {
                        event.preventDefault();
                        onToggle(node.path);
                        return;
                    }
                    if (event.key === "ArrowLeft" && hasChildren && isOpen) {
                        event.preventDefault();
                        onToggle(node.path);
                    }
                }}
                onClick={() => onSelect(node.path)}
                onDoubleClick={hasChildren ? () => onToggle(node.path) : undefined}
                tabIndex={isSelected || (!selectedPath && isRoot) ? 0 : -1}
                title={node.path}
            >
                {hasChildren ? (
                    <button
                        aria-label={isOpen ? `Collapse ${node.name}` : `Expand ${node.name}`}
                        className="explorer-tree-chevron"
                        onClick={(e) => {
                            e.stopPropagation();
                            onToggle(node.path);
                        }}
                        type="button"
                    >
                        <svg
                            aria-hidden="true"
                            className={`explorer-chevron-svg${isOpen ? " open" : ""}`}
                            viewBox="0 0 16 16"
                        >
                            <path
                                d="M6 3.5 10.5 8 6 12.5"
                                fill="none"
                                stroke="currentColor"
                                strokeLinecap="round"
                                strokeLinejoin="round"
                                strokeWidth="1.6"
                            />
                        </svg>
                    </button>
                ) : (
                    <span className="explorer-tree-chevron placeholder" />
                )}
                <NodeIcon isFolder={hasChildren || isRoot} kind={node.header?.kind} />
                {status && status !== "active" ? (
                    <span className={`explorer-dot ${status}`} />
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
