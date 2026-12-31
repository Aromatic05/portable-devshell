import type * as R from "react";
import { Fragment, useCallback, useEffect, useId, useRef, useState } from "react";

import { useI18n, type ToastNotice } from "../../context/HarnessContext.js";
import { monogramIndex, monogramLetters } from "../../lib/format.js";
import { CheckIcon, ChevronDownIcon, CopyIcon, SearchIcon, TrashIcon, XIcon } from "./Icons.js";
import { Popover } from "./Popover.js";

export { Popover, useDismissible, useEscapeGuard, useFloatingPosition } from "./Popover.js";

type Cls = { className?: string };
const cx = (...xs: (string | false | undefined)[]) => xs.filter(Boolean).join(" ");
export const copyClip = (t: string): void =>
    void navigator?.clipboard?.writeText(t).catch(() => {});

export function useCopyFeedback(resetMs = 1600) {
    const [copied, setCopied] = useState(false);
    const timerRef = useRef(0);
    useEffect(() => () => window.clearTimeout(timerRef.current), []);
    const copy = useCallback(
        (text: string) => {
            copyClip(text);
            setCopied(true);
            window.clearTimeout(timerRef.current);
            timerRef.current = window.setTimeout(() => setCopied(false), resetMs);
        },
        [resetMs],
    );
    return { copied, copy } as const;
}

export interface SwitchProps {
    checked: boolean;
    onChange: (c: boolean) => void;
    disabled?: boolean;
    id?: string;
    label?: R.ReactNode;
    description?: string;
    ariaLabel?: string;
}

export function Switch(p: SwitchProps) {
    const lId = useId(),
        dId = useId(),
        aria = p.ariaLabel?.trim() || undefined,
        flip = () => !p.disabled && p.onChange(!p.checked);
    const btnCls = cx("h-switch", p.checked && "h-switch-on");
    const btn = (
        <button
            id={p.id}
            type="button"
            role="switch"
            aria-checked={p.checked}
            aria-label={aria}
            aria-labelledby={p.label != null && !aria ? lId : undefined}
            aria-describedby={p.description != null ? dId : undefined}
            disabled={p.disabled}
            className={btnCls}
            onClick={flip}
        >
            <span className="h-switch-thumb" aria-hidden="true" />
        </button>
    );
    if (p.label == null && p.description == null) return btn;
    const lNode = p.label != null && (
        <span id={lId} className="h-switch-label">
            {p.label}
        </span>
    );
    const dNode = p.description != null && (
        <span id={dId} className="h-switch-desc">
            {p.description}
        </span>
    );
    return (
        <div className={cx("h-switch-row", p.disabled && "h-disabled")} onClick={flip}>
            <div className="h-col h-grow">
                {lNode}
                {dNode}
            </div>
            <div onClick={(e) => e.stopPropagation()}>{btn}</div>
        </div>
    );
}
export const Toggle = Switch;

export interface SegmentedOption<T extends string = string> {
    value: T;
    label: R.ReactNode;
    hint?: string;
    danger?: boolean;
    disabled?: boolean;
}
export interface SegmentedControlProps<T extends string = string> {
    value: T;
    options: readonly SegmentedOption<T>[];
    onChange: (v: T) => void;
    ariaLabel?: string;
    className?: string;
}

export function SegmentedControl<T extends string = string>(p: SegmentedControlProps<T>) {
    const item = (o: SegmentedOption<T>) => {
        const on = o.value === p.value;
        const cls = cx("h-seg-btn", on && "h-seg-btn-active", o.danger && "h-seg-btn-danger");
        const click = () => !o.disabled && !on && p.onChange(o.value);
        return (
            <button
                key={o.value}
                type="button"
                role="radio"
                aria-checked={on}
                disabled={o.disabled}
                className={cls}
                onClick={click}
            >
                <span>{o.label}</span>
                {o.hint && <span className="h-seg-hint">{o.hint}</span>}
            </button>
        );
    };
    return (
        <div role="radiogroup" aria-label={p.ariaLabel} className={cx("h-seg", p.className)}>
            {p.options.map(item)}
        </div>
    );
}
export const Segmented = SegmentedControl;

