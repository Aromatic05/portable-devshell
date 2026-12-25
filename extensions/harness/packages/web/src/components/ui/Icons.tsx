import type { SVGProps } from "react";

interface IconProps extends SVGProps<SVGSVGElement> {
    size?: number;
}

function baseProps(size: number, props: IconProps): SVGProps<SVGSVGElement> {
    const { size: _ignored, ...rest } = props;
    return {
        width: size,
        height: size,
        viewBox: "0 0 16 16",
        fill: "none",
        stroke: "currentColor",
        strokeWidth: 1.5,
        strokeLinecap: "round",
        strokeLinejoin: "round",
        "aria-hidden": true,
        ...rest,
    };
}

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

export function SearchIcon({ size = 15, ...props }: IconProps) {
    return (
        <svg {...baseProps(size, props)}>
            <circle cx="7" cy="7" r="4.5" />
            <path d="M10.5 10.5L14 14" />
        </svg>
    );
}

export function PlusIcon({ size = 15, ...props }: IconProps) {
    return (
        <svg {...baseProps(size, props)}>
            <path d="M8 3V13M3 8H13" />
        </svg>
    );
}

export function SunIcon({ size = 15, ...props }: IconProps) {
    return (
        <svg {...baseProps(size, props)}>
            <circle cx="8" cy="8" r="3" />
            <path d="M8 1.5V3M8 13V14.5M1.5 8H3M13 8H14.5M3.4 3.4L4.5 4.5M11.5 11.5L12.6 12.6M12.6 3.4L11.5 4.5M4.5 11.5L3.4 12.6" />
        </svg>
    );
}

export function MoonIcon({ size = 15, ...props }: IconProps) {
    return (
        <svg {...baseProps(size, props)}>
            <path d="M13.2 9.8A5.5 5.5 0 0 1 6.2 2.8a5.5 5.5 0 1 0 7 7Z" />
        </svg>
    );
}

export function ChevronRightIcon({ size = 14, ...props }: IconProps) {
    return (
        <svg {...baseProps(size, props)}>
            <path d="M6 3.5L10.5 8L6 12.5" />
        </svg>
    );
}

export function ChevronDownIcon({ size = 14, ...props }: IconProps) {
    return (
        <svg {...baseProps(size, props)}>
            <path d="M3.5 6L8 10.5L12.5 6" />
        </svg>
    );
}

export function ChevronUpIcon({ size = 14, ...props }: IconProps) {
    return (
        <svg {...baseProps(size, props)}>
            <path d="M3.5 10L8 5.5L12.5 10" />
        </svg>
    );
}

export function GitBranchIcon({ size = 13, ...props }: IconProps) {
    return (
        <svg {...baseProps(size, props)}>
            <circle cx="4.5" cy="3.5" r="1.5" />
            <circle cx="4.5" cy="12.5" r="1.5" />
            <circle cx="11.5" cy="5.5" r="1.5" />
            <path d="M4.5 5V11M11.5 7C11.5 9.5 9.5 10 4.5 10" />
        </svg>
    );
}

export function TerminalIcon({ size = 14, ...props }: IconProps) {
    return (
        <svg {...baseProps(size, props)}>
            <rect x="1.75" y="2.5" width="12.5" height="11" rx="2" />
            <path d="M4.5 6L7 8.25L4.5 10.5M8.5 10.5H11.5" />
        </svg>
    );
}

export function CpuIcon({ size = 15, ...props }: IconProps) {
    return (
        <svg {...baseProps(size, props)}>
            <rect x="4" y="4" width="8" height="8" rx="1.5" />
            <path d="M6 1.75V4M10 1.75V4M6 12V14.25M10 12V14.25M1.75 6H4M1.75 10H4M12 6H14.25M12 10H14.25" />
        </svg>
    );
}

export function CheckIcon({ size = 13, ...props }: IconProps) {
    return (
        <svg {...baseProps(size, props)}>
            <path d="M3 8.5L6.5 12L13 4.5" />
        </svg>
    );
}

