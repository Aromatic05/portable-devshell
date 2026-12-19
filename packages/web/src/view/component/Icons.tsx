import type { WebPage } from "../../app/Route.js";

interface IconProps {
    className?: string;
    size?: number;
}

function SvgIcon({
    children,
    className = "md-icon",
    size = 18,
}: IconProps & { children: React.ReactNode }) {
    return (
        <svg
            aria-hidden="true"
            className={className}
            fill="none"
            height={size}
            stroke="currentColor"
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth="1.8"
            viewBox="0 0 24 24"
            width={size}
        >
            {children}
        </svg>
    );
}

export function BrandMarkIcon({ size = 20 }: IconProps) {
    return (
        <svg
            aria-hidden="true"
            className="md-brand-icon"
            fill="none"
            height={size}
            viewBox="0 0 24 24"
            width={size}
        >
            <rect
                fill="var(--md-sys-color-primary-container)"
                height="20"
                rx="6"
                stroke="var(--md-sys-color-primary)"
                strokeWidth="1.5"
                width="20"
                x="2"
                y="2"
            />
            <path
                d="M7.5 9.5L10.75 12L7.5 14.5"
                stroke="var(--md-sys-color-on-primary-container)"
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth="2"
            />
            <path
                d="M12.5 14.5H16.5"
                stroke="var(--md-sys-color-primary)"
                strokeLinecap="round"
                strokeWidth="2"
            />
        </svg>
    );
}

export function PageIcon({ page, size = 17 }: IconProps & { page: WebPage }) {
    switch (page) {
        case "overview":
            return (
                <SvgIcon size={size}>
                    <rect height="7" rx="1.5" width="7" x="3.5" y="3.5" />
                    <rect height="7" rx="1.5" width="7" x="13.5" y="3.5" />
                    <rect height="7" rx="1.5" width="7" x="3.5" y="13.5" />
                    <rect height="7" rx="1.5" width="7" x="13.5" y="13.5" />
                </SvgIcon>
            );
        case "instances":
            return (
                <SvgIcon size={size}>
                    <rect height="6.5" rx="1.5" width="18" x="3" y="4" />
                    <rect height="6.5" rx="1.5" width="18" x="3" y="13.5" />
                    <circle cx="7" cy="7.25" fill="currentColor" r="0.8" stroke="none" />
                    <circle cx="7" cy="16.75" fill="currentColor" r="0.8" stroke="none" />
                </SvgIcon>
            );
        case "terminal":
            return (
                <SvgIcon size={size}>
                    <rect height="16" rx="2.5" width="18" x="3" y="4" />
                    <path d="M7.5 9.5L10.5 12L7.5 14.5" />
                    <path d="M12.5 14.5H16.5" />
                </SvgIcon>
            );
        case "messages":
            return (
                <SvgIcon size={size}>
                    <path d="M5 18.5L3.5 21V6.5A2.5 2.5 0 0 1 6 4H18A2.5 2.5 0 0 1 20.5 6.5V15.5A2.5 2.5 0 0 1 18 18H6.5L5 18.5Z" />
                    <path d="M8 9.5H16" />
                    <path d="M8 13H13" />
                </SvgIcon>
            );
        case "audit":
            return (
                <SvgIcon size={size}>
                    <path d="M12 3L19 6V11.5C19 16 16 19.6 12 21C8 19.6 5 16 5 11.5V6L12 3Z" />
                    <path d="M9.2 12.2L11.1 14.1L15 10.2" />
                </SvgIcon>
            );
        case "goals":
            return (
                <SvgIcon size={size}>
                    <circle cx="12" cy="12" r="8.5" />
                    <circle cx="12" cy="12" r="4.5" />
                    <circle cx="12" cy="12" fill="currentColor" r="1.4" stroke="none" />
                </SvgIcon>
            );
        case "extensions":
            return <ExtensionIcon size={size} />;
        case "explorer":
            return (
                <SvgIcon size={size}>
                    <circle cx="6" cy="6" r="2.2" />
                    <circle cx="18" cy="6" r="2.2" />
                    <circle cx="18" cy="18" r="2.2" />
                    <path d="M8.2 6H15.8M6 8.2V15.5A2.5 2.5 0 0 0 8.5 18H15.8" />
                </SvgIcon>
            );
        case "device":
            return (
                <SvgIcon size={size}>
                    <rect height="18" rx="2.5" width="12" x="6" y="3" />
                    <path d="M10.5 17.5H13.5" />
                </SvgIcon>
            );
    }
}