export interface SelectMenuOption<T extends string = string> {
    value: T;
    label: string;
    description?: string;
    icon?: R.ReactNode;
    disabled?: boolean;
}
export interface SelectMenuProps<T extends string = string> {
    value: T;
    options: readonly SelectMenuOption<T>[];
    onChange: (v: T) => void;
    placeholder?: string;
    ariaLabel?: string;
    id?: string;
    disabled?: boolean;
    size?: "sm" | "md";
    placement?: "bottom" | "top";
    align?: "left" | "right";
    className?: string;
    triggerContent?: R.ReactNode;
    searchable?: boolean;
    searchPlaceholder?: string;
}

export function SelectMenu<T extends string = string>(p: SelectMenuProps<T>) {
    const { t } = useI18n(),
        [m, setM] = useState({ open: false, q: "", idx: 0 }),
        trigRef = useRef<HTMLButtonElement | null>(null);
    const aria = p.ariaLabel ?? "Select option",
        isSearch = p.searchable ?? p.options.length > 7,
        q = isSearch ? m.q.trim().toLowerCase() : "";
    const match = (o: SelectMenuOption<T>) =>
        `${o.label} ${o.description ?? ""} ${o.value}`.toLowerCase().includes(q);
    const list = q ? p.options.filter(match) : p.options;
    const sel = p.options.find((o) => o.value === p.value);
    const close = () => setM({ open: false, q: "", idx: 0 });
    const open = () => {
        const i = p.options.findIndex((o) => o.value === p.value && !o.disabled);
        const first = p.options.findIndex((o) => !o.disabled);
        setM({ open: true, q: "", idx: Math.max(0, i >= 0 ? i : first) });
    };
    const commit = (o?: SelectMenuOption<T>) => {
        if (!o || o.disabled) return;
        p.onChange(o.value);
        close();
        trigRef.current?.focus({ preventScroll: true });
    };
    const onEsc = (e: { preventDefault(): void; stopPropagation(): void }) => {
        e.preventDefault();
        e.stopPropagation();
        if (m.q) setM((x) => ({ ...x, q: "", idx: 0 }));
        else {
            close();
            trigRef.current?.focus({ preventScroll: true });
        }
    };
    const onKey = (e: R.KeyboardEvent, sp: boolean) => {
        if (p.disabled || e.nativeEvent.isComposing || e.keyCode === 229) return;
        if (!m.open) {
            if (/^(ArrowDown|Enter| )$/u.test(e.key)) {
                e.preventDefault();
                open();
            }
            return;
        }
        const step = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0;
        if (step) {
            e.preventDefault();
            for (let s = 1; s <= list.length; s++) {
                const ni = (m.idx + step * s + list.length) % list.length;
                if (!list[ni]?.disabled) return setM((x) => ({ ...x, idx: ni }));
            }
        } else if (e.key === "Enter" || (sp && e.key === " ")) {
            e.preventDefault();
            commit(list[m.idx]);
        } else if (e.key === "Escape") onEsc(e);
    };
    const trigCls = `h-select-trigger h-select-${p.size ?? "sm"}`;
    const chevCls = cx("h-select-chev", m.open && "h-select-chev-open");
    const optNode = (o: SelectMenuOption<T>, i: number) => {
        const active = o.value === p.value;
        const cls = cx(
            "h-select-item",
            active && "h-select-item-sel",
            i === m.idx && !o.disabled && "h-select-item-focus",
        );
        const enter = () => !o.disabled && setM((x) => ({ ...x, idx: i }));
        return (
            <button
                key={o.value}
                type="button"
                role="option"
                aria-selected={active}
                disabled={o.disabled}
                className={cls}
                onMouseEnter={enter}
                onClick={() => commit(o)}
            >
                {o.icon}
                <span className="h-col h-grow">
                    <span className="h-ellipsis">{o.label}</span>
                    {o.description && (
                        <span className="h-select-desc h-ellipsis">{o.description}</span>
                    )}
                </span>
                <span className="h-select-check">{active && <CheckIcon size={13} />}</span>
            </button>
        );
    };
    return (
        <div className={cx("h-select-wrap", p.className)}>
            <button
                ref={trigRef}
                id={p.id}
                type="button"
                role="combobox"
                aria-expanded={m.open}
                aria-haspopup="listbox"
                aria-label={aria}
                disabled={p.disabled}
                className={trigCls}
                onClick={() => (m.open ? close() : open())}
                onKeyDown={(e) => onKey(e, true)}
            >
                {p.triggerContent ?? (
                    <>
                        <span className="h-select-val">
                            {sel?.icon}
                            <span className="h-ellipsis">
                                {sel?.label ?? p.placeholder ?? t("Select...")}
                            </span>
                        </span>
                        <ChevronDownIcon size={13} className={chevCls} />
                    </>
                )}
            </button>
            <Popover
                role="listbox"
                gap={4}
                minWidth={160}
                maxWidth={340}
                matchAnchorWidth
                maxHeightCap={280}
                open={m.open}
                anchorRef={trigRef}
                onClose={close}
                onEscape={onEsc}
                ariaLabel={aria}
                placement={p.placement ?? "bottom"}
                align={p.align ?? "left"}
                deps={[list.length, isSearch]}
            >
                {isSearch && (
                    <SearchBox
                        autoFocus
                        className="h-select-search"
                        value={m.q}
                        onChange={(v) => setM((x) => ({ ...x, q: v, idx: 0 }))}
                        placeholder={p.searchPlaceholder ?? t("Filter...")}
                        ariaLabel={`Filter ${aria}`}
                        onKeyDown={(e) => onKey(e, false)}
                    />
                )}
                <div className="h-select-items">
                    {list.length ? (
                        list.map(optNode)
                    ) : (
                        <div className="h-select-empty" role="status">
                            {t("No matches")}
                        </div>
                    )}
                </div>
            </Popover>
        </div>
    );
}

