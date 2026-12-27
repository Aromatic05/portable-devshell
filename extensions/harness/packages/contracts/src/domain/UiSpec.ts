import type { JsonValue } from "./Primitives.js";

export type UiTone = "default" | "muted" | "info" | "accent" | "success" | "warn" | "danger";
export type UiStateValue = string | number | boolean;
export type UiStateMap = Record<string, UiStateValue>;
type UiSpace = "none" | "sm" | "md" | "lg";
type UiEdge = "start" | "center" | "end";
type UiOpt = Readonly<{ value: string; label: string }>;
type UiTab = Readonly<{ id: string; label: string; children: readonly UiNode[] }>;
type UiCol = Readonly<{
    key: string;
    label: string;
    align?: "left" | "right" | "center";
    badge?: boolean;
}>;
type UiSeries = Readonly<{ name: string; values: readonly number[]; color?: string }>;
type UiSeg = Readonly<{ label: string; value: number; tone?: UiTone }>;

export type UiAction = Readonly<
    | { type: "set"; key: string; value?: UiStateValue; expr?: string }
    | { type: "reset" }
    | { type: "send"; prompt: string }
>;

export interface UiNodeBase {
    readonly id?: string;
    readonly visible?: string;
    readonly repeat?: { readonly items: readonly JsonValue[]; readonly as?: string };
}

export type UiNode = UiNodeBase &
    Readonly<
        | {
              type: "box";
              direction?: "row" | "col";
              gap?: UiSpace;
              pad?: UiSpace;
              align?: UiEdge | "stretch";
              justify?: UiEdge | "between";
              wrap?: boolean;
              tone?: UiTone;
              border?: boolean;
              children?: readonly UiNode[];
          }
        | {
              type: "grid";
              cols?: 1 | 2 | 3 | 4 | "auto";
              gap?: Exclude<UiSpace, "none">;
              children?: readonly UiNode[];
          }
        | { type: "tabs"; defaultTab?: string; tabs: readonly UiTab[] }
        | { type: "collapsible"; title: string; defaultOpen?: boolean; children: readonly UiNode[] }
        | { type: "heading"; text: string; level?: 1 | 2 | 3; subtitle?: string }
        | {
              type: "text";
              text: string;
              tone?: UiTone;
              size?: "xs" | "sm" | "md" | "lg";
              mono?: boolean;
          }
        | { type: "badge"; text: string; tone?: UiTone }
        | { type: "callout"; title?: string; text: string; tone?: UiTone }
        | { type: "code"; code: string; language?: string; diff?: boolean }
        | { type: "image"; src: string; alt?: string; caption?: string }
        | { type: "divider" }
        | {
              type: "metric";
              label: string;
              value: string | number;
              delta?: string;
              trend?: "up" | "down" | "flat";
              sparkline?: readonly number[];
              tone?: UiTone;
          }
        | {
              type: "table";
              columns: readonly UiCol[];
              rows: readonly Record<string, string | number | boolean | null>[];
              searchable?: boolean;
              sortable?: boolean;
          }
        | {
              type: "chart";
              chartType: "bar" | "line" | "area" | "pie" | "donut" | "scatter";
              title?: string;
              labels?: readonly string[];
              series: readonly UiSeries[];
              unit?: string;
          }
        | {
              type: "progress";
              label?: string;
              value: number | string;
              max?: number;
              segments?: readonly UiSeg[];
              tone?: UiTone;
          }
        | {
              type: "slider";
              label: string;
              bind: string;
              min: number;
              max: number;
              step?: number;
              unit?: string;
          }
        | {
              type: "input";
              label?: string;
              bind: string;
              inputType?: "text" | "number";
              placeholder?: string;
              multiline?: boolean;
          }
        | {
              type: "select";
              label?: string;
              bind: string;
              variant?: "dropdown" | "segmented";
              options: readonly UiOpt[];
          }
        | { type: "checkbox"; label: string; bind: string; variant?: "checkbox" | "toggle" }
        | {
              type: "button";
              label: string;
              variant?: "primary" | "secondary" | "ghost" | "danger";
              action: UiAction;
          }
        | { type: "html" | "svg"; content: string; title?: string; height?: number }
    >;

export interface UiRenderSpec {
    readonly title?: string;
    readonly summary?: string;
    readonly state?: UiStateMap;
    readonly root: UiNode;
}
