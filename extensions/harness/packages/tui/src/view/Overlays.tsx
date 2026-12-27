import React from "react";
import { Box, Text } from "ink";
import type * as K from "@portable-devshell/harness-contracts";
import type { HarnessClientState } from "@portable-devshell/harness-client-runtime";

import type { TuiSlashSuggestion } from "../interaction/SlashCommands.js";
import * as VM from "../state/ViewModel.js";
import { HELP_LINES, type PaletteItem } from "./DetailLines.js";

export type OverlayKind = "palette" | "model_picker" | "triggers" | "bots" | "help";
export type PanelRow = { key: string; text: string; color?: string; bold?: boolean };

export const COL = { flexDirection: "column" } as const;
const SB_BOX = {
    ...COL,
    borderStyle: "single",
    borderTop: false,
    borderBottom: false,
    borderLeft: false,
    paddingX: 1,
} as const;
const trunc = VM.truncateToWidth;

export const Txt = ({
    c,
    b,
    inv,
    children,
}: {
    c?: string;
    b?: boolean;
    inv?: boolean;
    children: string;
}) => (
    <Text color={c} bold={b} inverse={inv} wrap="truncate">
        {children}
    </Text>
);

export function renderPanel(
    title: string,
    rows: readonly PanelRow[],
    height: number,
    width: number,
    o?: { filter?: string; empty?: string; selIdx?: number; budget?: number },
) {
    const budget = o?.budget ?? Math.max(1, height - (o?.filter !== undefined ? 3 : 2));
    const selMode = o?.selIdx !== undefined;
    const safe = selMode ? Math.max(0, Math.min(rows.length - 1, o!.selIdx!)) : -1;
    const start = selMode
        ? Math.max(0, Math.min(Math.max(0, rows.length - budget), safe - Math.floor(budget / 2)))
        : 0;
    const slice = rows.slice(start, start + budget);
    return (
        <Box {...COL} height={height} paddingX={1}>
            <Txt b c="cyan">
                {trunc(title, width)}
            </Txt>
            {o?.filter !== undefined && <Txt c="green">{trunc(o.filter, width)}</Txt>}
            {!slice.length && o?.empty ? (
                <Txt c="gray">{o.empty}</Txt>
            ) : (
                slice.map((r, i) => {
                    const sel = selMode && start + i === safe;
                    return (
                        <Txt key={r.key} b={sel || r.bold} inv={sel} c={sel ? "cyan" : r.color}>
                            {trunc(selMode ? `${sel ? "❯" : " "} ${r.text}` : r.text, width)}
                        </Txt>
                    );
                })
            )}
        </Box>
    );
}

export const renderBanner = (
    lines: readonly string[],
    color: string,
    h: number,
    w: number,
    pfx: string,
) =>
    lines.length ? (
        <Box {...COL} height={h}>
            {lines.map((l, i) => (
                <Txt key={`${pfx}:${i}`} c={color} b={i === 0}>
                    {trunc(l, w)}
                </Txt>
            ))}
        </Box>
    ) : null;

type InfoOv = Exclude<OverlayKind, "palette" | "model_picker">;
const INFO_OV: Record<
    InfoOv,
    readonly [string, (s: HarnessClientState, a?: K.ThreadRecord) => readonly string[], string?]
> = {
    triggers: [
        "TRIGGERS & MOUNTED CHANNELS (Esc / Enter / q to close)",
        (s, a) => VM.formatTriggersPanelLines(s, a?.id),
        "error:",
    ],
    bots: [
        "BOT SESSIONS & GLOBAL CHANNELS (Esc / Enter / q to close)",
        VM.formatBotsPanelLines,
        "✗",
    ],
    help: ["HELP — KEYBOARD SHORTCUTS (Esc to close)", () => HELP_LINES],
};

export function renderOverlayView(
    overlay: OverlayKind,
    query: string,
    idx: number,
    state: HarnessClientState,
    act: K.ThreadRecord | undefined,
    modelOpts: ReturnType<typeof VM.getModelPickerOptions>,
    paletteItems: readonly PaletteItem[],
    mainH: number,
    contentW: number,
) {
    const w = Math.max(16, contentW - 2);
    if (overlay === "model_picker") {
        const rows: PanelRow[] = modelOpts.map((o) => ({
            key: o.key,
            text: `${o.isFavorite ? "★ " : "  "}${o.modelLabel} — ${o.driverName}${o.contextWindow ? ` · ${VM.formatCompactTokenCount(o.contextWindow)}` : ""}${o.quotaSummary ? ` · ${o.quotaSummary}` : ""}${o.isCurrent ? " [active]" : ""}${o.available ? "" : " (unavailable)"}`,
            color: o.available ? undefined : "gray",
            bold: o.isCurrent,
        }));
        return renderPanel(
            `MODEL & DRIVER PICKER (${modelOpts.length}) · ↑↓ select · Enter apply · Esc close`,
            rows,
            mainH,
            w,
            {
                filter: `Filter: ${query || "(type to filter)"}`,
                empty: "No matching enabled drivers or models.",
                selIdx: idx,
            },
        );
    }
    if (overlay === "palette") {
        const rows: PanelRow[] = paletteItems.map((it) => ({
            key: it.key,
            text: `${it.actId ? "⌘" : "↳"} ${it.label} — ${it.detail}`,
            color: it.actId ? "yellow" : undefined,
        }));
        return renderPanel(
            `COMMAND & THREAD PALETTE (${paletteItems.length}) · ↑↓ select · Enter run · Esc close`,
            rows,
            mainH,
            w,
            {
                filter: `Search: ${query || "(type action or thread…)"}`,
                empty: "No matching commands or threads.",
                selIdx: idx,
            },
        );
    }
    const [title, getLines, errPfx] = INFO_OV[overlay];
    const rows: PanelRow[] = getLines(state, act).map((l, i) => {
        const [t, hdr] = [l.trimStart(), !l.startsWith(" ")];
        return {
            key: `${overlay}:${i}`,
            text: l,
            bold: hdr,
            color: hdr
                ? "yellow"
                : errPfx && t.startsWith(errPfx)
                  ? "red"
                  : errPfx && t.startsWith("●")
                    ? "green"
                    : undefined,
        };
    });
    return renderPanel(title, rows, mainH, w);
}

