import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import {
    attachedLogsPath,
    attachedStreamPath,
    buildExplorerTree,
    countTreeIssues,
    filterExplorerTree,
    findExplorerNode,
    findFirstMatchingPath,
    findMountedExtensionCapabilities,
    isSubsidiaryNode,
} from "../../../src/view/page/explorer/model/Tree.js";
import { ExplorerTree } from "../../../src/view/page/explorer/shell/ExplorerTree.js";

describe("ExplorerTree and tree helpers", () => {
    it("allows keyboard users to select, navigate, and expand object tree nodes", () => {
        const onSelect = vi.fn();
        const root = buildExplorerTree([
            {
                definitionId: "control.instances",
                kind: "collection",
                path: "/instances",
                revision: 1,
                status: "active",
                uuid: "instances",
            },
            {
                definitionId: "instance-bundle",
                kind: "state",
                path: "/instances/demo",
                revision: 1,
                status: "active",
                uuid: "demo",
            },
            {
                definitionId: "instance.logs",
                kind: "capability",
                path: "/instances/demo/logs",
                revision: 1,
                status: "active",
                uuid: "demo-logs",
            },
        ]);

        render(
            <ExplorerTree
                forceExpand={false}
                onSelect={onSelect}
                root={root}
                selectedPath={undefined}
            />,
        );

        const rootRow = screen.getByLabelText("Object root");
        rootRow.focus();
        fireEvent.keyDown(rootRow, { key: "Enter" });
        expect(onSelect).toHaveBeenCalledWith("/");

        fireEvent.keyDown(rootRow, { key: "ArrowDown" });
        const instancesRow = screen.getByLabelText("/instances");
        expect(document.activeElement).toBe(instancesRow);

        fireEvent.keyDown(instancesRow, { key: "Enter" });
        expect(onSelect).toHaveBeenCalledWith("/instances");

        // Subsidiary instance.logs node is folded by default.
        expect(screen.queryByLabelText("/instances/demo/logs")).not.toBeInTheDocument();
        expect(attachedLogsPath(root, "/instances/demo")).toBe("/instances/demo/logs");

        // Chevron is not a nested focusable button in Tab order.
        expect(screen.queryByRole("button", { name: /Collapse|Expand/i })).not.toBeInTheDocument();

        // Clicking a collapsed folder expands and selects it cleanly.
        const chevron = instancesRow.querySelector(".explorer-tree-chevron")!;
        fireEvent.click(chevron); // collapse /instances
        expect(screen.queryByLabelText("/instances/demo")).not.toBeInTheDocument();
        fireEvent.click(instancesRow); // click collapsed folder -> expands & selects
        expect(screen.getByLabelText("/instances/demo")).toBeInTheDocument();
        expect(onSelect).toHaveBeenCalledWith("/instances");
    });

    it("discovers extension capabilities via header.extensionId and unified paths", () => {
        const root = buildExplorerTree([
            {
                definitionId: "control.extensions",
                kind: "collection",
                path: "/extensions",
                revision: 1,
                status: "active",
                uuid: "exts",
            },
            {
                definitionId: "control.extensions.artifact",
                kind: "state",
                path: "/extensions/artifact",
                revision: 1,
                status: "active",
                uuid: "art",
            },
            {
                definitionId: "stream",
                kind: "stream",
                path: "/extensions/artifact/events",
                revision: 1,
                status: "active",
                uuid: "art-events",
            },
            {
                definitionId: "browser.control",
                extensionId: "browser",
                kind: "capability",
                path: "/extensions/browser",
                revision: 1,
                status: "active",
                uuid: "br-ctrl",
            },
            {
                definitionId: "browser.page",
                extensionId: "browser",
                kind: "capability",
                path: "/extensions/browser/page",
                revision: 1,
                status: "active",
                uuid: "br-page",
            },
            {
                definitionId: "browser.session",
                extensionId: "browser",
                kind: "capability",
                path: "/instances/box-a/session",
                revision: 1,
                status: "active",
                uuid: "br-inst",
            },
            {
                definitionId: "stream",
                kind: "stream",
                path: "/extensions/browser/events",
                revision: 1,
                status: "active",
                uuid: "br-events",
            },
        ]);

        expect(attachedStreamPath(root, "/extensions/artifact")).toBe(
            "/extensions/artifact/events",
        );
        expect(
            findMountedExtensionCapabilities(root, "browser").map((c) => ({
                label: c.label,
                path: c.path,
                scope: c.scope,
            })),
        ).toEqual([
            { label: "browser", path: "/extensions/browser", scope: "Control" },
            { label: "page", path: "/extensions/browser/page", scope: "Control" },
            { label: "box-a / session", path: "/instances/box-a/session", scope: "Instance" },
        ]);

        const artifactNode = findExplorerNode(root, "/extensions/artifact")!;
        expect(artifactNode.path).toBe("/extensions/artifact");
        expect(isSubsidiaryNode(artifactNode.children[0]!)).toBe(true);
    });

    it("matches partition metadata & live nodeStatuses in search, counts degraded/failed under Issues, and finds first match", () => {
        const root = buildExplorerTree([
            {
                definitionId: "control.secret",
                kind: "capability",
                path: "/control/secret",
                revision: 1,
                status: "active",
                uuid: "sec",
            },
            {
                definitionId: "instance-bundle",
                kind: "state",
                path: "/instances/box-ok",
                revision: 1,
                status: "active",
                uuid: "ok",
            },
            {
                definitionId: "instance-bundle",
                kind: "state",
                path: "/instances/box-bad",
                revision: 1,
                status: "active",
                uuid: "bad",
            },
        ]);
        const statuses = new Map<string, string>([
            ["/instances/box-ok", "ready"],
            ["/instances/box-bad", "degraded"],
        ]);

        // Partition metadata description match ("vault" -> /control/secret)
        const vaultTree = filterExplorerTree(root, "vault", "all", statuses);
        expect(findExplorerNode(vaultTree, "/control/secret")).toBeDefined();
        expect(findFirstMatchingPath(vaultTree, "vault", "all", statuses)).toBe("/control/secret");

        // Direct path match (/control/secret) beats parent partition metadata match (/control mentions "secrets")
        const secretTree = filterExplorerTree(root, "secret", "all", statuses);
        expect(findFirstMatchingPath(secretTree, "secret", "all", statuses)).toBe(
            "/control/secret",
        );

        // Live nodeStatuses match & Issues filter
        expect(countTreeIssues(root, statuses)).toBe(1);
        const issuesTree = filterExplorerTree(root, "", "issues", statuses);
        expect(findExplorerNode(issuesTree, "/instances/box-bad")).toBeDefined();
        expect(findExplorerNode(issuesTree, "/instances/box-ok")).toBeUndefined();
        expect(findFirstMatchingPath(issuesTree, "degraded", "all", statuses)).toBe(
            "/instances/box-bad",
        );
    });

    it("keeps Collapse all collapsed across subsequent tree refreshes", () => {
        const makeRoot = (rev: number) =>
            buildExplorerTree([
                {
                    definitionId: "control.instances",
                    kind: "collection",
                    path: "/instances",
                    revision: rev,
                    status: "active",
                    uuid: "instances",
                },
                {
                    definitionId: "instance-bundle",
                    kind: "state",
                    path: "/instances/demo",
                    revision: rev,
                    status: "active",
                    uuid: "demo",
                },
            ]);
        const onSelect = vi.fn();
        const { rerender } = render(
            <ExplorerTree forceExpand={false} onSelect={onSelect} root={makeRoot(1)} />,
        );
        expect(screen.getByLabelText("/instances/demo")).toBeInTheDocument();

        rerender(
            <ExplorerTree
                expandCommand={{ action: "collapse", seq: 1 }}
                forceExpand={false}
                onSelect={onSelect}
                root={makeRoot(1)}
            />,
        );
        expect(screen.queryByLabelText("/instances/demo")).not.toBeInTheDocument();

        // Background refresh supplies a new tree root; collapsed state must remain intact.
        rerender(
            <ExplorerTree
                expandCommand={{ action: "collapse", seq: 1 }}
                forceExpand={false}
                onSelect={onSelect}
                root={makeRoot(2)}
            />,
        );
        expect(screen.queryByLabelText("/instances/demo")).not.toBeInTheDocument();
    });
});
