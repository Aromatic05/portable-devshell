import { Box, Text } from "ink";

import { TuiFocusItem } from "../../interaction/focus/Item.js";
import {
    TuiFocusGraph,
    type TuiFocusNode,
} from "../../interaction/focus/Graph.js";
import type { TuiAppState } from "../../state/store/Model.js";
import type { TuiBoxModel } from "../../state/Ui.js";
import {
    renderExpandableBoxLines,
    type TuiComponentExpandableBoxRenderLine,
} from "../../layout/Box.js";
import { TuiComponentErrorBanner } from "../component/chrome/Error.js";
import {
    measureMainBoxFlowMetrics,
    selectMainBoxIds,
    selectMainScreenModel,
    selectMainScrollKey,
    selectSidebarModel,
} from "../projection/View.js";
import { TuiMessagesView } from "../page/activity/messages/View.js";
import { TuiOverviewView } from "../page/overview/View.js";
import { tuiBlockHeight } from "./Layout.js";
import type { TuiDomainReader } from "../../app/control/Reader.js";

export interface TuiScreenRouterProps {
    boxInnerWidth: number;
    contentWidth: number;
    reader: TuiDomainReader;
    state: TuiAppState;
    viewportRows: number;
}

export function TuiScreenRouter(props: TuiScreenRouterProps) {
    const model = selectMainScreenModel(props.state, props.reader);
    if (props.state.ui.selectedPage === "messages") {
        return (
            <TuiMessagesView
                reader={props.reader}
                state={props.state}
                viewportRows={props.viewportRows}
                width={props.contentWidth}
            />
        );
    }
    if (props.state.ui.selectedPage === "overview") {
        const showOverview =
            model.loadState.kind === "ready" ||
            model.loadState.kind === "stale";
        const stateRows = model.loadState.kind === "ready" ? 0 : 1;
        const overviewRows = Math.max(
            0,
            props.viewportRows -
                tuiBlockHeight(model.errorLines) -
                stateRows -
                (model.statusLine === undefined ? 0 : 1),
        );
        return (
            <Box flexDirection="column">
                {model.errorLines === undefined ? undefined : (
                    <TuiComponentErrorBanner lines={model.errorLines} />
                )}
                <PageLoadState state={model.loadState} />
                {showOverview ? (
                    <TuiOverviewView
                        reader={props.reader}
                        state={props.state}
                        viewportRows={overviewRows}
                        width={props.contentWidth}
                    />
                ) : undefined}
                {model.statusLine !== undefined ? (
                    <Text color="yellow">{model.statusLine}</Text>
                ) : undefined}
            </Box>
        );
    }
    const flow = measureMainBoxFlowMetrics(
        model.boxes,
        selectMainScrollKey(props.state),
        props.boxInnerWidth,
    );
    const scrollOffset = props.state.ui.scrollOffsets[flow.scrollKey] ?? 0;
    const stateRows = model.loadState.kind === "ready" ? 0 : 1;
    const boxViewportRows = Math.max(
        0,
        props.viewportRows -
            1 -
            tuiBlockHeight(model.errorLines) -
            stateRows -
            (model.statusLine === undefined ? 0 : 1) -
            (model.emptyState === undefined ? 0 : 1),
    );
    const clampedOffset = clamp(
        scrollOffset,
        0,
        Math.max(0, flow.totalLines - boxViewportRows),
    );
    const visibleLines =
        boxViewportRows > 0
            ? renderVisibleBoxLines(
                  model.boxes,
                  flow.boxRanges,
                  props.boxInnerWidth,
                  clampedOffset,
                  boxViewportRows,
              )
            : [];

    return (
        <Box flexDirection="column">
            <Text bold>{model.pageTitle}</Text>
            {model.errorLines === undefined ? undefined : (
                <TuiComponentErrorBanner lines={model.errorLines} />
            )}
            <PageLoadState state={model.loadState} />
            {model.emptyState !== undefined ? (
                <Text color="yellow">{model.emptyState}</Text>
            ) : undefined}
            {model.emptyState === undefined
                ? visibleLines.map((line) => (
                      <Text
                          backgroundColor={line.backgroundColor}
                          color={line.color}
                          dimColor={line.dimColor}
                          key={line.key}
                      >
                          {line.segments === undefined
                              ? line.text
                              : line.segments.map((segment, index) => (
                                    <Text
                                        key={`${line.key}:${index}`}
                                        underline={segment.underline}
                                    >
                                        {segment.text}
                                    </Text>
                                ))}
                      </Text>
                  ))
                : undefined}
            {model.statusLine !== undefined ? (
                <Text color="yellow">{model.statusLine}</Text>
            ) : undefined}
        </Box>
    );
}

function PageLoadState(props: {
    state: ReturnType<typeof selectMainScreenModel>["loadState"];
}) {
    switch (props.state.kind) {
        case "ready":
            return null;
        case "loading":
            return <Text color="cyan">Loading...</Text>;
        case "empty":
            return <Text dimColor>No data available.</Text>;
        case "failed":
            return (
                <Text color="red">{`Load failed: ${props.state.error}`}</Text>
            );
        case "stale":
            return (
                <Text color="yellow">{`Showing stale data: ${props.state.reason}`}</Text>
            );
    }
}

