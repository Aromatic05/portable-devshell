import type { ReverseInviteCreateResult } from "./Model.js";

export function isReverseInviteCode(code: string): boolean {
    return /^inv_[A-Za-z0-9_-]{32}$/u.test(code) && code.length === 36;
}

export function reverseInviteCommands(
    inviteCode: string,
    controllerUrl: string,
): ReverseInviteCreateResult["commands"] {
    if (!isReverseInviteCode(inviteCode)) {
        throw new TypeError("Invalid Reverse Invite code.");
    }
    const url = new URL(controllerUrl);
    if (
        (url.protocol !== "https:" && url.protocol !== "http:") ||
        url.username !== "" ||
        url.password !== "" ||
        url.search !== "" ||
        url.hash !== ""
    ) {
        throw new TypeError("Invalid Reverse enrollment URL.");
    }
    const base = url.href.replace(/\/+$/u, "");
    const unix = `DEVSHELL_INVITE_CODE='${inviteCode}' devshell-worker enroll --controller '${base.replaceAll("'", "'\\''")}'`;
    return {
        linux: unix,
        macos: unix,
        windows: `$env:DEVSHELL_INVITE_CODE='${inviteCode}'; devshell-worker enroll --controller '${base.replaceAll("'", "''")}'`,
    };
}
