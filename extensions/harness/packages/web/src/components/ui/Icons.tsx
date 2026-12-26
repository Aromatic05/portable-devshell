import type { DriverKind } from "@portable-devshell/harness-contracts";
import type { SVGProps } from "react";

interface IconProps extends SVGProps<SVGSVGElement> {
    size?: number;
}

const BASE = {
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 1.65,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    "aria-hidden": true as const,
};

function renderSpec(spec: string) {
    return spec.split("|").map((tok, i) => {
        if (tok.startsWith("c:")) {
            const [cx, cy, r, f] = tok.slice(2).split(",");
            return (
                <circle
                    key={i}
                    cx={cx}
                    cy={cy}
                    r={r}
                    fill={f}
                    stroke={f === "currentColor" ? "none" : undefined}
                />
            );
        }
        if (tok.startsWith("r:")) {
            const [x, y, w, h, rx, f] = tok.slice(2).split(",");
            return (
                <rect
                    key={i}
                    x={x}
                    y={y}
                    width={w}
                    height={h}
                    rx={rx}
                    fill={f}
                    stroke={f === "currentColor" ? "none" : undefined}
                />
            );
        }
        if (tok.startsWith("pf:"))
            return <path key={i} d={tok.slice(3)} fill="currentColor" stroke="none" />;
        return <path key={i} d={tok} />;
    });
}

const mk = (row: string) => {
    const colon = row.indexOf(":");
    const def = Number(row.slice(0, colon));
    const spec = row.slice(colon + 1);
    return function Icon({ size = def, ...rest }: IconProps) {
        return (
            <svg width={size} height={size} {...BASE} {...rest}>
                {renderSpec(spec)}
            </svg>
        );
    };
};

export function HarnessLogo({ size = 18 }: IconProps) {
    return (
        <svg width={size} height={size} viewBox="0 0 32 32" fill="none" aria-hidden="true">
            <rect width="32" height="32" rx="8" fill="var(--bg-elevated)" />
            <rect
                x="1"
                y="1"
                width="30"
                height="30"
                rx="7"
                stroke="var(--border-strong)"
                strokeWidth="1.5"
            />
            <path
                d="M9.5 11.5L15 16L9.5 20.5"
                stroke="var(--text-primary)"
                strokeWidth="2.25"
                strokeLinecap="round"
                strokeLinejoin="round"
            />
            <path
                d="M16.5 20.5H22.5"
                stroke="var(--accent-blue)"
                strokeWidth="2.25"
                strokeLinecap="round"
            />
            <circle cx="22" cy="11.5" r="2" fill="var(--accent-blue)" />
        </svg>
    );
}

export interface ProviderGlyphProps {
    driver: DriverKind;
    hint?: string;
    accountTag?: string;
    size?: number;
}

const GLYPHS: Record<string, string> = {
    native: "M12 2.8L20 7.4V16.6L12 21.2L4 16.6V7.4L12 2.8Z|M12 7.2L15.4 12L12 16.8L8.6 12L12 7.2Z",
    claude: "M12 3V21M3 12H21M5.6 5.6L18.4 18.4M18.4 5.6L5.6 18.4|c:12,12,2.1,currentColor",
    codex: "M12 3L19.5 7.3V16.7L12 21L4.5 16.7V7.3L12 3Z|M9 9.5L12 12L9 14.5M12.5 14.5H15.5",
    agy: "M12 3L20.5 18.5H3.5L12 3Z|M7.5 14.5C9.4 12.2 14.6 12.2 16.5 14.5",
    acp: "c:6.5,7.5,2.5|c:17.5,7.5,2.5|c:12,17.5,2.5|M8.7 8.8L10.7 15.2M15.3 8.8L13.3 15.2M9 7.5H15",
};

