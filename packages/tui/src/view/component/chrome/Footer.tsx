import { Box, Text } from "ink";
import stringWidth from "string-width";

import { takeTerminalWidth } from "../../../terminal/Text.js";

export interface TuiComponentFooterProps {
    columns?: number;
    text: string;
}

export function clampFooterText(text: string, columns?: number): string {
    if (columns === undefined) return text;
    const innerWidth = Math.max(1, Math.floor(columns) - 4);
    if (stringWidth(text) <= innerWidth) return text;
    if (innerWidth === 1) return "…";
    const prefix = takeTerminalWidth(text, innerWidth - 1);
    return stringWidth(prefix) > innerWidth - 1 ? "…" : `${prefix}…`;
}

export function TuiComponentFooter(props: TuiComponentFooterProps) {
    return (
        <Box borderStyle="single" height={3} paddingX={1} width={props.columns}>
            <Text wrap="truncate-end">{clampFooterText(props.text, props.columns)}</Text>
        </Box>
    );
}
