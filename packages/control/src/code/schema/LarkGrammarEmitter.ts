import type { CodeObjectDescriptor } from "../Api.js";

/**
 * Pure DFA regex matching any valid JS identifier except exact "devshell"
 * (no PCRE lookahead, compatible with OpenAI llguidance / Rust regex-automata).
 */
const OTHER_IDENT_REGEX =
    "/(?:[A-Za-ce-z_$][A-Za-z0-9_$]*|d(?:[A-Za-df-z0-9_$][A-Za-z0-9_$]*)?|de(?:[A-Za-uw-z0-9_$][A-Za-z0-9_$]*)?|dev(?:[A-Za-rt-z0-9_$][A-Za-z0-9_$]*)?|devs(?:[A-Za-gi-z0-9_$][A-Za-z0-9_$]*)?|devsh(?:[A-Za-df-z0-9_$][A-Za-z0-9_$]*)?|devshe(?:[A-Za-km-z0-9_$][A-Za-z0-9_$]*)?|devshel(?:[A-Za-km-z0-9_$][A-Za-z0-9_$]*)?|devshell[A-Za-z0-9_$]+)/";

function quote(literal: string): string {
    return JSON.stringify(literal);
}

function uniqueSorted(values: readonly string[]): string[] {
    return [...new Set(values)].sort((a, b) => a.localeCompare(b));
}

function buildMemberRule(obj: CodeObjectDescriptor): string {
    const methodNames = uniqueSorted([
        ...obj.methods.map((method) => method.name),
        "help",
    ]);
    const methodUnion = methodNames.map(quote).join(" | ");
    const methodAccess = `"." WS? (${methodUnion}) WS? "("`;
    if (obj.callable === true) {
        return `${quote(obj.id)} WS? ( "(" | ${methodAccess} )`;
    }
    return `${quote(obj.id)} WS? ${methodAccess}`;
}

/**
 * Emits a global static island Lark CFG that leaves general JavaScript
 * unconstrained (preserving regexes, destructuring, arrow functions, variables,
 * etc.) while constraining every non-string, non-comment `devshell.<...>`
 * access to the global catalog of known object and method definitions.
 *
 * Intentionally decoupled from per-instance mounts, extension toggles, and
 * caller permissions so KV-cache / prefix grammar state remains byte-stable.
 */
export function emitCodeModeLarkGrammar(
    objects: readonly CodeObjectDescriptor[],
): string {
    const instanceObjects = objects
        .filter((obj) => obj.scopeLevel === "instance")
        .sort((a, b) => a.id.localeCompare(b.id));
    const controlObjects = objects
        .filter((obj) => obj.scopeLevel === "control")
        .sort((a, b) => a.id.localeCompare(b.id));
    const instanceFactoryObj = controlObjects.find((obj) => obj.id === "instance");
    const otherControlObjects = controlObjects.filter((obj) => obj.id !== "instance");

    const instanceBranches = instanceObjects.map(buildMemberRule);
    const controlBranches = otherControlObjects.map(buildMemberRule);

    const rootBranches: string[] = [
        '"help" WS? "("',
        '"ready" WS? "("',
        '"withWorkspace" WS? "("',
        '"name"',
        '"workspace"',
    ];

    if (instanceFactoryObj !== undefined) {
        const instanceControlMethods = uniqueSorted([
            ...instanceFactoryObj.methods.map((method) => method.name),
            "help",
        ]);
        const methodUnion = instanceControlMethods.map(quote).join(" | ");
        const chainedTail =
            instanceBranches.length > 0
                ? '( WS? "." WS? instance_handle_member )?'
                : '( WS? "." WS? instance_handle_builtin )?';
        rootBranches.push(
            `"instance" WS? ( "(" balanced_parens ")" ${chainedTail} | "." WS? (${methodUnion}) WS? "(" )`,
        );
    }

    if (instanceBranches.length > 0) {
        rootBranches.push("instance_ns_access");
    }
    if (controlBranches.length > 0) {
        rootBranches.push("control_ns_access");
    }

    const lines: string[] = [
        "// Global static DevShell Code Mode island grammar (llguidance-compatible Lark)",
        "start: WS? first_item item*",
        "",
        "first_item: devshell_access | DOUBLE_STRING | SINGLE_STRING | LINE_COMMENT | BLOCK_COMMENT | OTHER_IDENT | FIRST_OTHER",
        "item: devshell_access | DOUBLE_STRING | SINGLE_STRING | TEMPLATE | LINE_COMMENT | BLOCK_COMMENT | OTHER_IDENT | OTHER_CHAR | WS",
        "",
        'devshell_access: "devshell" WS? "." WS? (',
        ...rootBranches.map((branch, index) => `    ${index === 0 ? "  " : "| "}${branch}`),
        ")",
        "",
    ];

    if (instanceFactoryObj !== undefined) {
        lines.push(
            'instance_handle_builtin: "ready" WS? "(" | "withWorkspace" WS? "(" | "name" | "workspace"',
        );
        if (instanceBranches.length > 0) {
            lines.push(
                "instance_handle_member: instance_handle_builtin | instance_ns_access",
            );
        }
        lines.push(
            'balanced_parens: (devshell_access | DOUBLE_STRING | SINGLE_STRING | TEMPLATE | LINE_COMMENT | BLOCK_COMMENT | OTHER_IDENT | PAREN_CHAR | WS | "(" balanced_parens ")")*',
            "",
        );
    }

    if (instanceBranches.length > 0) {
        lines.push(
            "instance_ns_access:",
            ...instanceBranches.map(
                (branch, index) => `    ${index === 0 ? "  " : "| "}${branch}`,
            ),
            "",
        );
    }

    if (controlBranches.length > 0) {
        lines.push(
            "control_ns_access:",
            ...controlBranches.map(
                (branch, index) => `    ${index === 0 ? "  " : "| "}${branch}`,
            ),
            "",
        );
    }

    lines.push(
        'DOUBLE_STRING: /"(?:\\\\[\\s\\S]|[^"\\\\])*"/',
        "SINGLE_STRING: /'(?:\\\\[\\s\\S]|[^'\\\\])*'/",
        "TEMPLATE: /`(?:\\\\[\\s\\S]|[^`\\\\])*`/",
        "LINE_COMMENT: /\\/\\/[^\\n]*/",
        "BLOCK_COMMENT: /\\/\\*(?:[^*]|\\*+[^*\\/])*\\*+\\//",
        `OTHER_IDENT: ${OTHER_IDENT_REGEX}`,
        // Disallow backtick at the first non-whitespace byte so markdown ```js fences cannot open.
        'FIRST_OTHER: /[^A-Za-z_$\'"`\\s]/',
        'OTHER_CHAR: /[^A-Za-z_$\'"`\\s]/',
        'PAREN_CHAR: /[^A-Za-z_$\'"`\\s()]/',
        "WS: /\\s+/",
    );

    return lines.join("\n");
}