export function ProviderGlyph({ driver, hint, accountTag, size = 15 }: ProviderGlyphProps) {
    const isAgy = Boolean(hint && /agy|antigravity/iu.test(hint));
    const key = driver === "acp" && isAgy ? "agy" : driver;
    const color =
        driver === "claude"
            ? "#d97757"
            : driver === "codex"
              ? "#10b981"
              : driver === "acp"
                ? isAgy
                    ? "#38bdf8"
                    : "#a78bfa"
                : "#3b82f6";
    return (
        <span className="provider-glyph-wrap">
            <svg
                width={size}
                height={size}
                {...BASE}
                style={{ color }}
                stroke={color}
                strokeWidth={driver === "claude" ? 1.9 : 1.75}
            >
                {renderSpec(GLYPHS[key] ?? GLYPHS.acp!)}
            </svg>
            {accountTag?.trim() ? (
                <span className="provider-account-tag">{accountTag.slice(0, 2).toUpperCase()}</span>
            ) : null}
        </span>
    );
}

export const StarIcon = ({
    size = 14,
    filled = false,
    ...rest
}: IconProps & { filled?: boolean }) => (
    <svg width={size} height={size} {...BASE} fill={filled ? "currentColor" : "none"} {...rest}>
        <path d="M12 3.2L14.7 8.7L20.8 9.6L16.4 13.9L17.4 20L12 17.1L6.6 20L7.6 13.9L3.2 9.6L9.3 8.7L12 3.2Z" />
    </svg>
);