export type BadgeVariant = "neutral" | "blue" | "emerald" | "amber" | "rose" | "violet";
export type ButtonVariant = "primary" | "secondary" | "ghost" | "danger" | "success" | "warning";
export type ButtonSize = "xs" | "sm" | "md" | "icon";

type BtnP = R.ButtonHTMLAttributes<HTMLButtonElement> & {
    variant?: ButtonVariant;
    size?: ButtonSize;
    icon?: R.ReactNode;
    testId?: string;
};

export function Btn(p: BtnP) {
    const {
        variant = "secondary",
        size = "xs",
        type = "button",
        icon,
        testId,
        className,
        children,
        ...rest
    } = p;
    const szCls = size === "icon" ? "h-icon-btn" : `h-btn-${size}`;
    const cls = cx("h-btn", `h-btn-${variant}`, szCls, className);
    return (
        <button type={type} className={cls} data-testid={testId} {...rest}>
            {icon}
            {children !== undefined && <span>{children}</span>}
        </button>
    );
}
export function IconBtn({
    label,
    title,
    variant = "ghost",
    ...rest
}: Omit<BtnP, "size"> & { label: string }) {
    return (
        <Btn variant={variant} size="icon" aria-label={label} title={title ?? label} {...rest} />
    );
}
export function Tag(p: Cls & { variant?: BadgeVariant; mono?: boolean; children: R.ReactNode }) {
    const cls = cx("h-badge", `h-badge-${p.variant ?? "neutral"}`, p.mono && "h-mono", p.className);
    return <span className={cls}>{p.children}</span>;
}
export function Dot(p: Cls & { status: string; title?: string }) {
    const cls = cx("h-dot", `h-dot-${p.status}`, p.className);
    return <span className={cls} title={p.title} aria-hidden={p.title ? undefined : true} />;
}
export function Monogram(p: Cls & { name: string; seed?: string; lg?: boolean }) {
    const idx = monogramIndex(p.seed ?? p.name);
    const cls = cx("h-mono-badge", `h-mono-${idx}`, p.lg && "h-mono-lg", p.className);
    return (
        <span className={cls} aria-hidden="true">
            {monogramLetters(p.name)}
        </span>
    );
}
export function Spinner(p: Cls & { size?: number }) {
    const s = p.size ?? 14;
    return (
        <span
            className={cx("h-spinner", p.className)}
            style={{ width: s, height: s }}
            aria-hidden="true"
        />
    );
}
export function Input(
    p: Omit<R.InputHTMLAttributes<HTMLInputElement>, "size"> & { size?: "sm" | "md" },
) {
    const { size = "sm", className, ...rest } = p;
    return <input className={cx("h-input", `h-input-${size}`, className)} {...rest} />;
}
export function Textarea({ className, ...rest }: R.TextareaHTMLAttributes<HTMLTextAreaElement>) {
    return <textarea className={cx("h-textarea", className)} {...rest} />;
}

