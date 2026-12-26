import { useEffect, useRef, useState } from "react";

import type { WebApplicationDescriptor, WebPageDescriptor } from "@portable-devshell/shared";

import { pageRoute, type WebPage, type WebRoute } from "../../app/Route.js";
import { isAndroidHost } from "../../app/android/Bridge.js";
import { ChevronDownIcon, ExtensionIcon, PageIcon } from "./Icons.js";

const basePages: Array<{ page: WebPage; label: string }> = [
    { page: "explorer", label: "Explorer" },
    { page: "terminal", label: "Terminal" },
    { page: "messages", label: "Messages" },
    { page: "audit", label: "Audit" },
];

function resolvedNavPage(active: WebRoute): WebPage | "extension" {
    if (active.page === "overview" || active.page === "instances" || active.page === "extensions") {
        return "explorer";
    }
    return active.page;
}

export function PageSwitcher({
    active,
    applications,
    extensionPages,
    counts,
    navigate,
}: {
    active: WebRoute;
    applications: readonly WebApplicationDescriptor[];
    extensionPages: readonly WebPageDescriptor[];
    counts: {
        extensionsFailed?: number;
        instances: number;
        oauthPending?: number;
        pendingApprovals?: number;
    };
    navigate(route: WebRoute): void;
}) {
    const [open, setOpen] = useState(false);
    const root = useRef<HTMLDivElement>(null);
    const activeTrigger = useRef<HTMLButtonElement | null>(null);
    const pages = isAndroidHost()
        ? [...basePages, { page: "device" as const, label: "Device" }]
        : basePages;
    const activePage = resolvedNavPage(active);
    const current = pages.find((item) => item.page === activePage) ?? pages[0]!;
    const extensionPage =
        active.page === "extension"
            ? extensionPages.find((item) => item.id === active.id)
            : undefined;
    const currentLabel = extensionPage?.title ?? current.label;
    const standaloneApplications = applications;
    const attentionCount =
        (counts.pendingApprovals ?? 0) +
        counts.instances +
        (counts.extensionsFailed ?? 0) +
        (counts.oauthPending ?? 0);

    useEffect(() => {
        if (!open) return;
        const onPointerDown = (event: PointerEvent) => {
            if (event.target instanceof Node && root.current?.contains(event.target) !== true) {
                setOpen(false);
            }
        };
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key === "Escape") {
                setOpen(false);
                queueMicrotask(() => activeTrigger.current?.focus());
            }
        };
        document.addEventListener("pointerdown", onPointerDown);
        document.addEventListener("keydown", onKeyDown);
        return () => {
            document.removeEventListener("pointerdown", onPointerDown);
            document.removeEventListener("keydown", onKeyDown);
        };
    }, [open]);

    return (
        <div className="page-navigation" ref={root}>
            <nav aria-label="Primary navigation" className="desktop-page-nav">
                {pages.map((item) => {
                    const badge = pageBadge(item.page, counts);
                    return (
                        <button
                            aria-label={item.label}
                            aria-current={activePage === item.page ? "page" : undefined}
                            className={activePage === item.page ? "selected" : ""}
                            data-page={item.page}
                            key={item.page}
                            onClick={() => navigate(pageRoute(item.page))}
                            type="button"
                        >
                            <span className="nav-icon-pill">
                                <PageIcon page={item.page} size={18} />
                            </span>
                            <span className="nav-text-label">{item.label}</span>
                            {badge === undefined || badge === 0 ? null : (
                                <span className="badge">{badge}</span>
                            )}
                        </button>
                    );
                })}
            </nav>
            <div className="page-switcher">
                <button
                    aria-controls="page-switcher-popover"
                    aria-expanded={open}
                    aria-label={`Switch page, current ${currentLabel}`}
                    className="page-switcher-trigger"
                    onClick={(event) => {
                        activeTrigger.current = event.currentTarget;
                        setOpen((value) => !value);
                    }}
                    type="button"
                >
                    {extensionPage === undefined ? (
                        <PageIcon page={current.page} size={16} />
                    ) : (
                        <ExtensionIcon size={16} />
                    )}
                    <span>{currentLabel}</span>
                    {attentionCount > 0 ? (
                        <span
                            aria-label={`${attentionCount} items need attention`}
                            className="badge"
                        >
                            {attentionCount}
                        </span>
                    ) : null}
                    <ChevronDownIcon size={15} />
                </button>
                {extensionPages.length === 0 && standaloneApplications.length === 0 ? null : (
                    <button
                        aria-controls="page-switcher-popover"
                        aria-expanded={open}
                        aria-label="Open Extension navigation"
                        className="desktop-extension-trigger"
                        onClick={(event) => {
                            activeTrigger.current = event.currentTarget;
                            setOpen((value) => !value);
                        }}
                        type="button"
                    >
                        <ExtensionIcon size={16} />
                        <span>Extensions</span>
                        <ChevronDownIcon size={14} />
                    </button>
                )}
            </div>
            {open ? (
                <div aria-label="Pages" className="page-switcher-menu" id="page-switcher-popover">
                    <div className="mobile-page-menu">
                        {pages.map((item) => {
                            const badge = pageBadge(item.page, counts);
                            return (
                                <button
                                    aria-current={activePage === item.page ? "page" : undefined}
                                    className={activePage === item.page ? "selected" : ""}
                                    key={item.page}
                                    onClick={() => {
                                        setOpen(false);
                                        navigate(pageRoute(item.page));
                                    }}
                                    type="button"
                                >
                                    <span className="nav-item-label">
                                        <PageIcon page={item.page} size={17} />
                                        <span>{item.label}</span>
                                    </span>
                                    {badge === undefined || badge === 0 ? null : (
                                        <span className="badge">{badge}</span>
                                    )}
                                </button>
                            );
                        })}
                    </div>
                    {extensionPages.length === 0 && standaloneApplications.length === 0 ? null : (
                        <>
                            <div className="page-switcher-separator" role="separator" />
                            <span className="page-switcher-section">Extensions</span>
                            {extensionPages.map((page) => (
                                <button
                                    aria-current={
                                        active.page === "extension" && active.id === page.id
                                            ? "page"
                                            : undefined
                                    }
                                    className={
                                        active.page === "extension" && active.id === page.id
                                            ? "selected"
                                            : ""
                                    }
                                    key={`extension-page:${page.extensionId}:${page.id}`}
                                    onClick={() => {
                                        setOpen(false);
                                        navigate({ page: "extension", id: page.id });
                                    }}
                                    type="button"
                                >
                                    {page.title}
                                </button>
                            ))}
                            {standaloneApplications.map((application) => (
                                <a
                                    href={extensionApplicationHref(application.id)}
                                    key={`extension-app:${application.extensionId}:${application.id}`}
                                    onClick={() => setOpen(false)}
                                    rel="noreferrer"
                                    target="_blank"
                                >
                                    {extensionPages.some((page) => page.id === application.id)
                                        ? `${application.title} Web UI`
                                        : application.title}
                                </a>
                            ))}
                        </>
                    )}
                </div>
            ) : null}
        </div>
    );
}

function pageBadge(
    page: WebPage,
    counts: {
        extensionsFailed?: number;
        instances: number;
        oauthPending?: number;
        pendingApprovals?: number;
    },
): number | undefined {
    if (page === "explorer") {
        const total =
            counts.instances + (counts.extensionsFailed ?? 0) + (counts.oauthPending ?? 0);
        return total > 0 ? total : undefined;
    }
    if (page === "audit") {
        const pending = counts.pendingApprovals ?? 0;
        return pending > 0 ? pending : undefined;
    }
    return undefined;
}

export function extensionApplicationHref(id: string): string {
    return `./extensions/${encodeURIComponent(id)}/`;
}
