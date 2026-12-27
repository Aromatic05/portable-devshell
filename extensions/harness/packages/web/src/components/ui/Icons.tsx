import type { DriverKind } from "@portable-devshell/harness-contracts";
import { useId, type ReactNode, type SVGProps } from "react";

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

const CLAUDE_PATH =
    "M4.709 15.955l4.72-2.647.08-.23-.08-.128H9.2l-.79-.048-2.698-.073-2.339-.097-2.266-.122-.571-.121L0 11.784l.055-.352.48-.321.686.06 1.52.103 2.278.158 1.652.097 2.449.255h.389l.055-.157-.134-.098-.103-.097-2.358-1.596-2.552-1.688-1.336-.972-.724-.491-.364-.462-.158-1.008.656-.722.881.06.225.061.893.686 1.908 1.476 2.491 1.833.365.304.145-.103.019-.073-.164-.274-1.355-2.446-1.446-2.49-.644-1.032-.17-.619a2.97 2.97 0 01-.104-.729L6.283.134 6.696 0l.996.134.42.364.62 1.414 1.002 2.229 1.555 3.03.456.898.243.832.091.255h.158V9.01l.128-1.706.237-2.095.23-2.695.08-.76.376-.91.747-.492.584.28.48.685-.067.444-.286 1.851-.559 2.903-.364 1.942h.212l.243-.242.985-1.306 1.652-2.064.73-.82.85-.904.547-.431h1.033l.76 1.129-.34 1.166-1.064 1.347-.881 1.142-1.264 1.7-.79 1.36.073.11.188-.02 2.856-.606 1.543-.28 1.841-.315.833.388.091.395-.328.807-1.969.486-2.309.462-3.439.813-.042.03.049.061 1.549.146.662.036h1.622l3.02.225.79.522.474.638-.079.485-1.215.62-1.64-.389-3.829-.91-1.312-.329h-.182v.11l1.093 1.068 2.006 1.81 2.509 2.33.127.578-.322.455-.34-.049-2.205-1.657-.851-.747-1.926-1.62h-.128v.17l.444.649 2.345 3.521.122 1.08-.17.353-.608.213-.668-.122-1.374-1.925-1.415-2.167-1.143-1.943-.14.08-.674 7.254-.316.37-.729.28-.607-.461-.322-.747.322-1.476.389-1.924.315-1.53.286-1.9.17-.632-.012-.042-.14.018-1.434 1.967-2.18 2.945-1.726 1.845-.414.164-.717-.37.067-.662.401-.589 2.388-3.036 1.44-1.882.93-1.086-.006-.158h-.055L4.132 18.56l-1.13.146-.487-.456.061-.746.231-.243 1.908-1.312-.006.006z";
const OPENAI_PATH =
    "M9.205 8.658v-2.26c0-.19.072-.333.238-.428l4.543-2.616c.619-.357 1.356-.523 2.117-.523 2.854 0 4.662 2.212 4.662 4.566 0 .167 0 .357-.024.547l-4.71-2.759a.797.797 0 00-.856 0l-5.97 3.473zm10.609 8.8V12.06c0-.333-.143-.57-.429-.737l-5.97-3.473 1.95-1.118a.433.433 0 01.476 0l4.543 2.617c1.309.76 2.189 2.378 2.189 3.948 0 1.808-1.07 3.473-2.76 4.163zM7.802 12.703l-1.95-1.142c-.167-.095-.239-.238-.239-.428V5.899c0-2.545 1.95-4.472 4.591-4.472 1 0 1.927.333 2.712.928L8.23 5.067c-.285.166-.428.404-.428.737v6.898zM12 15.128l-2.795-1.57v-3.33L12 8.658l2.795 1.57v3.33L12 15.128zm1.796 7.23c-1 0-1.927-.332-2.712-.927l4.686-2.712c.285-.166.428-.404.428-.737v-6.898l1.974 1.142c.167.095.238.238.238.428v5.233c0 2.545-1.974 4.472-4.614 4.472zm-5.637-5.303l-4.544-2.617c-1.308-.761-2.188-2.378-2.188-3.948A4.482 4.482 0 014.21 6.327v5.423c0 .333.143.571.428.738l5.947 3.449-1.95 1.118a.432.432 0 01-.476 0zm-.262 3.9c-2.688 0-4.662-2.021-4.662-4.519 0-.19.024-.38.047-.57l4.686 2.71c.286.167.571.167.856 0l5.97-3.448v2.26c0 .19-.07.333-.237.428l-4.543 2.616c-.619.357-1.356.523-2.117.523zm5.899 2.83a5.947 5.947 0 005.827-4.756C22.287 18.339 24 15.84 24 13.296c0-1.665-.713-3.282-1.998-4.448.119-.5.19-.999.19-1.498 0-3.401-2.759-5.947-5.946-5.947-.642 0-1.26.095-1.88.31A5.962 5.962 0 0010.205 0a5.947 5.947 0 00-5.827 4.757C1.713 5.447 0 7.945 0 10.49c0 1.666.713 3.283 1.998 4.448-.119.5-.19 1-.19 1.499 0 3.401 2.759 5.946 5.946 5.946.642 0 1.26-.095 1.88-.309a5.96 5.96 0 004.162 1.713z";
