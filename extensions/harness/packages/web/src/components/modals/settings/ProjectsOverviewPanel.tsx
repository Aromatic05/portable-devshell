import type * as C from "@portable-devshell/harness-contracts";
import { useI18n } from "../../../lib/i18n.js";
import * as Ic from "../../ui/Icons.js";
import { Monogram, Tag } from "../../ui/Primitives.js";

export function ProjectsOverviewPanel(p: {
    projects: readonly C.ProjectRecord[];
    onSelect: (id: string) => void;
}) {
    const { t } = useI18n();
    if (!p.projects.length)
        return (
            <div className="empty-panel-state">
                <Ic.FolderIcon size={18} />
                <span>{t("No projects registered yet.")}</span>
            </div>
        );
    return (
        <div className="settings-stack">
            <div>
                <h3 className="settings-section-title">
                    {t("Registered Projects ({count})", { count: p.projects.length })}
                </h3>
                <div className="settings-section-sub">
                    {t(
                        "Select a project to configure its runtime defaults, instructions, permissions, and scripts.",
                    )}
                </div>
            </div>
            <div className="projects-overview-grid">
                {p.projects.map((pr) => (
                    <button
                        key={pr.id}
                        type="button"
                        className="project-overview-card"
                        onClick={() => p.onSelect(pr.id)}
                    >
                        <div className="project-overview-card-head">
                            <Monogram name={pr.name} />
                            <div className="provider-list-text">
                                <span className="provider-list-name">{pr.name}</span>
                                <span className="provider-list-meta mono" dir="ltr">
                                    {pr.target.instance}:{pr.target.path}
                                </span>
                            </div>
                        </div>
                        <div className="project-overview-card-meta">
                            {pr.defaultModel && <Tag mono>{pr.defaultModel}</Tag>}
                            {pr.gitWorktreeDefault && <Tag variant="blue">{t("Worktree")}</Tag>}
                            {(pr.approvalRules?.length ?? 0) > 0 && (
                                <Tag variant="violet">
                                    {t("{count} rules", { count: pr.approvalRules!.length })}
                                </Tag>
                            )}
                            {(pr.attachedEnvironments?.length ?? 0) > 0 && (
                                <Tag variant="amber">
                                    +{pr.attachedEnvironments!.length} env
                                    {pr.attachedEnvironments!.length > 1 ? "s" : ""}
                                </Tag>
                            )}
                        </div>
                    </button>
                ))}
            </div>
        </div>
    );
}
