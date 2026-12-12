export type ClientPlatform = "linux" | "macos" | "windows";

export function detectClientPlatform(): ClientPlatform {
    if (typeof navigator === "undefined") return "linux";
    const source = `${navigator.platform ?? ""} ${navigator.userAgent ?? ""}`.toLowerCase();
    if (source.includes("win")) return "windows";
    if (source.includes("mac")) return "macos";
    return "linux";
}
