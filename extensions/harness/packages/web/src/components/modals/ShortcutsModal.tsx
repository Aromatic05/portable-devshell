import { useI18n } from "../../lib/i18n.js";
import { Dialog } from "../ui/Dialog.js";

export interface ShortcutsModalProps {
    open: boolean;
    onClose: () => void;
}

interface ShortcutItem {
    readonly keys: readonly string[];
    readonly description: string;
}

interface ShortcutGroup {
    readonly title: string;
    readonly items: readonly ShortcutItem[];
}

const SHORTCUT_GROUPS: readonly ShortcutGroup[] = [
    {
        title: "Navigation",
        items: [
            { keys: ["⌘K"], description: "Command Palette" },
            { keys: ["⌘,"], description: "Settings" },
            { keys: ["⌘F"], description: "Find in Thread" },
            { keys: ["⌘/"], description: "Keyboard Shortcuts" },
        ],
    },
    {
        title: "Composer",
        items: [
            { keys: ["Enter", "⌘Enter"], description: "Send message" },
            { keys: ["/"], description: "Slash commands" },
            { keys: ["@"], description: "Mention workspace files" },
            { keys: ["$"], description: "Invoke skills" },
            { keys: ["Esc"], description: "Abort run / Close dialog" },
        ],
    },
    {
        title: "Panels",
        items: [
            { keys: ["D"], description: "Diff panel" },
            { keys: ["F"], description: "Files browser" },
            { keys: ["T"], description: "Terminal" },
            { keys: ["A"], description: "Subagents" },
        ],
    },
];

export function ShortcutsModal({ open, onClose }: ShortcutsModalProps) {
    const { t } = useI18n();
    return (
        <Dialog open={open} title={t("Keyboard Shortcuts")} onClose={onClose} size="md">
            <div className="shortcuts-modal" data-testid="shortcuts-modal">
                <div className="shortcuts-modal-groups">
                    {SHORTCUT_GROUPS.map((group) => (
                        <section key={group.title} className="shortcuts-group">
                            <h3 className="shortcuts-group-title">{t(group.title)}</h3>
                            <div className="shortcuts-list">
                                {group.items.map((item) => (
                                    <div key={item.description} className="shortcuts-row">
                                        <span className="shortcuts-desc">
                                            {t(item.description)}
                                        </span>
                                        <span className="shortcuts-keys">
                                            {item.keys.map((key, idx) => (
                                                <span key={key} className="shortcuts-key-part">
                                                    {idx > 0 ? (
                                                        <span className="shortcuts-key-sep">/</span>
                                                    ) : null}
                                                    <kbd className="kbd">{key}</kbd>
                                                </span>
                                            ))}
                                        </span>
                                    </div>
                                ))}
                            </div>
                        </section>
                    ))}
                </div>
                <p className="shortcuts-footer-hint">
                    {t(
                        "Use Ctrl instead of ⌘ on Linux and Windows. Panel single-key shortcuts apply when the Workspace Sheet launcher is open.",
                    )}
                </p>
            </div>
        </Dialog>
    );
}