export function XIcon({ size = 15, ...props }: IconProps) {
    return (
        <svg {...baseProps(size, props)}>
            <path d="M4 4L12 12M12 4L4 12" />
        </svg>
    );
}

export function ShieldAlertIcon({ size = 15, ...props }: IconProps) {
    return (
        <svg {...baseProps(size, props)}>
            <path d="M8 1.75L13.25 3.75V7.75C13.25 11 11 13.1 8 14.25C5 13.1 2.75 11 2.75 7.75V3.75L8 1.75Z" />
            <path d="M8 5.5V8.5M8 10.8V11" />
        </svg>
    );
}

export function SparklesIcon({ size = 14, ...props }: IconProps) {
    return (
        <svg {...baseProps(size, props)}>
            <path d="M8 2L9.4 6.1L13.5 7.5L9.4 8.9L8 13L6.6 8.9L2.5 7.5L6.6 6.1L8 2Z" />
        </svg>
    );
}

export function SendIcon({ size = 14, ...props }: IconProps) {
    return (
        <svg {...baseProps(size, props)}>
            <path d="M14 2L7.5 8.5M14 2L9.8 14L7.5 8.5L2 6.2L14 2Z" />
        </svg>
    );
}

export function ArrowUpIcon({ size = 15, ...props }: IconProps) {
    return (
        <svg {...baseProps(size, props)}>
            <path d="M8 12.5V3.5M4 7.5L8 3.5L12 7.5" />
        </svg>
    );
}

export function ArrowDownIcon({ size = 14, ...props }: IconProps) {
    return (
        <svg {...baseProps(size, props)}>
            <path d="M8 3.5V12.5M4 8.5L8 12.5L12 8.5" />
        </svg>
    );
}

export function StopIcon({ size = 13, ...props }: IconProps) {
    return (
        <svg {...baseProps(size, props)}>
            <rect x="3.5" y="3.5" width="9" height="9" rx="1.5" fill="currentColor" />
        </svg>
    );
}

export function PanelLeftIcon({ size = 16, ...props }: IconProps) {
    return (
        <svg {...baseProps(size, props)}>
            <rect x="1.75" y="2.5" width="12.5" height="11" rx="2" />
            <path d="M6 2.5V13.5" />
        </svg>
    );
}

export function PanelRightIcon({ size = 16, ...props }: IconProps) {
    return (
        <svg {...baseProps(size, props)}>
            <rect x="1.75" y="2.5" width="12.5" height="11" rx="2" />
            <path d="M10 2.5V13.5" />
        </svg>
    );
}

export function EditSquareIcon({ size = 15, ...props }: IconProps) {
    return (
        <svg {...baseProps(size, props)}>
            <path d="M9.2 2.5H4C3.2 2.5 2.5 3.2 2.5 4V12C2.5 12.8 3.2 13.5 4 13.5H12C12.8 13.5 13.5 12.8 13.5 12V6.8" />
            <path d="M11.6 2.3L13.7 4.4L8.2 9.9L5.8 10.2L6.1 7.8L11.6 2.3Z" />
        </svg>
    );
}

export function FilterIcon({ size = 15, ...props }: IconProps) {
    return (
        <svg {...baseProps(size, props)}>
            <path d="M2.5 3.5H13.5L9.5 8.2V12.2L6.5 13.5V8.2L2.5 3.5Z" />
        </svg>
    );
}

export function SettingsIcon({ size = 16, ...props }: IconProps) {
    return (
        <svg {...baseProps(size, props)}>
            <circle cx="8" cy="8" r="2.2" />
            <path d="M8 2V3.4M8 12.6V14M2 8H3.4M12.6 8H14M3.7 3.7L4.7 4.7M11.3 11.3L12.3 12.3M12.3 3.7L11.3 4.7M4.7 11.3L3.7 12.3" />
        </svg>
    );
}