const ANTIGRAVITY_PATH =
    "M21.751 22.607c1.34 1.005 3.35.335 1.508-1.508C17.73 15.74 18.904 1 12.037 1 5.17 1 6.342 15.74.815 21.1c-2.01 2.009.167 2.511 1.507 1.506 5.192-3.517 4.857-9.714 9.715-9.714 4.857 0 4.522 6.197 9.714 9.715z";
const MCP_PATHS = [
    "M15.688 2.343a2.588 2.588 0 00-3.61 0l-9.626 9.44a.863.863 0 01-1.203 0 .823.823 0 010-1.18l9.626-9.44a4.313 4.313 0 016.016 0 4.116 4.116 0 011.204 3.54 4.3 4.3 0 013.609 1.18l.05.05a4.115 4.115 0 010 5.9l-8.706 8.537a.274.274 0 000 .393l1.788 1.754a.823.823 0 010 1.18.863.863 0 01-1.203 0l-1.788-1.753a1.92 1.92 0 010-2.754l8.706-8.538a2.47 2.47 0 000-3.54l-.05-.049a2.588 2.588 0 00-3.607-.003l-7.172 7.034-.002.002-.098.097a.863.863 0 01-1.204 0 .823.823 0 010-1.18l7.273-7.133a2.47 2.47 0 00-.003-3.537z",
    "M14.485 4.703a.823.823 0 000-1.18.863.863 0 00-1.204 0l-7.119 6.982a4.115 4.115 0 000 5.9 4.314 4.314 0 006.016 0l7.12-6.982a.823.823 0 000-1.18.863.863 0 00-1.204 0l-7.119 6.982a2.588 2.588 0 01-3.61 0 2.47 2.47 0 010-3.54l7.12-6.982z",
] as const;

export function ProviderGlyph({ driver, hint, accountTag, size = 15 }: ProviderGlyphProps) {
    const gradId = useId();
    const isAgy = Boolean(hint && /agy|antigravity/iu.test(hint));
    let svg: ReactNode;
    if (driver === "claude") {
        svg = (
            <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
                <path d={CLAUDE_PATH} fill="#D97757" />
            </svg>
        );
    } else if (driver === "codex") {
        svg = (
            <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
                <path d={OPENAI_PATH} fill="currentColor" fillRule="evenodd" />
            </svg>
        );
    } else if (driver === "acp" && isAgy) {
        svg = (
            <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
                <defs>
                    <linearGradient id={gradId} x1="0%" y1="100%" x2="100%" y2="0%">
                        <stop offset="0%" stopColor="#4285F4" />
                        <stop offset="38%" stopColor="#34A853" />
                        <stop offset="72%" stopColor="#FBBC05" />
                        <stop offset="100%" stopColor="#EA4335" />
                    </linearGradient>
                </defs>
                <path d={ANTIGRAVITY_PATH} fill={`url(#${gradId})`} fillRule="evenodd" />
            </svg>
        );
    } else if (driver === "native") {
        svg = (
            <svg width={size} height={size} viewBox="0 0 108 108" fill="none" aria-hidden="true">
                <rect
                    x="2"
                    y="2"
                    width="104"
                    height="104"
                    rx="24"
                    fill="#1A2233"
                    stroke="#2D3B55"
                    strokeWidth="4"
                />
                <path
                    d="M29 38L49 54L29 70"
                    stroke="#7AA2F7"
                    strokeWidth="9"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                />
                <path d="M55 70H81" stroke="#9ECE6A" strokeWidth="9" strokeLinecap="round" />
            </svg>
        );
    } else {
        svg = (
            <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
                {MCP_PATHS.map((d, i) => (
                    <path key={i} d={d} fill="currentColor" fillRule="evenodd" />
                ))}
            </svg>
        );
    }
    return (
        <span className="provider-glyph-wrap">
            {svg}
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
ChevronLeftIcon=15:M15 6L9 12L15 18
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
ArrowLeftRightIcon=14:M20 8H4M16 4L20 8L16 12M4 16H20M8 12L4 16L8 20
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
MoreVerticalIcon=15:c:12,5.5,1.4,currentColor|c:12,12,1.4,currentColor|c:12,18.5,1.4,currentColor
LayersIcon=15:M12 3L3 8L12 13L21 8L12 3Z|M3 13L12 18L21 13|M3 17.5L12 22.5L21 17.5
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
BellIcon=15:M6.5 9.5a5.5 5.5 0 0 1 11 0c0 4.5 1.8 6.2 2.5 7H4c.7-.8 2.5-2.5 2.5-7Z|M9.8 19a2.4 2.4 0 0 0 4.4 0
WrapTextIcon=12:M3 6H21M3 12H18A3 3 0 0 1 18 18H13M15 15L12 18L15 21M3 18H9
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
    ChevronLeftIcon,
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
    ArrowLeftRightIcon,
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
    MoreVerticalIcon,
    LayersIcon,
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
    BellIcon,
    WrapTextIcon,
} = I;
