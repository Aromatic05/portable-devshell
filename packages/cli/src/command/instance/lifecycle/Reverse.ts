import type {
    ReverseDeviceCodeResult,
    ReverseInviteCreateResult,
    ReverseInviteRecord,
    ReverseMigrationDirective,
} from "@portable-devshell/shared";

export function renderReverseDeviceCode(
    result: ReverseDeviceCodeResult,
): string {
    return [
        `instance: ${result.instance}`,
        `device code: ${result.deviceCode}`,
        `expires: ${result.expiresAt}`,
        `enroll: devshell-worker enroll --controller ${result.controllerUrl} --instance ${result.instance} --device-code ${result.deviceCode}`,
        `If this code expires, rerun: devshell instance device-code ${result.instance}`,
        "",
    ].join("\n");
}

export function renderReverseTokenRotation(result: {
    deviceToken: string;
    instance: string;
}): string {
    return [
        `instance: ${result.instance}`,
        "device token rotated",
        `new device token: ${result.deviceToken}`,
        "Update the remote worker credential before reconnecting.",
        "",
    ].join("\n");
}

export function renderReverseTokenRevocation(result: {
    instance: string;
    revoked: true;
}): string {
    return `instance: ${result.instance}\ndevice token revoked\n`;
}

export function renderReverseInviteList(
    invites: readonly ReverseInviteRecord[],
    nowMs = Date.now(),
): string {
    if (invites.length === 0) {
        return "No reverse invites.\n";
    }
    const lines = invites.map((invite) => {
        const parts = [
            invite.inviteId,
            resolveReverseInviteStatus(invite, nowMs),
            `prefix=${invite.codePrefix}`,
            `uses=${invite.usedCount}/${invite.maxUses}`,
            `expires=${invite.expiresAt}`,
        ];
        if (invite.label !== undefined && invite.label.length > 0) {
            parts.push(`label=${invite.label}`);
        }
        if (invite.enrolledInstances.length > 0) {
            parts.push(`enrolled=${invite.enrolledInstances.join(",")}`);
        }
        return parts.join("\t");
    });
    return `${lines.join("\n")}\n`;
}

export function renderReverseInviteCreate(
    result: ReverseInviteCreateResult,
): string {
    const lines = [
        `inviteId: ${result.invite.inviteId}`,
        `inviteCode: ${result.inviteCode}`,
        `controllerUrl: ${result.controllerUrl}`,
        `expiresAt: ${result.invite.expiresAt}`,
        `maxUses: ${result.invite.maxUses}`,
    ];
    if (result.invite.label !== undefined && result.invite.label.length > 0) {
        lines.push(`label: ${result.invite.label}`);
    }
    if (result.shareUrl !== undefined && result.shareUrl.length > 0) {
        lines.push(`shareUrl: ${result.shareUrl}`);
    }
    lines.push(
        "enroll commands:",
        `  linux: ${result.commands.linux}`,
        `  macos: ${result.commands.macos}`,
        `  windows: ${result.commands.windows}`,
    );
    return `${lines.join("\n")}\n`;
}

export function renderReverseInviteRevoke(result: {
    inviteId: string;
    revoked: true;
}): string {
    return [
        `inviteId: ${result.inviteId}`,
        `revoked: ${result.revoked}`,
        "",
    ].join("\n");
}

export function renderReverseMigrationStatus(
    migration: ReverseMigrationDirective | null,
): string {
    if (migration === null) {
        return "No active reverse migration.\n";
    }
    return `${renderReverseMigrationLines(migration).join("\n")}\n`;
}

export function renderReverseMigrationStart(
    migration: ReverseMigrationDirective,
): string {
    return [
        "Reverse migration started.",
        ...renderReverseMigrationLines(migration),
        "Keep the old controller address available until all devices confirm migration.",
        "",
    ].join("\n");
}

export function renderReverseMigrationCancel(result: {
    cancelled: boolean;
    migrationId?: string;
}): string {
    if (!result.cancelled) {
        return "No active reverse migration to cancel.\n";
    }
    const lines = ["Reverse migration cancelled."];
    if (result.migrationId !== undefined && result.migrationId.length > 0) {
        lines.push(`migrationId: ${result.migrationId}`);
    }
    return `${lines.join("\n")}\n`;
}

function resolveReverseInviteStatus(
    invite: ReverseInviteRecord,
    nowMs: number,
): "revoked" | "expired" | "exhausted" | "active" {
    if (invite.revoked) return "revoked";
    if (Date.parse(invite.expiresAt) <= nowMs) return "expired";
    if (invite.usedCount >= invite.maxUses) return "exhausted";
    return "active";
}

function renderReverseMigrationLines(
    migration: ReverseMigrationDirective,
): string[] {
    const completedSet = new Set(migration.completedInstances);
    const failedEntries = Object.entries(migration.failedInstances).sort(
        ([left], [right]) => left.localeCompare(right),
    );
    const failedSet = new Set(failedEntries.map(([instance]) => instance));
    const pendingInstances = (migration.targetInstances ?? []).filter(
        (instance) => !completedSet.has(instance) && !failedSet.has(instance),
    );
    const lines = [
        `migrationId: ${migration.migrationId}`,
        `controllerUrl: ${migration.controllerUrl}`,
    ];
    if (migration.spkiSha256 !== undefined && migration.spkiSha256.length > 0) {
        lines.push(`spkiSha256: ${migration.spkiSha256}`);
    }
    lines.push(
        `createdAt: ${migration.createdAt}`,
        `completedInstances: ${migration.completedInstances.length > 0 ? migration.completedInstances.join(", ") : "-"}`,
        `pendingInstances: ${pendingInstances.length > 0 ? pendingInstances.join(", ") : "-"}`,
    );
    if (failedEntries.length === 0) {
        lines.push("failedInstances: -");
    } else {
        lines.push("failedInstances:");
        for (const [instance, error] of failedEntries) {
            lines.push(`  ${instance}: ${error}`);
        }
    }
    return lines;
}
