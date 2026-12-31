import {
    autoUpdate,
    computePosition,
    flip,
    offset,
    shift,
    size,
    type Placement,
} from "@floating-ui/dom";
import {
    useEffect,
    useLayoutEffect,
    useRef,
    type CSSProperties,
    type DependencyList,
    type ReactNode,
    type RefObject,
} from "react";
import { createPortal } from "react-dom";

export interface UseDismissibleOptions {
    readonly ref: RefObject<HTMLElement | null>;
    readonly extraRefs?: readonly RefObject<HTMLElement | null>[];
    readonly ignoreSelector?: string;
    readonly capture?: boolean;
    readonly event?: "mousedown" | "pointerdown";
    readonly escape?: boolean | ((e: KeyboardEvent) => boolean | void);
    readonly escapeCapture?: boolean;
    readonly preventDefault?: boolean;
}

export function useDismissible(
    open: boolean,
    onClose: () => void,
    opts: UseDismissibleOptions,
): void {
    const refs = useRef({ onClose, opts });
    refs.current = { onClose, opts };
    const {
        ref,
        ignoreSelector,
        capture = false,
        event = "mousedown",
        escapeCapture = false,
    } = opts;
    const escOn = opts.escape !== false;

    useEffect(() => {
        if (!open) return undefined;
        const target = capture || event === "pointerdown" ? document : window;
        const onOut = (e: Event) => {
            const node = e.target as Node | null;
            if (ignoreSelector && node instanceof Element && node.closest(ignoreSelector)) return;
            const path = typeof e.composedPath === "function" ? e.composedPath() : undefined;
            const all = [ref, ...(refs.current.opts.extraRefs ?? [])];
            if (
                !all.some(
                    (r) =>
                        r.current &&
                        ((node && r.current.contains(node)) || path?.includes(r.current)),
                )
            )
                refs.current.onClose();
        };
        const onKey = (e: Event) => {
            const ke = e as KeyboardEvent;
            if (ke.isComposing || ke.keyCode === 229 || ke.key !== "Escape") return;
            const esc = refs.current.opts.escape;
            if (typeof esc === "function") return void esc(ke);
            if (refs.current.opts.preventDefault !== false) ke.preventDefault();
            ke.stopPropagation();
            refs.current.onClose();
        };
        target.addEventListener(event, onOut, capture);
        if (escOn) window.addEventListener("keydown", onKey, escapeCapture);
        return () => {
            target.removeEventListener(event, onOut, capture);
            if (escOn) window.removeEventListener("keydown", onKey, escapeCapture);
        };
    }, [open, ref, ignoreSelector, capture, event, escOn, escapeCapture]);
}

const ESC_BLOCK = '[role="dialog"], [role="menu"], [role="listbox"]';

export function useEscapeGuard(
    active: boolean,
    onEscape: () => boolean | void,
    opts?: { readonly allowEditableSelector?: string; readonly extraBlockingSelector?: string },
): void {
    const fnRef = useRef(onEscape);
    fnRef.current = onEscape;
    const allow = opts?.allowEditableSelector;
    const extra = opts?.extraBlockingSelector;
    useEffect(() => {
        if (!active) return undefined;
        const sel = extra ? `${ESC_BLOCK}, ${extra}` : ESC_BLOCK;
        const onKey = (e: globalThis.KeyboardEvent) => {
            if (e.key !== "Escape" || e.defaultPrevented || e.isComposing || e.keyCode === 229)
                return;
            if (e.metaKey || e.ctrlKey || e.altKey) return;
            const el = (
                e.target instanceof HTMLElement ? e.target : document.activeElement
            ) as HTMLElement | null;
            if (el?.closest(".xterm") || document.querySelector(sel)) return;
            const ed =
                el && (/^(?:INPUT|TEXTAREA|SELECT)$/u.test(el.tagName) || el.isContentEditable);
            if ((!ed || (allow && el?.closest(allow))) && fnRef.current() !== false)
                e.preventDefault();
        };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
    }, [active, allow, extra]);
}

export interface FloatingPositionOptions {
    readonly placement?: "top" | "bottom";
    readonly align?: "left" | "right";
    readonly gap?: number;
    readonly margin?: number;
    readonly width?: number;
    readonly minWidth?: number;
    readonly maxWidth?: number;
    readonly estWidth?: number;
    readonly estHeight?: number;
    readonly minFlipHeight?: number;
    readonly maxHeightCap?: number;
    readonly minMaxHeight?: number;
    readonly matchAnchorWidth?: boolean;
    readonly deps?: DependencyList;
}