const DEFS = `
SettingsIcon=16:M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z|c:12,12,3
SearchIcon=15:c:11,11,7.2|M20 20L16.2 16.2
PlusIcon=15:M12 5V19M5 12H19
SunIcon=15:c:12,12,4|M12 2.5V4.5M12 19.5V21.5M4.93 4.93L6.34 6.34M17.66 17.66L19.07 19.07M2.5 12H4.5M19.5 12H21.5M4.93 19.07L6.34 17.66M17.66 6.34L19.07 4.93
MoonIcon=15:M20.5 14.5A8.5 8.5 0 0 1 9.5 3.5a8.5 8.5 0 1 0 11 11Z
ChevronRightIcon=14:M9 6L15 12L9 18
ChevronDownIcon=14:M6 9L12 15L18 9
ChevronUpIcon=14:M6 15L12 9L18 15
GitBranchIcon=13:c:6,5.5,2.5|c:6,18.5,2.5|c:18,8.5,2.5|M6 8V16M18 11C18 14.5 14.5 15.5 6 15.5
TerminalIcon=14:r:2.5,4,19,16,2.5|M6.5 9.5L10 12.5L6.5 15.5M12.5 15.5H17.5
CpuIcon=15:r:6,6,12,12,2|M9 2.5V6M15 2.5V6M9 18V21.5M15 18V21.5M2.5 9H6M2.5 15H6M18 9H21.5M18 15H21.5
CheckIcon=13:M4.5 12.5L9.5 17.5L19.5 6.5
XIcon=15:M6 6L18 18M18 6L6 18
ShieldIcon=14:M12 2.8L19.5 5.6V11.6C19.5 16.4 16.3 19.8 12 21.3C7.7 19.8 4.5 16.4 4.5 11.6V5.6L12 2.8Z
ShieldAlertIcon=15:M12 2.8L19.5 5.6V11.6C19.5 16.4 16.3 19.8 12 21.3C7.7 19.8 4.5 16.4 4.5 11.6V5.6L12 2.8ZM12 8.2V12.8M12 16.1V16.3
SparklesIcon=14:M12 3L14.1 9.1L20.2 11.2L14.1 13.3L12 19.4L9.9 13.3L3.8 11.2L9.9 9.1L12 3ZM19 3.5V6.5M17.5 5H20.5
SendIcon=14:M21 3L11 13M21 3L14.5 21L11 13L3 9.5L21 3Z
ArrowLeftIcon=14:M19 12H5M11 6L5 12L11 18
ArrowUpIcon=15:M12 19V5M6 11L12 5L18 11
ArrowDownIcon=14:M12 5V19M6 13L12 19L18 13
StopIcon=13:r:5.5,5.5,13,13,2,currentColor
PlayIcon=13:pf:M6.5 4.8L19 12L6.5 19.2V4.8Z
PanelLeftIcon=16:r:3,4,18,16,2.5|M9 4V20
PanelRightIcon=16:r:3,4,18,16,2.5|M15 4V20
PanelBottomIcon=16:r:3,4,18,16,2.5|M3 15H21
ListDetailsIcon=16:M4 6.5H20M4 12H16M4 17.5H12
MaximizeIcon=14:M15 4H20V9M9 20H4V15M20 4L14 10M4 20L10 14
EditSquareIcon=15:M13 4H6C4.9 4 4 4.9 4 6V18C4 19.1 4.9 20 6 20H18C19.1 20 20 19.1 20 18V11M17.5 3.5L20.5 6.5L12 15H9V12L17.5 3.5Z
FilterIcon=15:M3.5 5H20.5L14 12.5V18.5L10 20.5V12.5L3.5 5Z
GlobeIcon=16:c:12,12,9|M3.5 12H20.5M12 3C14.8 5.8 14.8 18.2 12 21M12 3C9.2 5.8 9.2 18.2 12 21
SmartphoneIcon=15:r:6,2.8,12,18.4,2.4|M11 18H13
MoreHorizontalIcon=14:c:5.5,12,1.4,currentColor|c:12,12,1.4,currentColor|c:18.5,12,1.4,currentColor
PinIcon=13:M8.5 3.5H15.5L14.2 9.5L17 12.5V14H12.5V20.5H11.5V14H7V12.5L9.8 9.5L8.5 3.5Z
PaperclipIcon=15:M21 11.5L11.8 20.7A5.5 5.5 0 0 1 4 12.9L13.2 3.7A3.6 3.6 0 0 1 18.3 8.8L9.1 18A1.8 1.8 0 0 1 6.5 15.5L15 7
CommandIcon=15:M9 9H6.5A2.5 2.5 0 1 1 9 6.5V17.5A2.5 2.5 0 1 1 6.5 15H17.5A2.5 2.5 0 1 1 15 17.5V6.5A2.5 2.5 0 1 1 17.5 9H9Z
MonitorIcon=13:r:2.8,3.8,18.4,12.2,2|M8.5 20.2H15.5M12 16V20.2
LockIcon=12:r:4.8,10.5,14.4,9.8,2.2|M8 10.5V7.8a4 4 0 0 1 8 0v2.7
RotateCcwIcon=13:M4 12A8 8 0 1 0 6.5 6.2M4 4V8H8
BotIcon=15:r:3.5,7,17,12.5,3|M12 3V7M8.5 12.5V12.8M15.5 12.5V12.8M9 16H15
KeyIcon=14:c:8,12,4|M12 12H21M17.5 12V15.5M20.2 12V14.8
FolderIcon=14:M3 6.5C3 5.4 3.9 4.5 5 4.5H9.2L11.2 6.8H19C20.1 6.8 21 7.7 21 8.8V17.5C21 18.6 20.1 19.5 19 19.5H5C3.9 19.5 3 18.6 3 17.5V6.5Z
FolderPlusIcon=15:M3 6.5C3 5.4 3.9 4.5 5 4.5H9.2L11.2 6.8H19C20.1 6.8 21 7.7 21 8.8V17.5C21 18.6 20.1 19.5 19 19.5H5C3.9 19.5 3 18.6 3 17.5V6.5ZM12 10.5V16M9.25 13.25H14.75
ZapIcon=14:M13 2.5L4.5 13.5H11.5L10.5 21.5L19.5 10.5H12.5L13 2.5Z
LinkIcon=14:M10 13.5a4.5 4.5 0 0 0 6.4 0l2.6-2.6a4.5 4.5 0 0 0-6.4-6.4l-1.5 1.5M14 10.5a4.5 4.5 0 0 0-6.4 0l-2.6 2.6a4.5 4.5 0 0 0 6.4 6.4l1.5-1.5
FileIcon=14:M6 3H14L19 8V20C19 20.6 18.6 21 18 21H6C5.4 21 5 20.6 5 20V4C5 3.4 5.4 3 6 3ZM14 3V8H19
FileDiffIcon=14:M6 3H14L19 8V20C19 20.6 18.6 21 18 21H6C5.4 21 5 20.6 5 20V4C5 3.4 5.4 3 6 3ZM12 10V14.5M9.75 12.25H14.25M9.75 17.25H14.25
UsersIcon=14:c:9,8,3.2|M3 19.5C3 16.2 5.7 14 9 14C12.3 14 15 16.2 15 19.5|c:16.8,9,2.3|M16.8 14C19.3 14 21 15.6 21 18.5
BrainIcon=16:M9.5 4.2A3.2 3.2 0 0 0 5 7.4A3.1 3.1 0 0 0 4 13.2A3.4 3.4 0 0 0 8.2 18.8H12V4.2A2.6 2.6 0 0 0 9.5 4.2ZM14.5 4.2A3.2 3.2 0 0 1 19 7.4A3.1 3.1 0 0 1 20 13.2A3.4 3.4 0 0 1 15.8 18.8H12V4.2A2.6 2.6 0 0 1 14.5 4.2Z
ServerIcon=15:r:3,3.8,18,6.8,1.8|r:3,13.4,18,6.8,1.8|c:7,7.2,0.9,currentColor|c:7,16.8,0.9,currentColor
CopyIcon=14:r:8.5,8.5,11.5,11.5,2|M15.5 8.5V5.5C15.5 4.7 14.8 4 14 4H5.5C4.7 4 4 4.7 4 5.5V14C4 14.8 4.7 15.5 5.5 15.5H8.5
MessageSquareIcon=14:M4 5.5C4 4.4 4.9 3.5 6 3.5H18C19.1 3.5 20 4.4 20 5.5V15C20 16.1 19.1 17 18 17H9L4.5 20.5V17H6C4.9 17 4 16.1 4 15V5.5Z
TrashIcon=13:M4 6.5H20M9 4H15M6.8 6.5L7.8 19.2C7.9 20 8.5 20.5 9.3 20.5H14.7C15.5 20.5 16.1 20 16.2 19.2L17.2 6.5
RefreshIcon=13:M20 12A8 8 0 1 1 17.5 6.2M20 4V8H16
ArrowUpRightIcon=13:M7 17L17 7M9 7H17V15
MenuIcon=16:M4 7H20M4 12H20M4 17H20
PencilIcon=13:M16.5 3.5L20.5 7.5L8 20H4V16L16.5 3.5Z
ArchiveIcon=13:r:3,4,18,4.5,1.2|M5 8.5V18.5C5 19.3 5.7 20 6.5 20H17.5C18.3 20 19 19.3 19 18.5V8.5M10 13H14
ClockIcon=13:c:12,12,8.5|M12 7.5V12L15 14
WrenchIcon=13:M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z
ListChecksIcon=13:M3.5 6.5L5 8L8 4.5M3.5 12.5L5 14L8 10.5M3.5 18.5L5 20L8 16.5M11 6.5H20.5M11 12.5H20.5M11 18.5H20.5
`;

