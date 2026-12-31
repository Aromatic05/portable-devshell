import type { DriverInstanceConfig, DriverKind } from "@portable-devshell/harness-contracts";
import type { SVGProps } from "react";

import antigravitySvg from "../../assets/icons/antigravity.svg";
import claudeSvg from "../../assets/icons/claude.svg";
import harnessSvg from "../../assets/icons/harness.svg";
import mcpSvg from "../../assets/icons/mcp.svg";
import nativeSvg from "../../assets/icons/native.svg";
import openaiSvg from "../../assets/icons/openai.svg";
import uiSpriteSvg from "../../assets/icons/ui-sprite.svg";
import styles from "../../styles/Shell.module.css";

interface IconProps extends SVGProps<SVGSVGElement> {
    readonly size?: number;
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

const mk = (id: string, def: number) =>
    function Icon({ size = def, ...rest }: IconProps) {
        return (
            <svg width={size} height={size} {...BASE} {...rest}>
                <use href={`${uiSpriteSvg}#${id}`} />
            </svg>
        );
    };

export function HarnessLogo({ size = 18 }: IconProps) {
    return (
        <svg width={size} height={size} viewBox="0 0 32 32" fill="none" aria-hidden="true">
            <use href={`${harnessSvg}#icon`} />
        </svg>
    );
}

interface ProviderGlyphProps {
    readonly driver?: DriverKind;
    readonly driverConfig?: Pick<DriverInstanceConfig, "kind" | "name" | "command" | "accountTag">;
    readonly entry?: {
        readonly config: {
            readonly driver: DriverKind;
            readonly name: string;
            readonly command?: string;
            readonly accountTag?: string;
        };
    };
    readonly hint?: string;
    readonly accountTag?: string;
    readonly size?: number;
}

export function ProviderGlyph({
    driver,
    driverConfig,
    entry,
    hint,
    accountTag,
    size = 15,
}: ProviderGlyphProps) {
    const drv = driver ?? driverConfig?.kind ?? entry?.config.driver ?? "acp";
    const h =
        hint ??
        (driverConfig
            ? `${driverConfig.name} ${driverConfig.command ?? ""}`
            : entry
              ? `${entry.config.name} ${entry.config.command ?? ""}`
              : "");
    const tag = accountTag ?? driverConfig?.accountTag ?? entry?.config.accountTag;
    const imgSrc =
        drv === "claude"
            ? claudeSvg
            : drv === "acp" && /agy|antigravity/iu.test(h)
              ? antigravitySvg
              : drv === "native"
                ? nativeSvg
                : undefined;
    const useHref = !imgSrc ? `${drv === "codex" ? openaiSvg : mcpSvg}#icon` : undefined;
    return (
        <span className={styles.providerGlyphWrap}>
            {imgSrc ? (
                <img src={imgSrc} width={size} height={size} alt="" aria-hidden="true" />
            ) : (
                <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
                    <use href={useHref} />
                </svg>
            )}
            {tag?.trim() ? (
                <span className={styles.providerAccountTag}>{tag.slice(0, 2).toUpperCase()}</span>
            ) : null}
        </span>
    );
}

export const StarIcon = ({
    size = 14,
    filled = false,
    ...rest
}: IconProps & { readonly filled?: boolean }) => (
    <svg width={size} height={size} {...BASE} {...rest}>
        <use href={`${uiSpriteSvg}#${filled ? "StarFilledIcon" : "StarIcon"}`} />
    </svg>
);

export const SettingsIcon = mk("SettingsIcon", 16);
export const SearchIcon = mk("SearchIcon", 15);
export const PlusIcon = mk("PlusIcon", 15);
export const SunIcon = mk("SunIcon", 15);
export const MoonIcon = mk("MoonIcon", 15);
export const ChevronLeftIcon = mk("ChevronLeftIcon", 15);
export const ChevronRightIcon = mk("ChevronRightIcon", 14);
export const ChevronDownIcon = mk("ChevronDownIcon", 14);
export const ChevronUpIcon = mk("ChevronUpIcon", 14);
export const GitBranchIcon = mk("GitBranchIcon", 13);
export const TerminalIcon = mk("TerminalIcon", 14);
export const CheckIcon = mk("CheckIcon", 13);
export const XIcon = mk("XIcon", 15);
export const ShieldIcon = mk("ShieldIcon", 14);
export const ShieldAlertIcon = mk("ShieldAlertIcon", 15);
export const SparklesIcon = mk("SparklesIcon", 14);
export const SendIcon = mk("SendIcon", 14);
export const ArrowLeftIcon = mk("ArrowLeftIcon", 14);
export const ArrowLeftRightIcon = mk("ArrowLeftRightIcon", 14);
export const ArrowUpIcon = mk("ArrowUpIcon", 15);
export const ArrowDownIcon = mk("ArrowDownIcon", 14);
export const StopIcon = mk("StopIcon", 13);
export const PlayIcon = mk("PlayIcon", 13);
export const PanelLeftIcon = mk("PanelLeftIcon", 16);
export const PanelRightIcon = mk("PanelRightIcon", 16);
export const PanelBottomIcon = mk("PanelBottomIcon", 16);
export const ListDetailsIcon = mk("ListDetailsIcon", 16);
export const MaximizeIcon = mk("MaximizeIcon", 14);
export const EditSquareIcon = mk("EditSquareIcon", 15);
export const FilterIcon = mk("FilterIcon", 15);
export const GlobeIcon = mk("GlobeIcon", 16);
export const SmartphoneIcon = mk("SmartphoneIcon", 15);
export const MoreHorizontalIcon = mk("MoreHorizontalIcon", 14);
export const MoreVerticalIcon = mk("MoreVerticalIcon", 15);
export const LayersIcon = mk("LayersIcon", 15);
export const PinIcon = mk("PinIcon", 13);
export const PaperclipIcon = mk("PaperclipIcon", 15);
export const CommandIcon = mk("CommandIcon", 15);
export const MonitorIcon = mk("MonitorIcon", 13);
export const LockIcon = mk("LockIcon", 12);
export const RotateCcwIcon = mk("RotateCcwIcon", 13);
export const BotIcon = mk("BotIcon", 15);
export const FolderIcon = mk("FolderIcon", 14);
export const FolderPlusIcon = mk("FolderPlusIcon", 15);
export const ZapIcon = mk("ZapIcon", 14);
export const LinkIcon = mk("LinkIcon", 14);
export const FileIcon = mk("FileIcon", 14);
export const FileDiffIcon = mk("FileDiffIcon", 14);
export const UsersIcon = mk("UsersIcon", 14);
export const BrainIcon = mk("BrainIcon", 16);
export const CopyIcon = mk("CopyIcon", 14);
export const MessageSquareIcon = mk("MessageSquareIcon", 14);
export const TrashIcon = mk("TrashIcon", 13);
export const RefreshIcon = mk("RefreshIcon", 13);
export const ArrowUpRightIcon = mk("ArrowUpRightIcon", 13);
export const MenuIcon = mk("MenuIcon", 16);
export const PencilIcon = mk("PencilIcon", 13);
export const ArchiveIcon = mk("ArchiveIcon", 13);
export const ClockIcon = mk("ClockIcon", 13);
export const WrenchIcon = mk("WrenchIcon", 13);
export const ListChecksIcon = mk("ListChecksIcon", 13);
export const BellIcon = mk("BellIcon", 15);
export const WrapTextIcon = mk("WrapTextIcon", 12);
export const QuoteIcon = mk("QuoteIcon", 14);
export const DownloadIcon = mk("DownloadIcon", 14);