type ConfirmP = Pick<BtnP, "variant" | "size" | "icon" | "disabled" | "className" | "title"> & {
    label?: string;
    confirmLabel?: string;
    onConfirm: () => unknown;
    iconOnly?: boolean;
    ariaLabel?: string;
    confirmClassName?: string;
    cancelClassName?: string;
    cancelAriaLabel?: string;
    cancelIcon?: R.ReactNode;
    resetKey?: unknown;
};
export function ConfirmButton(p: ConfirmP) {
    const { t } = useI18n(),
        [armed, setArmed] = useState(false),
        sz = p.size ?? "xs",
        disarm = () => setArmed(false);
    useEffect(disarm, [p.resetKey, p.disabled]);
    if (armed) {
        const go = () => (disarm(), void p.onConfirm());
        const cBtn = (
            <Btn
                variant="ghost"
                size={sz}
                className={p.cancelClassName}
                aria-label={p.cancelAriaLabel}
                disabled={p.disabled}
                onClick={disarm}
            >
                {p.cancelIcon ?? t("Cancel")}
            </Btn>
        );
        const okBtn = (
            <Btn
                variant="danger"
                size={sz}
                className={p.confirmClassName}
                disabled={p.disabled}
                onClick={go}
            >
                {p.confirmLabel ?? t("Confirm")}
            </Btn>
        );
        return (
            <span className="h-row">
                {cBtn}
                {okBtn}
            </span>
        );
    }
    const lbl = p.ariaLabel ?? p.label ?? t("Delete");
    const base = {
        variant: p.variant ?? ("ghost" as const),
        className: p.className,
        disabled: p.disabled,
        onClick: () => setArmed(true),
    };
    if (p.iconOnly)
        return (
            <IconBtn {...base} label={lbl} title={p.title ?? lbl}>
                {p.icon ?? <TrashIcon size={13} />}
            </IconBtn>
        );
    return (
        <Btn {...base} size={sz} icon={p.icon} aria-label={p.ariaLabel} title={p.title}>
            {p.label}
        </Btn>
    );
}

type CopyP = Pick<BtnP, "variant" | "className" | "title" | "testId"> & {
    text: string;
    label?: string;
    copiedLabel?: string;
    ariaLabel?: string;
    copiedAriaLabel?: string;
    iconSize?: number;
    iconOnly?: boolean;
    copiedClass?: string;
    onCopiedChange?: (c: boolean) => void;
};
export function CopyButton(p: CopyP) {
    const { t } = useI18n(),
        { copied, copy } = useCopyFeedback(),
        cb = useRef(p.onCopiedChange);
    cb.current = p.onCopiedChange;
    useEffect(() => cb.current?.(copied), [copied]);
    const lbl = p.label ?? t("Copy"),
        aria = copied ? (p.copiedAriaLabel ?? p.ariaLabel) : p.ariaLabel,
        tip = p.title ?? aria ?? lbl,
        sz = p.iconSize ?? 13;
    const ico = copied ? <CheckIcon size={sz} /> : <CopyIcon size={sz} />;
    const cls = cx(p.className, copied && p.copiedClass);
    const base = {
        variant: p.variant ?? ("ghost" as const),
        className: cls,
        title: tip,
        testId: p.testId,
        onClick: () => copy(p.text),
    };
    if (p.iconOnly)
        return (
            <IconBtn {...base} label={aria ?? tip}>
                {ico}
            </IconBtn>
        );
    return (
        <Btn {...base} size="xs" icon={ico} aria-label={aria}>
            {copied ? (p.copiedLabel ?? t("Copied")) : lbl}
        </Btn>
    );
}
export const CopyBtn = CopyButton;

export function SearchBox(
    p: Cls & {
        value: string;
        onChange: (v: string) => void;
        placeholder?: string;
        ariaLabel?: string;
        autoFocus?: boolean;
        onKeyDown?: (e: R.KeyboardEvent<HTMLInputElement>) => void;
    },
) {
    const { t } = useI18n(),
        ref = useRef<HTMLInputElement | null>(null),
        ph = p.placeholder ?? t("Search...");
    const clr = () => (p.onChange(""), ref.current?.focus({ preventScroll: true }));
    return (
        <div className={cx("h-search", p.className)}>
            <SearchIcon size={13} className="h-muted-icon" />
            <input
                ref={ref}
                type="text"
                autoFocus={p.autoFocus}
                value={p.value}
                aria-label={p.ariaLabel ?? ph}
                placeholder={ph}
                className="h-search-input"
                onChange={(e) => p.onChange(e.target.value)}
                onKeyDown={p.onKeyDown}
            />
            {p.value && (
                <button
                    type="button"
                    className="h-icon-clear"
                    aria-label={t("Clear filter")}
                    onClick={clr}
                >
                    <XIcon size={12} />
                </button>
            )}
        </div>
    );
}