export function GlobeIcon({ size = 16, ...props }: IconProps) {
    return (
        <svg {...baseProps(size, props)}>
            <circle cx="8" cy="8" r="5.75" />
            <path d="M2.5 8H13.5M8 2.25C9.8 4 9.8 12 8 13.75M8 2.25C6.2 4 6.2 12 8 13.75" />
        </svg>
    );
}

export function MoreHorizontalIcon({ size = 14, ...props }: IconProps) {
    return (
        <svg {...baseProps(size, props)}>
            <circle cx="3.5" cy="8" r="1" fill="currentColor" stroke="none" />
            <circle cx="8" cy="8" r="1" fill="currentColor" stroke="none" />
            <circle cx="12.5" cy="8" r="1" fill="currentColor" stroke="none" />
        </svg>
    );
}

export function PinIcon({ size = 13, ...props }: IconProps) {
    return (
        <svg {...baseProps(size, props)}>
            <path d="M5.5 2.5H10.5L9.5 6.5L11.5 8.5V9.5H8.5V13.5L7.5 13.5V9.5H4.5V8.5L6.5 6.5L5.5 2.5Z" />
        </svg>
    );
}

export function CommandIcon({ size = 15, ...props }: IconProps) {
    return (
        <svg {...baseProps(size, props)}>
            <path d="M6 6H4.25A1.75 1.75 0 1 1 6 4.25V11.75A1.75 1.75 0 1 1 4.25 10H11.75A1.75 1.75 0 1 1 10 11.75V4.25A1.75 1.75 0 1 1 11.75 6H6Z" />
        </svg>
    );
}

export function MonitorIcon({ size = 12, ...props }: IconProps) {
    return (
        <svg {...baseProps(size, props)}>
            <rect x="2" y="2.5" width="12" height="8" rx="1.2" />
            <path d="M5.5 13.5H10.5M8 10.5V13.5" />
        </svg>
    );
}

export function LockIcon({ size = 12, ...props }: IconProps) {
    return (
        <svg {...baseProps(size, props)}>
            <rect x="3.25" y="7" width="9.5" height="6.5" rx="1.4" />
            <path d="M5.25 7V5.25a2.75 2.75 0 0 1 5.5 0V7" />
        </svg>
    );
}

export function RotateCcwIcon({ size = 13, ...props }: IconProps) {
    return (
        <svg {...baseProps(size, props)}>
            <path d="M3 8A5 5 0 1 0 4.6 4.3M3 2.5V5H5.5" />
        </svg>
    );
}

export function BotIcon({ size = 15, ...props }: IconProps) {
    return (
        <svg {...baseProps(size, props)}>
            <rect x="2.5" y="4.5" width="11" height="8.5" rx="2" />
            <path d="M8 2V4.5M5.8 8.2V8.4M10.2 8.2V8.4M6 10.7H10" />
        </svg>
    );
}

export function KeyIcon({ size = 14, ...props }: IconProps) {
    return (
        <svg {...baseProps(size, props)}>
            <circle cx="5.5" cy="8.5" r="2.75" />
            <path d="M8.25 8.5H14M11.5 8.5V10.75M13.5 8.5V10.25" />
        </svg>
    );
}

export function FolderIcon({ size = 13, ...props }: IconProps) {
    return (
        <svg {...baseProps(size, props)}>
            <path d="M2 4.5C2 3.7 2.7 3 3.5 3H6.3L7.8 4.6H12.5C13.3 4.6 14 5.3 14 6.1V11.5C14 12.3 13.3 13 12.5 13H3.5C2.7 13 2 12.3 2 11.5V4.5Z" />
        </svg>
    );
}

export function FileDiffIcon({ size = 14, ...props }: IconProps) {
    return (
        <svg {...baseProps(size, props)}>
            <path d="M4 2H9.5L12.5 5V13.5C12.5 13.8 12.3 14 12 14H4C3.7 14 3.5 13.8 3.5 13.5V2.5C3.5 2.2 3.7 2 4 2Z" />
            <path d="M8 6.5V9.5M6.5 8H9.5M6.5 11.5H9.5" />
        </svg>
    );
}

