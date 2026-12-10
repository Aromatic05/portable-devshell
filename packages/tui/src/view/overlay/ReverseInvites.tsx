import { Box, Text } from "ink";
import type { ReverseInviteRecord } from "@portable-devshell/shared";

import {
    reverseInviteStatus,
    TUI_REVERSE_INVITE_TTL_PRESETS,
    type TuiReverseInviteFormState,
    type TuiReverseInvitesOverlay,
    type TuiReverseInviteStatus,
} from "../../state/Overlay.js";
import { wrapTerminalText } from "../../terminal/Public.js";

export interface TuiOverlayReverseInvitesProps {
    overlay: TuiReverseInvitesOverlay;
    viewportRows: number;
    width: number;
}

export function TuiOverlayReverseInvites(
    props: TuiOverlayReverseInvitesProps,
) {
    const { overlay, viewportRows, width } = props;
    const innerWidth = Math.max(1, width - 4);

    if (overlay.form !== undefined) {
        return (
            <CreateInviteForm
                form={overlay.form}
                innerWidth={innerWidth}
                width={width}
            />
        );
    }

    const headerExtra = overlay.loading
        ? " (loading...)"
        : ` (${overlay.invites.length})`;
    const reservedRows =
        4 +
        (overlay.error === undefined ? 0 : 1) +
        (overlay.status === undefined ? 0 : 1) +
        (overlay.invites.length > 0 ? 4 : 0);
    const listRows = Math.max(1, viewportRows - reservedRows);
    const selected = overlay.invites[overlay.selectedIndex];
    const windowStart = computeWindowStart(
        overlay.selectedIndex,
        overlay.invites.length,
        listRows,
    );
    const visibleInvites = overlay.invites.slice(
        windowStart,
        windowStart + listRows,
    );

    return (
        <Box
            borderColor="cyan"
            borderStyle="round"
            flexDirection="column"
            paddingX={1}
            width={width}
        >
            <Text bold>{`Reverse Invites${headerExtra}`}</Text>
            {overlay.error !== undefined ? (
                <Text color="red">{`Error: ${overlay.error}`}</Text>
            ) : null}
            {overlay.status !== undefined ? (
                <Text color="yellow">{overlay.status}</Text>
            ) : null}
            {overlay.loading && overlay.invites.length === 0 ? (
                <Text color="cyan">Loading reverse invites...</Text>
            ) : overlay.invites.length === 0 ? (
                <Text dimColor>
                    No reverse invites found. Press c to create one.
                </Text>
            ) : (
                <Box flexDirection="column">
                    {visibleInvites.map((invite, offset) => {
                        const index = windowStart + offset;
                        const isSelected = index === overlay.selectedIndex;
                        const status = reverseInviteStatus(invite);
                        const rowText = formatInviteRow(invite, status);
                        const display =
                            rowText.length > innerWidth
                                ? `${rowText.slice(0, Math.max(1, innerWidth - 1))}…`
                                : rowText;
                        return (
                            <Text
                                backgroundColor={
                                    isSelected ? "cyan" : undefined
                                }
                                color={
                                    isSelected
                                        ? "black"
                                        : inviteStatusColor(status)
                                }
                                key={invite.inviteId}
                            >
                                {display}
                            </Text>
                        );
                    })}
                </Box>
            )}
            {selected !== undefined ? (
                <Box flexDirection="column" marginTop={1}>
                    {formatSelectedInviteDetails(selected, innerWidth).map(
                        (line, idx) => (
                            <Text dimColor={idx > 0} key={idx}>
                                {line}
                            </Text>
                        ),
                    )}
                </Box>
            ) : null}
            <Text dimColor>
                ↑↓/jk select · c create · x revoke · r refresh · Esc close
            </Text>
        </Box>
    );
}