export function HighlightText({ text, query }: { text: string; query?: string }) {
    const q = query?.trim();
    if (!q) return <>{text}</>;
    const re = new RegExp(`(${q.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")})`, "giu");
    const part = (s: string, i: number) =>
        i % 2 ? (
            <mark key={i} className="harness-find-hit">
                {s}
            </mark>
        ) : (
            s
        );
    return <Fragment>{text.split(re).map(part)}</Fragment>;
}

export function ToastStack(
    p: Cls & { toasts: readonly ToastNotice[]; onDismiss: (id: number) => void },
) {
    const { t } = useI18n();
    if (!p.toasts.length) return null;
    const item = (it: ToastNotice) => (
        <div key={it.id} className={`h-toast h-toast-${it.tone}`}>
            <span className="h-toast-text">{it.text}</span>
            {it.onUndo && (
                <Btn variant="ghost" size="xs" onClick={it.onUndo}>
                    {it.undoLabel ?? t("Undo")}
                </Btn>
            )}
            <IconBtn label={t("Dismiss")} onClick={() => p.onDismiss(it.id)}>
                <XIcon size={12} />
            </IconBtn>
        </div>
    );
    return (
        <div className={cx("h-toast-stack", p.className)} role="status" aria-live="polite">
            {p.toasts.map(item)}
        </div>
    );
}

type FieldP = Cls & {
    label?: R.ReactNode;
    htmlFor?: string;
    hint?: R.ReactNode;
    error?: R.ReactNode;
    id?: string;
    row?: boolean;
    children: R.ReactNode;
};
export function Field(p: FieldP) {
    const msg =
        p.error != null ? (
            <div className="h-field-error">{p.error}</div>
        ) : p.hint != null ? (
            <div className="h-field-hint">{p.hint}</div>
        ) : null;
    return (
        <div id={p.id} className={cx("h-field", p.row && "h-field-row", p.className)}>
            {p.label != null && (
                <label className="h-field-label" htmlFor={p.htmlFor}>
                    {p.label}
                </label>
            )}
            <div className="h-field-ctrl">{p.children}</div>
            {msg}
        </div>
    );
}
export const FieldRow = ({ inline, ...rest }: Omit<FieldP, "row"> & { inline?: boolean }) => (
    <Field row={inline} {...rest} />
);
export function SectionCard(
    p: Cls & {
        title?: R.ReactNode;
        subtitle?: R.ReactNode;
        actions?: R.ReactNode;
        children: R.ReactNode;
    },
) {
    const hasHead = p.title != null || p.actions != null;
    return (
        <section className={cx("h-card", p.className)}>
            {hasHead && (
                <div className="h-card-head">
                    <div className="h-col h-grow">
                        {p.title != null && <div className="h-card-title">{p.title}</div>}
                        {p.subtitle != null && <div className="h-card-sub">{p.subtitle}</div>}
                    </div>
                    {p.actions != null && <div className="h-row">{p.actions}</div>}
                </div>
            )}
            {p.children}
        </section>
    );
}
export function SettingRow(
    p: Cls & {
        label: R.ReactNode;
        description?: R.ReactNode;
        control: R.ReactNode;
        testId?: string;
    },
) {
    return (
        <div className={cx("h-setting-row", p.className)} data-testid={p.testId}>
            <div className="h-col h-grow">
                <div className="h-setting-label">{p.label}</div>
                {p.description != null && <div className="h-setting-desc">{p.description}</div>}
            </div>
            <div className="h-setting-ctrl">{p.control}</div>
        </div>
    );
}
export function EmptyState(
    p: Cls & {
        icon?: R.ReactNode;
        title: R.ReactNode;
        description?: R.ReactNode;
        action?: R.ReactNode;
    },
) {
    return (
        <div className={cx("h-empty", p.className)}>
            {p.icon && <div className="h-empty-icon">{p.icon}</div>}
            <div className="h-empty-title">{p.title}</div>
            {p.description && <div className="h-empty-desc">{p.description}</div>}
            {p.action && <div className="h-empty-action">{p.action}</div>}
        </div>
    );
}