function renderVisibleBoxLines(
    boxes: readonly TuiBoxModel[],
    ranges: Record<string, { end: number; start: number }>,
    width: number,
    offset: number,
    viewportRows: number,
): TuiComponentExpandableBoxRenderLine[] {
    const viewportEnd = offset + viewportRows;
    const visible: TuiComponentExpandableBoxRenderLine[] = [];
    for (const box of boxes) {
        const range = ranges[box.id];
        if (range === undefined || range.end <= offset) continue;
        if (range.start >= viewportEnd) break;
        const lines = renderExpandableBoxLines(box, width);
        visible.push(
            ...lines.slice(
                Math.max(0, offset - range.start),
                Math.min(lines.length, viewportEnd - range.start),
            ),
        );
    }
    return visible;
}

function clamp(value: number, min: number, max: number): number {
    return Math.min(Math.max(value, min), max);
}

export function buildFocusGraphForState(
    state: TuiAppState,
    reader: TuiDomainReader,
): TuiFocusGraph {
    switch (state.interaction.focusScope) {
        case "terminal":
        case "textDetail":
        case "reverseInvites":
        case "reverseInvitesForm":
        case "reverseMigration":
        case "reverseMigrationForm":
            return new TuiFocusGraph([]);
        case "confirm":
            return buildLinearGraph([
                { id: "cancel", kind: "button" as const },
                { id: "confirm", kind: "button" as const },
            ]);
        case "approvalDetail":
            return buildLinearGraph([
                { id: "back", kind: "approvalAction" as const },
                { id: "input", kind: "approvalAction" as const },
                { id: "deny", kind: "approvalAction" as const },
                { id: "approve", kind: "approvalAction" as const },
            ]);
        case "denyConfirm":
            return buildLinearGraph([
                { id: "back", kind: "approvalAction" as const },
                { id: "deny", kind: "approvalAction" as const },
            ]);
        case "search":
            return new TuiFocusGraph([
                { item: { id: "search.query", kind: "field" } },
            ]);
        case "toolForm":
            return new TuiFocusGraph([
                { item: { id: "toolForm.input", kind: "field" } },
            ]);
        case "form": {
            const boxes = selectMainScreenModel(state, reader).boxes.filter(
                (candidate) => candidate.expanded,
            );
            return buildLinearGraph(
                boxes.flatMap((box) =>
                    box.expandedLines
                        .filter(
                            (line) =>
                                line.disabled !== true &&
                                (line.editable === true ||
                                    line.id?.includes(":button:") === true),
                        )
                        .map((line) => ({
                            id: line.id!,
                            kind: line.id!.includes(":button:")
                                ? ("button" as const)
                                : ("field" as const),
                        })),
                ),
            );
        }
        case "wizard": {
            const box = selectMainScreenModel(state, reader).boxes.find(
                (candidate) => candidate.id === state.ui.mainFocusId,
            );
            return buildLinearGraph(
                (box?.expandedLines ?? []).map((line) => ({
                    id: line.id!,
                    kind: line.id!.includes(":button:")
                        ? ("button" as const)
                        : ("field" as const),
                })),
            );
        }
        case "sidebarContext":
        case "sidebarInstances": {
            const sidebar = selectSidebarModel(state, reader);
            return buildLinearGraph([
                ...sidebar.context.items.map((entry) => ({
                    id: entry.id,
                    kind: "context" as const,
                })),
                ...reader.instances.instances.map((instance) => ({
                    id: instance.name,
                    kind: "instance" as const,
                })),
            ]);
        }
        case "mainBoxes":
        case "contextMessage":
            if (state.ui.selectedPage === "overview") {
                return buildLinearGraph(
                    selectMainBoxIds(state, reader).map((id) => ({
                        id,
                        kind: "box" as const,
                    })),
                );
            }
            return buildLinearGraph(
                selectMainScreenModel(state, reader).boxes.flatMap<TuiFocusItem>(
                    (box) =>
                        box.expanded
                            ? box.expandedLines.map((line) => ({
                                  boxId: box.id,
                                  id: line.id ?? line.text,
                                  kind: "line" as const,
                              }))
                            : [{ id: box.id, kind: "box" as const }],
                ),
            );
        case "boxDetail": {
            const box = selectMainScreenModel(state, reader).boxes.find(
                (candidate) => candidate.id === state.ui.mainFocusId,
            );
            return buildLinearGraph(
                (box?.expandedLines ?? []).map((line) => ({
                    boxId: box?.id ?? "",
                    id: line.id ?? line.text,
                    kind: "line" as const,
                })),
            );
        }
    }
}

function buildLinearGraph(items: TuiFocusItem[]): TuiFocusGraph {
    const nodes: TuiFocusNode[] = items.map((item, index) => ({
        down: items[(index + 1) % items.length],
        item,
        next: items[(index + 1) % items.length],
        previous: items[(index - 1 + items.length) % items.length],
        up: items[(index - 1 + items.length) % items.length],
    }));
    return new TuiFocusGraph(nodes);
}
