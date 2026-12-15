import { Box, Text } from "ink";
import type { ReverseMigrationDirective } from "@portable-devshell/shared";

import type {
    TuiReverseMigrationFormState,
    TuiReverseMigrationOverlay,
} from "../../state/Overlay.js";
import { overlayTextWithCursor } from "../../layout/Overlay.js";
import { wrapTerminalText } from "../../terminal/Public.js";

export interface TuiOverlayReverseMigrationProps {
    overlay: TuiReverseMigrationOverlay;
    viewportRows: number;
    width: number;
}

export function TuiOverlayReverseMigration(
    props: TuiOverlayReverseMigrationProps,
) {
    const { overlay, viewportRows, width } = props;
    const innerWidth = Math.max(1, width - 4);

    if (overlay.form !== undefined) {
        return <StartMigrationForm form={overlay.form} width={width} />;
    }

    const headerExtra = overlay.loading ? " (loading...)" : "";
    const reservedRows =
        4 +
        (overlay.error === undefined ? 0 : 1) +
        (overlay.status === undefined ? 0 : 1);
    const bodyRows = Math.max(1, viewportRows - reservedRows);

    const migration = overlay.migration;
    const bodyLines =
        migration === undefined
            ? [overlay.loading ? "Loading migration status..." : "Migration status unavailable. Press r to retry."]
            : migration === null
              ? [
                    "No active migration.",
                    "Press s to start moving registered Reverse workers to a new Control URL.",
                ]
              : formatMigrationStatusLines(migration);

    const wrapped = bodyLines.flatMap((line) =>
        wrapTerminalText(line, innerWidth),
    );
    const maxOffset = Math.max(0, wrapped.length - bodyRows);
    const offset = Math.min(Math.max(0, overlay.scrollOffset), maxOffset);
    const visibleLines = wrapped.slice(offset, offset + bodyRows);
    const scrollable = wrapped.length > bodyRows;

    return (
        <Box
            borderColor="cyan"
            borderStyle="round"
            flexDirection="column"
            paddingX={1}
            width={width}
        >
            <Text bold>{`Reverse Control Address Migration${headerExtra}`}</Text>
            {overlay.error !== undefined ? (
                <Text color="red">{`Error: ${overlay.error}`}</Text>
            ) : null}
            {overlay.status !== undefined ? (
                <Text color="yellow">{overlay.status}</Text>
            ) : null}
            <Box flexDirection="column">
                {visibleLines.map((line, index) => (
                    <Text
                        color={lineTone(line)}
                        key={`${offset + index}:${line}`}
                    >
                        {line}
                    </Text>
                ))}
            </Box>
            {scrollable ? (
                <Text dimColor>{`Scroll ${offset + 1}-${offset + visibleLines.length}/${wrapped.length}`}</Text>
            ) : null}
            <Text dimColor>
                {overlay.loading || migration === undefined
                    ? "r refresh · Esc close"
                    : migration === null
                      ? "s start migration · r refresh · Esc close"
                      : "x cancel migration · r refresh · ↑↓/PgUp/PgDn scroll · Esc close"}
            </Text>
        </Box>
    );
}

function StartMigrationForm(props: {
    form: TuiReverseMigrationFormState;
    width: number;
}) {
    const { form, width } = props;
    return (
        <Box
            borderColor="cyan"
            borderStyle="round"
            flexDirection="column"
            paddingX={1}
            width={width}
        >
            <Text bold>Start Control Address Migration</Text>
            <Text dimColor>
                Keep the old Control address reachable until devices confirm the
                new address.
            </Text>
            <FormFieldLine
                cursor={form.cursor}
                focused={form.focusedField === "controllerUrl"}
                label="New Control URL (required)"
                placeholder="https://control.example"
                value={form.controllerUrl}
            />
            <FormFieldLine
                cursor={form.cursor}
                focused={form.focusedField === "spkiSha256"}
                label="SPKI SHA-256 (optional)"
                placeholder="leave blank if unchanged"
                value={form.spkiSha256}
            />
            {form.error !== undefined ? (
                <Text color="red">{`Error: ${form.error}`}</Text>
            ) : null}
            <Text dimColor>
                Tab/↑↓ field · Enter review & confirm · Esc back
            </Text>
        </Box>
    );
}

function FormFieldLine(props: {
    cursor?: number;
    focused: boolean;
    label: string;
    placeholder?: string;
    value: string;
}) {
    const prefix = props.focused ? "> " : "  ";
    const displayValue = props.focused
        ? overlayTextWithCursor(props.value, props.cursor)
        : props.value || props.placeholder || "-";
    return (
        <Text
            bold={props.focused}
            color={props.focused ? "cyan" : undefined}
        >{`${prefix}${props.label}: ${displayValue}`}</Text>
    );
}

export function formatMigrationStatusLines(
    migration: ReverseMigrationDirective,
): string[] {
    const completed = migration.completedInstances;
    const failedEntries = Object.entries(migration.failedInstances);
    const pending = migration.targetInstances?.filter(
        (name) =>
            !completed.includes(name) && !(name in migration.failedInstances),
    );
    const lines = [
        `Migration ID: ${migration.migrationId}`,
        `Controller URL: ${migration.controllerUrl}`,
        ...(migration.spkiSha256 === undefined
            ? []
            : [`SPKI SHA-256: ${migration.spkiSha256}`]),
        `Created: ${migration.createdAt}`,
        `Completed (${completed.length}${migration.targetInstances === undefined ? "" : `/${migration.targetInstances.length}`}): ${completed.length === 0 ? "none" : completed.join(", ")}`,
        `Pending (${pending === undefined ? "?" : pending.length}): ${pending === undefined ? "Unknown (legacy directive)" : pending.length === 0 ? "none" : pending.join(", ")}`,
        `Failed (${failedEntries.length}): ${failedEntries.length === 0 ? "none" : ""}`,
        ...failedEntries.map(([instance, reason]) => `  - ${instance}: ${reason}`),
    ];
    return lines;
}

function lineTone(line: string): "red" | "green" | undefined {
    if (line.startsWith("  - ") || line.startsWith("Failed (")) {
        if (!line.includes("(0)")) return "red";
    }
    if (line.startsWith("Completed (") && !line.includes("(0")) {
        return "green";
    }
    return undefined;
}
