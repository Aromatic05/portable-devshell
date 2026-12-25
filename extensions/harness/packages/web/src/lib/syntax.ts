export type SyntaxTokenKind = "plain" | "kw" | "str" | "com" | "num" | "type" | "op";

export interface SyntaxToken {
    kind: SyntaxTokenKind;
    value: string;
}

const COMMON_KEYWORDS = new Set([
    "abstract",
    "and",
    "as",
    "async",
    "await",
    "break",
    "case",
    "catch",
    "class",
    "const",
    "continue",
    "debugger",
    "def",
    "default",
    "defer",
    "del",
    "delete",
    "do",
    "elif",
    "else",
    "enum",
    "except",
    "export",
    "extends",
    "false",
    "finally",
    "fn",
    "for",
    "from",
    "func",
    "function",
    "go",
    "if",
    "impl",
    "import",
    "in",
    "instanceof",
    "interface",
    "is",
    "lambda",
    "let",
    "local",
    "match",
    "mod",
    "mut",
    "namespace",
    "new",
    "nil",
    "none",
    "not",
    "null",
    "of",
    "or",
    "override",
    "package",
    "pass",
    "private",
    "protected",
    "pub",
    "public",
    "raise",
    "readonly",
    "return",
    "select",
    "self",
    "static",
    "struct",
    "super",
    "switch",
    "then",
    "this",
    "throw",
    "trait",
    "true",
    "try",
    "type",
    "typeof",
    "undefined",
    "use",
    "var",
    "void",
    "where",
    "while",
    "with",
    "yield",
    "fi",
    "done",
    "esac",
    "SELECT",
    "FROM",
    "WHERE",
    "INSERT",
    "INTO",
    "UPDATE",
    "DELETE",
    "CREATE",
    "TABLE",
    "INDEX",
    "JOIN",
    "LEFT",
    "RIGHT",
    "ORDER",
    "BY",
    "GROUP",
    "LIMIT",
]);

const BUILTIN_TYPES = new Set([
    "string",
    "number",
    "boolean",
    "unknown",
    "never",
    "object",
    "symbol",
    "bigint",
    "void",
    "Promise",
    "Record",
    "Array",
    "Map",
    "Set",
    "Readonly",
    "ReadonlyArray",
    "ReadonlySet",
    "Partial",
    "Required",
    "Pick",
    "Omit",
    "ReactNode",
    "JSX",
    "Error",
    "Date",
    "RegExp",
    "URL",
    "int",
    "float",
    "str",
    "bool",
    "dict",
    "list",
    "tuple",
    "usize",
    "isize",
    "u8",
    "u16",
    "u32",
    "u64",
    "i32",
    "i64",
    "f64",
    "Option",
    "Result",
    "Vec",
    "String",
]);

function usesHashComments(lang: string): boolean {
    const lower = lang.toLowerCase();
    return (
        lower === "sh" ||
        lower === "bash" ||
        lower === "zsh" ||
        lower === "shell" ||
        lower === "py" ||
        lower === "python" ||
        lower === "yml" ||
        lower === "yaml" ||
        lower === "toml" ||
        lower === "rb" ||
        lower === "ruby" ||
        lower === "dockerfile" ||
        lower === "makefile"
    );
}

function isIdentStart(ch: string): boolean {
    return (
        (ch >= "a" && ch <= "z") ||
        (ch >= "A" && ch <= "Z") ||
        ch === "_" ||
        ch === "$" ||
        ch === "@"
    );
}

function isIdentChar(ch: string): boolean {
    return isIdentStart(ch) || (ch >= "0" && ch <= "9") || ch === "-";
}

function isDigit(ch: string): boolean {
    return ch >= "0" && ch <= "9";
}

function pushToken(tokens: SyntaxToken[], kind: SyntaxTokenKind, value: string): void {
    if (value.length === 0) {
        return;
    }
    const prev = tokens[tokens.length - 1];
    if (prev !== undefined && prev.kind === kind) {
        prev.value += value;
        return;
    }
    tokens.push({ kind, value });
}