export function UsersIcon({ size = 14, ...props }: IconProps) {
    return (
        <svg {...baseProps(size, props)}>
            <circle cx="6" cy="5.5" r="2.2" />
            <path d="M2 13C2 10.8 3.8 9.5 6 9.5C8.2 9.5 10 10.8 10 13" />
            <circle cx="11.2" cy="6.2" r="1.6" />
            <path d="M11.2 9.5C12.8 9.5 14 10.6 14 12.5" />
        </svg>
    );
}

export function BrainIcon({ size = 16, ...props }: IconProps) {
    return (
        <svg {...baseProps(size, props)}>
            <path d="M6 3.2A2.2 2.2 0 0 0 3.2 5.4A2.1 2.1 0 0 0 2.5 9A2.3 2.3 0 0 0 5.4 12.5H8V3.2A2 2 0 0 0 6 3.2Z" />
            <path d="M10 3.2A2.2 2.2 0 0 1 12.8 5.4A2.1 2.1 0 0 1 13.5 9A2.3 2.3 0 0 1 10.6 12.5H8V3.2A2 2 0 0 1 10 3.2Z" />
        </svg>
    );
}

export function ServerIcon({ size = 15, ...props }: IconProps) {
    return (
        <svg {...baseProps(size, props)}>
            <rect x="2" y="2.5" width="12" height="4.5" rx="1.2" />
            <rect x="2" y="9" width="12" height="4.5" rx="1.2" />
            <circle cx="4.5" cy="4.75" r="0.6" fill="currentColor" />
            <circle cx="4.5" cy="11.25" r="0.6" fill="currentColor" />
        </svg>
    );
}

export function CopyIcon({ size = 14, ...props }: IconProps) {
    return (
        <svg {...baseProps(size, props)}>
            <rect x="5.5" y="5.5" width="8" height="8" rx="1.5" />
            <path d="M10.5 5.5V3.5C10.5 2.9 10.1 2.5 9.5 2.5H3.5C2.9 2.5 2.5 2.9 2.5 3.5V9.5C2.5 10.1 2.9 10.5 3.5 10.5H5.5" />
        </svg>
    );
}

export function MessageSquareIcon({ size = 13, ...props }: IconProps) {
    return (
        <svg {...baseProps(size, props)}>
            <path d="M2.5 3.5C2.5 2.9 2.9 2.5 3.5 2.5H12.5C13.1 2.5 13.5 2.9 13.5 3.5V10C13.5 10.6 13.1 11 12.5 11H6L3 13.5V11H3.5C2.9 11 2.5 10.6 2.5 10V3.5Z" />
        </svg>
    );
}

export function TrashIcon({ size = 13, ...props }: IconProps) {
    return (
        <svg {...baseProps(size, props)}>
            <path d="M2.5 4.25H13.5M6 2.5H10M4.5 4.25L5.2 13C5.2 13.4 5.5 13.75 6 13.75H10C10.5 13.75 10.8 13.4 10.8 13L11.5 4.25" />
        </svg>
    );
}

export function RefreshIcon({ size = 13, ...props }: IconProps) {
    return (
        <svg {...baseProps(size, props)}>
            <path d="M13 8A5 5 0 1 1 11.4 4.3M13 2.5V5H10.5" />
        </svg>
    );
}

export function ArrowUpRightIcon({ size = 13, ...props }: IconProps) {
    return (
        <svg {...baseProps(size, props)}>
            <path d="M4.5 11.5L11.5 4.5M6 4.5H11.5V10" />
        </svg>
    );
}

export function MenuIcon({ size = 16, ...props }: IconProps) {
    return (
        <svg {...baseProps(size, props)}>
            <path d="M2.5 4.5H13.5M2.5 8H13.5M2.5 11.5H13.5" />
        </svg>
    );
}
