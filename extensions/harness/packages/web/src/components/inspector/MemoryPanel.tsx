import type { MemoryRecord, MemoryScope, ThreadRecord } from "@portable-devshell/harness-contracts";
import { useMemo, useState, type FormEvent } from "react";
import { Badge, type BadgeVariant } from "../ui/Badge.js";
import { Button } from "../ui/Button.js";
import { BrainIcon, PlusIcon, TrashIcon } from "../ui/Icons.js";
import { Input, Select, Textarea } from "../ui/Input.js";

export interface MemoryPanelProps {
    memories: readonly MemoryRecord[];
    activeThread?: ThreadRecord;
    onUpsertMemory: (input: {
        scope: MemoryScope;
        projectId?: string;
        threadId?: string;
        key: string;
        title: string;
        content: string;
        tags: string[];
        sourceThreadPath?: string;
    }) => void;
    onDeleteMemory: (memoryId: string) => void;
}

type ScopeFilter = "all" | MemoryScope;

function scopeVariant(scope: MemoryScope): BadgeVariant {
    switch (scope) {
        case "global":
            return "violet";
        case "project":
            return "blue";
        case "thread":
            return "emerald";
    }
}

export function MemoryPanel({
    memories,
    activeThread,
    onUpsertMemory,
    onDeleteMemory,
}: MemoryPanelProps) {
    const [scopeFilter, setScopeFilter] = useState<ScopeFilter>("all");
    const [query, setQuery] = useState("");
    const [showAddForm, setShowAddForm] = useState(false);

    const [scope, setScope] = useState<MemoryScope>("project");
    const [key, setKey] = useState("");
    const [title, setTitle] = useState("");
    const [content, setContent] = useState("");
    const [tagsInput, setTagsInput] = useState("");

    const filtered = useMemo(() => {
        const needle = query.trim().toLowerCase();
        return memories
            .filter((mem) => {
                if (scopeFilter !== "all" && mem.scope !== scopeFilter) {
                    return false;
                }
                if (needle.length === 0) {
                    return true;
                }
                const haystack = [
                    mem.key,
                    mem.title,
                    mem.content,
                    mem.tags.join(" "),
                    mem.sourceThreadPath ?? "",
                ]
                    .join(" ")
                    .toLowerCase();
                return haystack.includes(needle);
            })
            .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    }, [memories, scopeFilter, query]);

    const handleSubmit = (event: FormEvent): void => {
        event.preventDefault();
        if (key.trim().length === 0 || title.trim().length === 0 || content.trim().length === 0) {
            return;
        }
        const tags = tagsInput
            .split(",")
            .map((part) => part.trim())
            .filter((part) => part.length > 0);
        onUpsertMemory({
            scope,
            projectId: scope !== "global" ? activeThread?.projectId : undefined,
            threadId: scope === "thread" ? activeThread?.id : undefined,
            key: key.trim(),
            title: title.trim(),
            content: content.trim(),
            tags,
            sourceThreadPath: activeThread?.path,
        });
        setKey("");
        setTitle("");
        setContent("");
        setTagsInput("");
        setShowAddForm(false);
    };

    return (
        <>
            <div className="panel-card-header">
                <div className="segmented-control" role="group" aria-label="Memory scope filter">
                    {(["all", "global", "project", "thread"] as const).map((item) => (
                        <button
                            key={item}
                            type="button"
                            className={`segmented-btn${scopeFilter === item ? " segmented-btn--active" : ""}`}
                            onClick={() => setScopeFilter(item)}
                        >
                            {item}
                        </button>
                    ))}
                </div>
                <Button
                    variant="secondary"
                    size="xs"
                    onClick={() => setShowAddForm((prev) => !prev)}
                >
                    <PlusIcon size={12} />
                    <span>{showAddForm ? "Close" : "Add Memory"}</span>
                </Button>
            </div>

            <Input
                type="search"
                size="sm"
                aria-label="Search memories"
                placeholder="Search memory keys, content, tags..."
                value={query}
                onChange={(event) => setQuery(event.target.value)}
            />

            {showAddForm ? (
                <form className="panel-card" onSubmit={handleSubmit}>
                    <div className="form-row">
                        <div className="form-field">
                            <label className="form-label" htmlFor="mem-scope">
                                Scope
                            </label>
                            <Select
                                id="mem-scope"
                                size="sm"
                                value={scope}
                                onChange={(event) => setScope(event.target.value as MemoryScope)}
                            >
                                <option value="global">global</option>
                                <option value="project">project</option>
                                <option value="thread">thread</option>
                            </Select>
                        </div>
                        <div className="form-field">
                            <label className="form-label" htmlFor="mem-key">
                                Key
                            </label>
                            <Input
                                id="mem-key"
                                size="sm"
                                placeholder="repo.conventions"
                                value={key}
                                onChange={(event) => setKey(event.target.value)}
                                required
                            />
                        </div>
                    </div>
                    <div className="form-field">
                        <label className="form-label" htmlFor="mem-title">
                            Title
                        </label>
                        <Input
                            id="mem-title"
                            size="sm"
                            placeholder="Formatting & lint conventions"
                            value={title}
                            onChange={(event) => setTitle(event.target.value)}
                            required
                        />
                    </div>
                    <div className="form-field">
                        <label className="form-label" htmlFor="mem-content">
                            Content
                        </label>
                        <Textarea
                            id="mem-content"
                            rows={3}
                            placeholder="Always use 4-space indentation and strict TypeScript..."
                            value={content}
                            onChange={(event) => setContent(event.target.value)}
                            required
                        />
                    </div>
                    <div className="form-field">
                        <label className="form-label" htmlFor="mem-tags">
                            Tags (comma separated)
                        </label>
                        <Input
                            id="mem-tags"
                            size="sm"
                            placeholder="style, typescript"
                            value={tagsInput}
                            onChange={(event) => setTagsInput(event.target.value)}
                        />
                    </div>
                    <div style={{ display: "flex", justifyContent: "flex-end" }}>
                        <Button variant="primary" size="xs" type="submit">
                            Save Memory
                        </Button>
                    </div>
                </form>
            ) : null}

            {filtered.length === 0 ? (
                <div className="empty-panel-state">
                    <BrainIcon size={18} />
                    <span>No memories match the current filter.</span>
                </div>
            ) : (
                <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                    {filtered.map((mem) => (
                        <div key={mem.id} className="panel-card">
                            <div className="panel-card-header">
                                <div
                                    style={{
                                        display: "flex",
                                        alignItems: "center",
                                        gap: 6,
                                        minWidth: 0,
                                    }}
                                >
                                    <Badge variant={scopeVariant(mem.scope)} size="xs">
                                        {mem.scope}
                                    </Badge>
                                    <span
                                        className="mono"
                                        dir="ltr"
                                        style={{
                                            fontSize: 11.5,
                                            fontWeight: 600,
                                            overflow: "hidden",
                                            textOverflow: "ellipsis",
                                        }}
                                    >
                                        {mem.key}
                                    </span>
                                </div>
                                <Button
                                    variant="ghost"
                                    size="icon"
                                    style={{ width: 22, height: 22 }}
                                    aria-label={`Delete memory ${mem.key}`}
                                    onClick={() => onDeleteMemory(mem.id)}
                                >
                                    <TrashIcon size={12} />
                                </Button>
                            </div>
                            <div style={{ fontWeight: 600, fontSize: 12.5 }}>{mem.title}</div>
                            <div
                                style={{
                                    fontSize: 12,
                                    color: "var(--text-secondary)",
                                    whiteSpace: "pre-wrap",
                                }}
                            >
                                {mem.content}
                            </div>
                            <div
                                style={{
                                    display: "flex",
                                    alignItems: "center",
                                    justifyContent: "space-between",
                                    gap: 6,
                                    flexWrap: "wrap",
                                }}
                            >
                                <div style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>
                                    {mem.tags.map((tag) => (
                                        <Badge key={tag} variant="neutral" size="xs">
                                            #{tag}
                                        </Badge>
                                    ))}
                                </div>
                                {mem.sourceThreadPath !== undefined ? (
                                    <span
                                        className="mono"
                                        dir="ltr"
                                        style={{ fontSize: 10.5, color: "var(--text-muted)" }}
                                    >
                                        {mem.sourceThreadPath}
                                    </span>
                                ) : null}
                            </div>
                        </div>
                    ))}
                </div>
            )}
        </>
    );
}
