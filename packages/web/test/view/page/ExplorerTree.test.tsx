import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { buildExplorerTree } from "../../../src/view/page/explorer/model/Tree.js";
import { ExplorerTree } from "../../../src/view/page/explorer/shell/ExplorerTree.js";

it("allows keyboard users to select and expand object tree nodes", () => {
    const onSelect = vi.fn();
    const root = buildExplorerTree([
        {
            definitionId: "instances",
            kind: "collection",
            path: "/instances",
            revision: 1,
            status: "active",
            uuid: "instances",
        },
        {
            definitionId: "instance",
            kind: "state",
            path: "/instances/demo",
            revision: 1,
            status: "active",
            uuid: "demo",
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

    const instancesRow = screen.getByLabelText("/instances");
    instancesRow.focus();
    fireEvent.keyDown(instancesRow, { key: "Enter" });
    expect(onSelect).toHaveBeenCalledWith("/instances");
});