export function renderPopupView(
    popKind: "slash" | "mention" | null,
    popCnt: number,
    popRows: number,
    popIdx: number,
    cols: number,
    slash: readonly TuiSlashSuggestion[],
    atFiles: readonly string[],
    atQuery: string,
) {
    if (!popKind || !popCnt) return null;
    const isS = popKind === "slash";
    const title = isS
        ? `Commands (${slash.length}) · Tab complete · Enter run · Esc close`
        : `Files matching @${atQuery} (${atFiles.length}) · Tab/Enter insert · Esc close`;
    const rows: PanelRow[] = isS
        ? slash.map((c) => ({
              key: c.name,
              text: `${c.name}${c.argumentHint ? ` ${c.argumentHint}` : ""} — ${c.description}${c.source !== "builtin" ? ` [${c.source}]` : ""}`,
          }))
        : atFiles.map((f) => ({ key: f, text: `@${f}` }));
    return renderPanel(title, rows, popRows, Math.max(12, cols - 2), {
        selIdx: popIdx,
        budget: popCnt,
    });
}

export function renderSidebarView(
    sbFocused: boolean,
    sidebarW: number,
    sidebarInW: number,
    sidebarKey: string | undefined,
    mainH: number,
    treeRows: readonly VM.TreeRow[],
    selThreadCount: number,
    treeWinRows: readonly VM.TreeRow[],
    treeUp: boolean,
    treeDn: boolean,
) {
    const hdr = trunc(
        `${sbFocused ? "TREE" : "PROJECTS"} (${selThreadCount})${sbFocused ? " · n new" : ""}`,
        sidebarInW,
    );
    const renderRow = (r: VM.TreeRow) => {
        const inv = r.key === sidebarKey && sbFocused;
        const pend = r.pendingApprovalCount ? ` !${r.pendingApprovalCount}` : "";
        if (r.kind === "project") {
            const host = r.instance && r.instance !== "local" ? ` [${r.instance}]` : "";
            return (
                <Txt key={r.key} b inv={inv} c={inv ? "cyan" : "blue"}>
                    {trunc(
                        `${inv ? "❯" : "▸"} ${r.name} (${r.threadCount})${host}${pend}`,
                        sidebarInW,
                    )}
                </Txt>
            );
        }
        const meta = [
            r.lifecycle === "settled" && "settled",
            r.isSnoozed && "snoozed",
            r.channelBindingCount && `ch:${r.channelBindingCount}`,
            r.activeTriggerCount && `trg:${r.activeTriggerCount}`,
        ].filter(Boolean);
        const fold = r.childCount ? ` [${r.collapsed ? "▸" : "▾"}${r.childCount}]` : "";
        const raw = `${inv ? "❯" : r.selected ? "▸" : " "}${"  ".repeat(r.depth)}${r.statusGlyph} ${r.isBot ? "[BOT] " : ""}${r.isSideChat ? "[SIDE] " : ""}${r.label}${meta.length ? ` (${meta.join(",")})` : ""}${fold}${pend}`;
        const color =
            inv || r.selected
                ? "cyan"
                : r.pendingApprovalCount
                  ? "yellow"
                  : r.runState === "failed"
                    ? "red"
                    : VM.isReadOnlyThread(r)
                      ? "gray"
                      : undefined;
        return (
            <Txt key={r.key} b={r.selected || inv} inv={inv} c={color}>
                {trunc(raw, sidebarInW)}
            </Txt>
        );
    };
    return (
        <Box {...SB_BOX} width={sidebarW} height={mainH} borderColor={sbFocused ? "cyan" : "gray"}>
            <Txt b c={sbFocused ? "cyan" : "gray"}>
                {hdr}
            </Txt>
            {!treeRows.length ? (
                <Txt c="gray">{trunc("No projects", sidebarInW)}</Txt>
            ) : (
                <>
                    {treeUp && <Txt c="gray">{trunc("↑ more", sidebarInW)}</Txt>}
                    {treeWinRows.map(renderRow)}
                    {treeDn && <Txt c="gray">{trunc("↓ more", sidebarInW)}</Txt>}
                </>
            )}
        </Box>
    );
}