export function useFloatingPosition(
    open: boolean,
    anchorRef: RefObject<HTMLElement | null>,
    panelRef: RefObject<HTMLElement | null>,
    opts: FloatingPositionOptions = {},
): void {
    const optsRef = useRef(opts);
    optsRef.current = opts;
    const {
        placement = "bottom",
        align = "left",
        gap = 6,
        margin = 10,
        minMaxHeight = 120,
        deps = [],
    } = opts;

    useLayoutEffect(() => {
        if (!open || !anchorRef.current || !panelRef.current) return undefined;
        const anchor = anchorRef.current,
            panel = panelRef.current;
        const desired: Placement = `${placement}-${align === "right" ? "end" : "start"}`;
        let cancelled = false;
        const stop = autoUpdate(anchor, panel, () => {
            const c = optsRef.current;
            const pad = c.margin ?? margin;
            void computePosition(anchor, panel, {
                strategy: "fixed",
                placement: desired,
                middleware: [
                    offset(c.gap ?? gap),
                    flip({ padding: pad, fallbackAxisSideDirection: "start" }),
                    shift({ padding: pad }),
                    size({
                        padding: pad,
                        apply({ rects, availableHeight, availableWidth, elements }) {
                            const st = elements.floating.style;
                            const vw = Math.max(120, availableWidth);
                            const maxW = c.maxWidth ? Math.min(c.maxWidth, vw) : vw;
                            if (c.width !== undefined) st.width = `${Math.min(c.width, maxW)}px`;
                            else if (c.matchAnchorWidth)
                                st.width = `${Math.min(Math.max(c.minWidth ?? 0, rects.reference.width), maxW)}px`;
                            else if (c.minWidth !== undefined)
                                st.minWidth = `${Math.min(c.minWidth, maxW)}px`;
                            st.maxWidth = `${maxW}px`;
                            st.maxHeight = `${Math.floor(Math.max(c.minMaxHeight ?? minMaxHeight, Math.min(c.maxHeightCap ?? availableHeight, availableHeight)))}px`;
                        },
                    }),
                ],
            }).then(({ x, y }) => {
                if (cancelled) return;
                Object.assign(panel.style, {
                    position: "fixed",
                    left: `${Math.round(x)}px`,
                    top: `${Math.round(y)}px`,
                    visibility: "visible",
                });
            });
        });
        return () => {
            cancelled = true;
            stop();
        };
    }, [open, anchorRef, panelRef, placement, align, gap, margin, minMaxHeight, ...deps]);
}

export interface PopoverProps extends FloatingPositionOptions {
    readonly open: boolean;
    readonly anchorRef: RefObject<HTMLElement | null>;
    readonly onClose: () => void;
    readonly onEscape?: (e: KeyboardEvent) => boolean | void;
    readonly extraRefs?: readonly RefObject<HTMLElement | null>[];
    readonly role?: string;
    readonly ariaLabel?: string;
    readonly className?: string;
    readonly style?: CSSProperties;
    readonly testId?: string;
    readonly children: ReactNode;
}

const HIDDEN_POS: CSSProperties = { position: "fixed", top: 0, left: 0, visibility: "hidden" };

export function Popover(p: PopoverProps) {
    const {
        open,
        anchorRef,
        onClose,
        onEscape,
        extraRefs,
        role = "dialog",
        ariaLabel,
        className,
        style,
        testId,
        children,
        ...pos
    } = p;
    const panelRef = useRef<HTMLDivElement | null>(null);
    useFloatingPosition(open, anchorRef, panelRef, pos);
    useDismissible(open, onClose, {
        ref: panelRef,
        extraRefs: [anchorRef, ...(extraRefs ?? [])],
        escapeCapture: true,
        ...(onEscape ? { escape: onEscape } : {}),
    });
    if (!open) return null;
    const panel = (
        <div
            ref={panelRef}
            role={role}
            aria-label={ariaLabel}
            data-testid={testId}
            className={className ? `h-popover ${className}` : "h-popover"}
            style={{ ...HIDDEN_POS, ...style }}
        >
            {children}
        </div>
    );
    return typeof document !== "undefined" ? createPortal(panel, document.body) : panel;
}
