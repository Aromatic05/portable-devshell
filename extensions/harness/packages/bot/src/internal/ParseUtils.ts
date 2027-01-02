export const asObj = (v: unknown): Record<string, unknown> | undefined =>
    v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;

export const optStr = (v: unknown): string | undefined =>
    typeof v === "string" && v.trim() ? v.trim() : undefined;

export const rawStr = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

export const optBool = (v: unknown): boolean | undefined =>
    typeof v === "boolean" ? v : undefined;
