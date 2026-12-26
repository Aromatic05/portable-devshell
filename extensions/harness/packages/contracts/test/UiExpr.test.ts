import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
    evalUiExpr,
    evalUiVisible,
    extractUiPlainText,
    interpolateUiText,
    resolveUiActionValue,
    type UiRenderSpec,
} from "../src/index.js";

const eq: typeof assert.equal = assert.equal;
const ok: typeof assert.ok = assert.ok;

describe("UiExpr", () => {
    it("evaluates arithmetic, comparisons, logic, ternary, state lookup, and functions", () => {
        const st = { a: 10, b: 4, flag: true, name: "dev", "nested.k": 7, ratio: 0.256 };
        const cases: readonly (readonly [string, unknown])[] = [
            ["", ""],
            ["1 + 2 * 3", 7],
            ["(1 + 2) * 3", 9],
            ["a - b + -2", 4],
            ["+b", 4],
            ["a / b", 2.5],
            ["a % b", 2],
            ["'hi ' + name", "hi dev"],
            ["a == 10", true],
            ["a != 10", false],
            ["b < a && a <= 10", true],
            ["b > a || flag", true],
            ["!flag", false],
            ["a > 5 ? 'big' : 'small'", "big"],
            ["b > 5 ? 1 : flag ? 2 : 3", 2],
            ["$state.a + state.b", 14],
            ["nested.k", 7],
            ["true", true],
            ["false", false],
            ["null", null],
            ["missing", undefined],
            ["round(3.14159, 2)", 3.14],
            ["fixed(3.1, 2)", "3.10"],
            ["pct(ratio, 1)", "25.6%"],
            ["min(5, 2, 9)", 2],
            ["max(5, 2, 9)", 9],
            ["sum(1, 2, 3, 4)", 10],
            ["avg(2, 4, 6)", 4],
            ["avg()", 0],
            ["clamp(15, 0, 10)", 10],
            ["abs(-42)", 42],
            ["fmt(12345)", "12,345"],
            ["unknownFn(1)", undefined],
        ];
        for (const [expr, expected] of cases) eq(evalUiExpr(expr, st), expected, expr);
    });

    it("handles division/modulo by zero and enforces no-eval prototype safety", () => {
        for (const [e, exp] of [
            ["10 / 0", 0],
            ["10 % 0", 0],
        ] as const)
            eq(evalUiExpr(e), exp, e);
        for (const expr of [
            "constructor",
            "__proto__",
            "toString",
            "hasOwnProperty",
            "globalThis",
            'eval("1+1")',
            "process.exit(1)",
            "1 + ; 2",
            "`template`",
            "a ? b",
        ])
            eq(evalUiExpr(expr, { a: 1 }), undefined, expr);
    });

    it("interpolates templates, evaluates visibility, and resolves action values", () => {
        const st = { x: 1, y: 3, show: true, hide: false };
        eq(interpolateUiText("plain text", st), "plain text");
        eq(
            interpolateUiText("sum={{x + y}} frac={{x / y}} miss={{z}}", st),
            "sum=4 frac=0.3333 miss=",
        );
        for (const [v, exp] of [
            [undefined, true],
            ["   ", true],
            ["show && x > 0", true],
            ["hide || x > 5", false],
        ] as const)
            eq(evalUiVisible(v, st), exp);
        for (const [v, ex, exp] of [
            ["fallback", undefined, "fallback"],
            [0, "x + y", 4],
            ["fb", "missing", "fb"],
        ] as const)
            eq(resolveUiActionValue(v, ex, st), exp);
    });

    it("extracts plain text across all UiNode kinds and strips script/style tags", () => {
        const spec: UiRenderSpec = {
            title: "Report {{ver}}",
            summary: "Overview",
            state: { ver: 2, pct: 80 },
            root: {
                type: "box",
                children: [
                    { type: "heading", text: "Header", subtitle: "Sub" },
                    { type: "text", text: "Progress {{pct}}%" },
                    { type: "badge", text: "OK" },
                    { type: "callout", title: "Note", text: "Check logs" },
                    { type: "code", code: "const n = 1;" },
                    { type: "image", src: "/img.png", alt: "ChartImg", caption: "Fig 1" },
                    { type: "metric", label: "Latency", value: "12ms", delta: "-3ms" },
                    {
                        type: "grid",
                        children: [
                            {
                                type: "table",
                                columns: [{ key: "k", label: "Key" }],
                                rows: [{ k: "alpha" }],
                            },
                            {
                                type: "chart",
                                chartType: "bar",
                                title: "Load",
                                labels: ["A", "B"],
                                series: [{ name: "CPU", values: [10, 20] }],
                            },
                        ],
                    },
                    {
                        type: "tabs",
                        tabs: [
                            {
                                id: "t1",
                                label: "TabOne",
                                children: [{ type: "progress", label: "Build", value: 50 }],
                            },
                        ],
                    },
                    {
                        type: "collapsible",
                        title: "More",
                        children: [
                            { type: "slider", label: "Budget", bind: "pct", min: 0, max: 100 },
                        ],
                    },
                    {
                        type: "html",
                        title: "Widget",
                        content: "<style>body{}</style><script>alert(1)</script><p>Safe HTML</p>",
                    },
                ],
            },
        };
        const text = extractUiPlainText(spec);
        for (const sub of [
            "Report 2",
            "Overview",
            "Header",
            "Progress 80%",
            "OK",
            "Note",
            "const n = 1;",
            "ChartImg",
            "Latency",
            "Key",
            "alpha",
            "CPU: 10, 20",
            "TabOne",
            "Build",
            "More",
            "Budget",
            "Safe HTML",
        ])
            ok(text.includes(sub), `Expected plain text to include "${sub}"`);
        ok(!text.includes("alert(1)") && !text.includes("body{}"));
    });
});
