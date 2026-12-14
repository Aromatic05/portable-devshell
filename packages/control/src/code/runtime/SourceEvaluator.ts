import { tokenizer, tokTypes } from "acorn";
import type {
    QuickJSContext,
    QuickJSHandle,
} from "quickjs-emscripten";

const JS_EVAL_TYPE_GLOBAL = 0;
const JS_EVAL_FLAG_STRICT = 1 << 3;
const JS_EVAL_FLAG_COMPILE_ONLY = 1 << 5;
const JS_EVAL_FLAG_ASYNC = 1 << 7; // QuickJS-NG native top-level await + completion value

export type SourceEvaluationResult =
    | { error: QuickJSHandle; unwrapValueProp?: undefined; value?: undefined }
    | { error?: undefined; unwrapValueProp: boolean; value: QuickJSHandle };

// Only strip statement terminators from the object expression probe. QuickJS
// still compiles the original source for scripts, including labeled blocks.
function objectExpressionSource(source: string): string {
    if (!source.includes(";") || !source.includes("{")) return source;
    const tokens = tokenizer(source, { ecmaVersion: "latest", allowAwaitOutsideFunction: true });
    try {
        if (tokens.getToken().type !== tokTypes.braceL) return source;
        let end = 0;
        for (const token of tokens) {
            if (token.type !== tokTypes.semi) end = token.type === tokTypes.braceR ? token.end : 0;
        }
        return end === 0 ? source : source.slice(0, end);
    } catch (error) {
        // Leave syntax diagnostics to QuickJS, which owns the script grammar.
        if (error instanceof SyntaxError) return source;
        throw error;
    }
}

export function evaluateUserSource(
    vm: QuickJSContext,
    source: string,
    filename: string,
): SourceEvaluationResult {
    const trimmed = source.trim();
    if (trimmed.length === 0) {
        const empty = vm.evalCode(
            "Promise.resolve(undefined)",
            filename,
            JS_EVAL_TYPE_GLOBAL | JS_EVAL_FLAG_STRICT,
        );
        return empty.error !== undefined
            ? { error: empty.error }
            : { unwrapValueProp: false, value: empty.value };
    }

    const asyncFlags =
        JS_EVAL_TYPE_GLOBAL |
        JS_EVAL_FLAG_STRICT |
        JS_EVAL_FLAG_ASYNC;

    // 1. Single object/expression literal (e.g. `{ ok: true }` or `await devshell.instance.list()`)
    const expression = `(${objectExpressionSource(source)}\n)`; // A trailing // comment must not consume the closing parenthesis.
    const exprCheck = vm.evalCode(
        expression,
        filename,
        asyncFlags | JS_EVAL_FLAG_COMPILE_ONLY,
    );
    if (exprCheck.error === undefined) {
        exprCheck.value.dispose();
        const evaluated = vm.evalCode(expression, filename, asyncFlags);
        return evaluated.error !== undefined
            ? { error: evaluated.error }
            : { unwrapValueProp: true, value: evaluated.value };
    }
    exprCheck.error.dispose();

    // 2. Multi-statement script without top-level `return`: native QuickJS async completion value
    const scriptCheck = vm.evalCode(
        source,
        filename,
        asyncFlags | JS_EVAL_FLAG_COMPILE_ONLY,
    );
    if (scriptCheck.error === undefined) {
        scriptCheck.value.dispose();
        const evaluated = vm.evalCode(source, filename, asyncFlags);
        return evaluated.error !== undefined
            ? { error: evaluated.error }
            : { unwrapValueProp: true, value: evaluated.value };
    }
    scriptCheck.error.dispose();

    // 3. Script using top-level `return`: wrap in async IIFE
    const wrapped = `(async () => {\n${source}\n})()`;
    const evaluated = vm.evalCode(
        wrapped,
        filename,
        JS_EVAL_TYPE_GLOBAL | JS_EVAL_FLAG_STRICT,
    );
    return evaluated.error !== undefined
        ? { error: evaluated.error }
        : { unwrapValueProp: false, value: evaluated.value };
}
