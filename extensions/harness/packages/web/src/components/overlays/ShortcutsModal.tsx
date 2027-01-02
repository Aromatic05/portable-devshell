import { useI18n } from "../../context/HarnessContext.js";
import { Dialog } from "../ui/Dialog.js";
import styles from "../../styles/Overlays.module.css";

interface ShortcutGroup {
    readonly title: string;
    readonly items: readonly {
        readonly keys: readonly string[];
        readonly description: string;
    }[];
}

function buildShortcutGroups(isMac: boolean): readonly ShortcutGroup[] {
    const mod = (k: string) => (isMac ? `⌘${k}` : `Ctrl+${k}`);
    return [
        {
            title: "Navigation",
            items: [
                { keys: [mod("K")], description: "Command Palette" },
                { keys: [mod(",")], description: "Settings" },
                { keys: [mod("F")], description: "Find in Thread" },
                { keys: [mod("B")], description: "Toggle Sidebar" },
                { keys: [mod("J")], description: "Toggle Terminal Drawer" },
                { keys: [mod("/")], description: "Keyboard Shortcuts" },
            ],
        },
        {
            title: "Composer",
            items: [
                { keys: ["Enter", mod("Enter")], description: "Send message" },
                { keys: ["Shift+Enter"], description: "Insert newline in composer" },
                { keys: [isMac ? "⌘⇧S" : "Ctrl+Shift+S"], description: "Stash draft" },
                { keys: ["/"], description: "Slash commands" },
                { keys: ["@"], description: "Mention workspace files" },
                { keys: ["$"], description: "Invoke skills" },
                { keys: ["Esc"], description: "Abort run / Close dialog" },
            ],
        },
    ];
}

export function ShortcutsModal({ onClose }: { readonly onClose: () => void }) {
    const { t } = useI18n();
    const isMac =
        typeof navigator !== "undefined" &&
        /Mac|iPhone|iPad|iPod/iu.test(navigator.platform || navigator.userAgent);
    const groups = buildShortcutGroups(isMac);
    return (
        <Dialog open title={t("Keyboard Shortcuts")} onClose={onClose} size="md">
            <div className={styles.shortcutsGroups} data-testid="shortcuts-modal">
                {groups.map((group) => (
                    <section key={group.title} className={styles.sectionGroup}>
                        <h3 className={styles.subhead}>{t(group.title)}</h3>
                        <div className={styles.shortcutsTable}>
                            {group.items.map((item) => (
                                <div key={item.description} className={styles.shortcutRow}>
                                    <span>{t(item.description)}</span>
                                    <span className={styles.row} style={{ gap: 4, flexShrink: 0 }}>
                                        {item.keys.map((key, idx) => (
                                            <span
                                                key={key}
                                                className={styles.row}
                                                style={{ gap: 4 }}
                                            >
                                                {idx > 0 ? (
                                                    <span className={styles.muted}>/</span>
                                                ) : null}
                                                <kbd className={styles.kbd}>{key}</kbd>
                                            </span>
                                        ))}
                                    </span>
                                </div>
                            ))}
                        </div>
                    </section>
                ))}
                <p className={styles.muted} style={{ margin: 0 }}>
                    {t(
                        "Use Ctrl instead of ⌘ on Linux and Windows. Panel single-key shortcuts apply when the Workspace Sheet launcher is open.",
                    )}
                </p>
            </div>
        </Dialog>
    );
}