export function ChevronDownIcon({ size = 15 }: IconProps) {
    return (
        <SvgIcon size={size}>
            <path d="M6.5 9.5L12 15L17.5 9.5" />
        </SvgIcon>
    );
}

export function ExtensionIcon({ size = 16 }: IconProps) {
    return (
        <SvgIcon size={size}>
            <path d="M12 3.5L19.5 7.75V16.25L12 20.5L4.5 16.25V7.75L12 3.5Z" />
            <path d="M12 12L19.5 7.75M12 12V20.5M12 12L4.5 7.75" />
        </SvgIcon>
    );
}

export function PaletteIcon({ size = 18 }: IconProps) {
    return (
        <SvgIcon size={size}>
            <path d="M12 3.5C7.3 3.5 3.5 7.2 3.5 11.8C3.5 16.4 7.1 20 11.7 20H13.3C14.7 20 15.7 18.9 15.5 17.6C15.4 17 15.8 16.4 16.4 16.4H17.6C19.3 16.4 20.5 15 20.5 13.2C20.5 7.8 16.7 3.5 12 3.5Z" />
            <circle cx="8" cy="10.5" fill="currentColor" r="1" stroke="none" />
            <circle cx="11.5" cy="7.8" fill="currentColor" r="1" stroke="none" />
            <circle cx="15.5" cy="9.2" fill="currentColor" r="1" stroke="none" />
        </SvgIcon>
    );
}

export function SunIcon({ size = 15 }: IconProps) {
    return (
        <SvgIcon size={size}>
            <circle cx="12" cy="12" r="4" />
            <path d="M12 3V5M12 19V21M4.9 4.9L6.3 6.3M17.7 17.7L19.1 19.1M3 12H5M19 12H21M4.9 19.1L6.3 17.7M17.7 6.3L19.1 4.9" />
        </SvgIcon>
    );
}

export function MoonIcon({ size = 15 }: IconProps) {
    return (
        <SvgIcon size={size}>
            <path d="M19.5 14.2A7.5 7.5 0 0 1 9.8 4.5A7.8 7.8 0 1 0 19.5 14.2Z" />
        </SvgIcon>
    );
}

export function CheckIcon({ size = 14 }: IconProps) {
    return (
        <SvgIcon size={size}>
            <path d="M5 12.5L9.5 17L19 7.5" />
        </SvgIcon>
    );
}

export function ChevronRightIcon({ size = 16 }: IconProps) {
    return (
        <SvgIcon size={size}>
            <path d="M9.5 6.5L15 12L9.5 17.5" />
        </SvgIcon>
    );
}

export function ArrowUpRightIcon({ size = 15 }: IconProps) {
    return (
        <SvgIcon size={size}>
            <path d="M7 17L17 7" />
            <path d="M8.5 7H17V15.5" />
        </SvgIcon>
    );
}

export function PlusIcon({ size = 18 }: IconProps) {
    return (
        <SvgIcon size={size}>
            <path d="M12 5V19M5 12H19" />
        </SvgIcon>
    );
}

export function DownloadIcon({ size = 17 }: IconProps) {
    return (
        <SvgIcon size={size}>
            <path d="M12 4.5V14.5M12 14.5L8 10.5M12 14.5L16 10.5" />
            <path d="M5 18.5H19" />
        </SvgIcon>
    );
}

export function SendIcon({ size = 17 }: IconProps) {
    return (
        <SvgIcon size={size}>
            <path d="M4 12L20 4.5L16.5 19.5L11.5 14L4 12Z" />
            <path d="M20 4.5L11.5 14" />
        </SvgIcon>
    );
}

export function CopyIcon({ size = 14 }: IconProps) {
    return (
        <SvgIcon size={size}>
            <rect height="11" rx="2" width="11" x="9" y="9" />
            <path d="M5 15H4A2 2 0 0 1 2 13V4A2 2 0 0 1 4 2H13A2 2 0 0 1 15 4V5" />
        </SvgIcon>
    );
}