const I = Object.fromEntries(
    DEFS.trim()
        .split("\n")
        .map((line) => {
            const eq = line.indexOf("=");
            return [line.slice(0, eq), mk(line.slice(eq + 1))];
        }),
) as Record<string, (props: IconProps) => ReturnType<ReturnType<typeof mk>>>;

export const {
    SettingsIcon,
    SearchIcon,
    PlusIcon,
    SunIcon,
    MoonIcon,
    ChevronRightIcon,
    ChevronDownIcon,
    ChevronUpIcon,
    GitBranchIcon,
    TerminalIcon,
    CpuIcon,
    CheckIcon,
    XIcon,
    ShieldIcon,
    ShieldAlertIcon,
    SparklesIcon,
    SendIcon,
    ArrowLeftIcon,
    ArrowUpIcon,
    ArrowDownIcon,
    StopIcon,
    PlayIcon,
    PanelLeftIcon,
    PanelRightIcon,
    PanelBottomIcon,
    ListDetailsIcon,
    MaximizeIcon,
    EditSquareIcon,
    FilterIcon,
    GlobeIcon,
    SmartphoneIcon,
    MoreHorizontalIcon,
    PinIcon,
    PaperclipIcon,
    CommandIcon,
    MonitorIcon,
    LockIcon,
    RotateCcwIcon,
    BotIcon,
    KeyIcon,
    FolderIcon,
    FolderPlusIcon,
    ZapIcon,
    LinkIcon,
    FileIcon,
    FileDiffIcon,
    UsersIcon,
    BrainIcon,
    ServerIcon,
    CopyIcon,
    MessageSquareIcon,
    TrashIcon,
    RefreshIcon,
    ArrowUpRightIcon,
    MenuIcon,
    PencilIcon,
    ArchiveIcon,
    ClockIcon,
    WrenchIcon,
    ListChecksIcon,
} = I;
