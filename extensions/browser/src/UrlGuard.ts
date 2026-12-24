import {
    assertSafeBrowserUrl,
    assertSafeUrl as assertSafeUrlCore,
    assertSafeUrlSync as assertSafeUrlSyncCore,
    assertSafeWebSocketUrl,
    isHostAllowlisted,
    isPrivateOrReservedIp,
    parseIpv6Hextets,
    type SafeUrlAsyncResult,
    type SafeUrlCheckOptions,
    type SafeUrlSyncResult,
} from "@portable-devshell/shared";

export {
    assertSafeBrowserUrl,
    assertSafeWebSocketUrl,
    isHostAllowlisted,
    isPrivateOrReservedIp,
    parseIpv6Hextets,
    type SafeUrlAsyncResult,
    type SafeUrlCheckOptions,
    type SafeUrlSyncResult,
};

export function assertSafeUrlSync(
    rawUrl: string,
    options: SafeUrlCheckOptions = {},
): SafeUrlSyncResult {
    return assertSafeUrlSyncCore(rawUrl, { ...options, mode: "browser" });
}

export async function assertSafeUrl(
    rawUrl: string,
    options: SafeUrlCheckOptions = {},
): Promise<SafeUrlAsyncResult> {
    return await assertSafeUrlCore(rawUrl, { ...options, mode: "browser" });
}