export function tokenizeLine(line: string, lang: string = ""): SyntaxToken[] {
    if (line.length === 0) {
        return [];
    }
    const tokens: SyntaxToken[] = [];
    const hashComments = usesHashComments(lang);
    const isJson = lang.toLowerCase() === "json" || lang.toLowerCase() === "jsonc";
    let i = 0;

    while (i < line.length) {
        const ch = line[i];
        const next = line[i + 1];

        // Single-line comments: // or # or -- (sql)
        if (ch === "/" && next === "/") {
            pushToken(tokens, "com", line.slice(i));
            break;
        }
        if (ch === "/" && next === "*") {
            const end = line.indexOf("*/", i + 2);
            if (end === -1) {
                pushToken(tokens, "com", line.slice(i));
                break;
            }
            pushToken(tokens, "com", line.slice(i, end + 2));
            i = end + 2;
            continue;
        }
        if (hashComments && ch === "#") {
            pushToken(tokens, "com", line.slice(i));
            break;
        }
        if (lang.toLowerCase() === "sql" && ch === "-" && next === "-") {
            pushToken(tokens, "com", line.slice(i));
            break;
        }

        // Strings: ", ', `
        if (ch === '"' || ch === "'" || ch === "`") {
            let j = i + 1;
            while (j < line.length) {
                if (line[j] === "\\" && j + 1 < line.length) {
                    j += 2;
                    continue;
                }
                if (line[j] === ch) {
                    j += 1;
                    break;
                }
                j += 1;
            }
            const strVal = line.slice(i, j);
            // In JSON, distinguish property keys from string values slightly via type color
            if (isJson) {
                let k = j;
                while (k < line.length && line[k] === " ") {
                    k += 1;
                }
                pushToken(tokens, line[k] === ":" ? "type" : "str", strVal);
            } else {
                pushToken(tokens, "str", strVal);
            }
            i = j;
            continue;
        }

        // Numbers
        if (isDigit(ch) && (i === 0 || !isIdentChar(line[i - 1]))) {
            let j = i + 1;
            while (
                j < line.length &&
                (isDigit(line[j]) ||
                    line[j] === "." ||
                    line[j] === "_" ||
                    line[j] === "x" ||
                    line[j] === "X" ||
                    (line[j] >= "a" && line[j] <= "f") ||
                    (line[j] >= "A" && line[j] <= "F"))
            ) {
                j += 1;
            }
            pushToken(tokens, "num", line.slice(i, j));
            i = j;
            continue;
        }

        // Identifiers, keywords, types, decorators
        if (isIdentStart(ch)) {
            let j = i + 1;
            while (j < line.length && isIdentChar(line[j]) && line[j] !== "-") {
                j += 1;
            }
            const word = line.slice(i, j);
            if (ch === "@") {
                pushToken(tokens, "type", word);
            } else if (COMMON_KEYWORDS.has(word)) {
                pushToken(tokens, "kw", word);
            } else if (
                BUILTIN_TYPES.has(word) ||
                (word.length >= 2 &&
                    word[0] >= "A" &&
                    word[0] <= "Z" &&
                    /[a-z]/u.test(word.slice(1)))
            ) {
                pushToken(tokens, "type", word);
            } else {
                pushToken(tokens, "plain", word);
            }
            i = j;
            continue;
        }

        // Punctuation / Operators
        if ("=+-*/<>!&|?:;{}()[].,".includes(ch)) {
            pushToken(tokens, "op", ch);
            i += 1;
            continue;
        }

        pushToken(tokens, "plain", ch);
        i += 1;
    }

    return tokens;
}

export function inferLanguageFromPath(filePath: string): string {
    const dot = filePath.lastIndexOf(".");
    if (dot === -1) {
        const lower = filePath.toLowerCase();
        if (lower.endsWith("dockerfile")) return "dockerfile";
        if (lower.endsWith("makefile")) return "makefile";
        return "";
    }
    return filePath.slice(dot + 1).toLowerCase();
}