function CreateInviteForm(props: {
    form: TuiReverseInviteFormState;
    innerWidth: number;
    width: number;
}) {
    const { form, width } = props;
    const ttlNumber = Number.parseInt(form.ttlSeconds.trim(), 10);
    const matchingPreset = TUI_REVERSE_INVITE_TTL_PRESETS.find(
        (preset) => preset.seconds === ttlNumber,
    );
    const presetLabels = TUI_REVERSE_INVITE_TTL_PRESETS.map((preset) =>
        preset.seconds === ttlNumber ? `[${preset.label}]` : preset.label,
    ).join(" / ");

    return (
        <Box
            borderColor="cyan"
            borderStyle="round"
            flexDirection="column"
            paddingX={1}
            width={width}
        >
            <Text bold>Create Reverse Invite</Text>
            <Text dimColor>
                Generate a time-limited invite to enroll remote Reverse workers.
            </Text>
            <FormFieldLine
                focused={form.focusedField === "label"}
                label="Label (optional)"
                placeholder="e.g. macbook or lab-nodes"
                value={form.label}
            />
            <FormFieldLine
                focused={form.focusedField === "maxUses"}
                label="Max uses (1-100)"
                value={form.maxUses}
            />
            <FormFieldLine
                focused={form.focusedField === "ttlSeconds"}
                label="TTL seconds"
                suffix={
                    matchingPreset === undefined
                        ? ` (${presetLabels})`
                        : ` (${matchingPreset.label} · ${presetLabels})`
                }
                value={form.ttlSeconds}
            />
            {form.submitting === true ? (
                <Text color="cyan">Creating invite...</Text>
            ) : null}
            {form.error !== undefined ? (
                <Text color="red">{`Error: ${form.error}`}</Text>
            ) : null}
            <Text dimColor>
                Tab/↑↓ field · ←→ preset/step · Enter create · Esc back
            </Text>
        </Box>
    );
}

function FormFieldLine(props: {
    focused: boolean;
    label: string;
    placeholder?: string;
    suffix?: string;
    value: string;
}) {
    const prefix = props.focused ? "> " : "  ";
    const displayValue =
        props.value.length > 0
            ? props.value
            : props.focused
              ? ""
              : (props.placeholder ?? "-");
    const cursor = props.focused ? "█" : "";
    return (
        <Text
            bold={props.focused}
            color={props.focused ? "cyan" : undefined}
        >{`${prefix}${props.label}: ${displayValue}${cursor}${props.suffix ?? ""}`}</Text>
    );
}

function formatInviteRow(
    invite: ReverseInviteRecord,
    status: TuiReverseInviteStatus,
): string {
    const label = invite.label ?? "-";
    const devices =
        invite.enrolledInstances.length === 0
            ? "-"
            : invite.enrolledInstances.join(", ");
    return `${invite.inviteId} | ${label} | ${status} | ${invite.usedCount}/${invite.maxUses} | exp ${invite.expiresAt} | devices: ${devices}`;
}

function formatSelectedInviteDetails(
    invite: ReverseInviteRecord,
    width: number,
): string[] {
    const status = reverseInviteStatus(invite);
    const enrolled =
        invite.enrolledInstances.length === 0
            ? "none"
            : invite.enrolledInstances.join(", ");
    const lines = [
        `Selected: ${invite.inviteId} (${invite.label ?? "-"}) · ${status} · uses ${invite.usedCount}/${invite.maxUses}`,
        `Expires: ${invite.expiresAt} · Enrolled: ${enrolled}`,
    ];
    return lines.flatMap((line) => wrapTerminalText(line, width)).slice(0, 3);
}

function inviteStatusColor(
    status: TuiReverseInviteStatus,
): "green" | "red" | "yellow" | "gray" {
    switch (status) {
        case "active":
            return "green";
        case "revoked":
            return "red";
        case "expired":
            return "yellow";
        case "exhausted":
            return "gray";
    }
}

function computeWindowStart(
    selectedIndex: number,
    total: number,
    rows: number,
): number {
    if (total <= rows) return 0;
    return Math.max(0, Math.min(selectedIndex - rows + 1, total - rows));
}
