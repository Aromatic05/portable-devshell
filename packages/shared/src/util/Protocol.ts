export const Protocol = Object.freeze({
    parseVersion(raw: string): readonly [number, number, number] | undefined {
        const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u.exec(raw.trim());
        if (match === null) return undefined;
        const version = [Number(match[1]), Number(match[2]), Number(match[3])] as const;
        return version.every(Number.isSafeInteger) ? version : undefined;
    },
    compareVersion(
        left: string | readonly [number, number, number],
        right: string | readonly [number, number, number],
    ): number {
        const a = typeof left === "string" ? Protocol.parseVersion(left) : left;
        const b = typeof right === "string" ? Protocol.parseVersion(right) : right;
        if (a === undefined || b === undefined) {
            throw new TypeError(
                `Invalid protocol version: ${a === undefined ? String(left) : String(right)}`,
            );
        }
        return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
    },
    isLoopbackHost(host: string): boolean {
        const normalized = host
            .trim()
            .toLowerCase()
            .replace(/^\[|\]$/gu, "");
        return normalized === "127.0.0.1" || normalized === "::1" || normalized === "localhost";
    },
    normalizeBasePath(
        value: string,
        options?: {
            readonly allowRoot?: boolean;
            readonly label?: string;
            readonly trim?: boolean;
        },
    ): string {
        const normalized = options?.trim ? value.trim() : value;
        const allowRoot = options?.allowRoot ?? false;
        const label = options?.label ?? "Control web basePath";
        if (!normalized.startsWith("/") || (!allowRoot && normalized === "/")) {
            throw new TypeError(
                `${label} must be an absolute${allowRoot ? "" : " non-root"} path.`,
            );
        }
        return normalized === "/" ? "/" : normalized.replace(/\/+$/u, "");
    },
    stripTrailingSlash(value: string): string {
        return value.replace(/\/+$/u, "");
    },
});
