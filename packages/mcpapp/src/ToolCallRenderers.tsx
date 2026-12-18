import { useEffect, useState, type ReactNode } from "react";
import {
    number,
    record,
    redact,
    safeValue,
    string,
    type ToolCallImageSlot,
    type ToolCallPresentation,
} from "./ToolCallModel.js";
import {
    CodeLines,
    FileTree,
    InfoStrip,
    KeySummary,
    Notice,
    Stat,
    Terminal,
    UnifiedDiff,
    ValueRows,
    fileLanguage,
} from "./ToolCallPrimitives.js";

type Renderer = (view: ToolCallPresentation) => ReactNode;
type Item = Record<string, unknown>;
function entries(value: unknown): Item[] {
    return Array.isArray(value) ? value.map(record).filter((item): item is Item => !!item) : [];
}
function textList(value: unknown): string[] {
    if (typeof value === "string") return [redact(value)];
    return Array.isArray(value)
        ? value.filter((entry): entry is string => typeof entry === "string").map(redact)
        : [];
}

function OutlineView({ text }: { text: string }): ReactNode {
    return (
        <ul className="tc-outline" aria-label="File structure">
            {redact(text)
                .split(/\r?\n/u)
                .slice(0, 160)
                .filter(Boolean)
                .map((line, index) => {
                    const indentation = line.match(/^[\s│├└─]*/u)?.[0].length ?? 0;
                    return (
                        <li
                            key={index}
                            style={{ paddingInlineStart: Math.min(80, indentation * 5) }}
                        >
                            <span aria-hidden="true">›</span>
                            {line.trim()}
                        </li>
                    );
                })}
        </ul>
    );
}

function ShellView({ name, input, result }: ToolCallPresentation): ReactNode {
    const args = record(input);
    const output = record(result?.output);
    const stdout = string(output?.stdout);
    const stderr = string(output?.stderr);
    const task = string(args?.task) ?? string(record(output?.task)?.id);
    const hasInput = typeof args?.input === "string" && args.input.length > 0;
    return (
        <div className="tc-view">
            {name === "task_input" ? (
                <InfoStrip>
                    Task: {task ?? "task"}
                    {hasInput ? " · input sent" : ""}
                </InfoStrip>
            ) : (
                string(args?.command) && (
                    <div className="tc-command">
                        <span aria-hidden="true">$</span>
                        <code>{string(args?.command)}</code>
                    </div>
                )
            )}
            {string(args?.cwd) && <InfoStrip>Directory: {string(args?.cwd)}</InfoStrip>}
            <KeySummary output={output} />
            {stdout && (
                <Terminal
                    text={stdout}
                    title="stdout"
                    maxChars={output?.activityRetained === true ? stdout.length : undefined}
                />
            )}
            {stderr && (
                <Terminal
                    text={stderr}
                    title="stderr"
                    maxChars={output?.activityRetained === true ? stderr.length : undefined}
                />
            )}
            {string(output?.activityError) && (
                <Notice tone="warning">{string(output?.activityError)}</Notice>
            )}
            {!stdout &&
                !stderr &&
                !string(output?.activityError) &&
                (output?.activityStatus === "loading" ? (
                    <Notice>Loading retained terminal output…</Notice>
                ) : (number(output?.stdoutBytes) ?? 0) > 0 ||
                  (number(output?.stderrBytes) ?? 0) > 0 ? (
                    <Notice>Retained terminal output is unavailable or has expired.</Notice>
                ) : (
                    <Notice>
                        {name === "task_input"
                            ? "No new terminal output."
                            : "Command produced no terminal output."}
                    </Notice>
                ))}
            {output?.stdoutTruncated === true || output?.stderrTruncated === true ? (
                <Notice tone="warning">Output was truncated by the tool.</Notice>
            ) : null}
            {string(output?.termination) && (
                <InfoStrip>Termination: {string(output?.termination)}</InfoStrip>
            )}
        </div>
    );
}

function ImagePreview({
    src,
    alt,
    caption,
    meta,
}: {
    src: string;
    alt: string;
    caption: string;
    meta?: string;
}): ReactNode {
    const [failed, setFailed] = useState(false);
    useEffect(() => {
        setFailed(false);
    }, [src]);
    if (failed) {
        return (
            <div className="tc-image-fallback">
                <Notice tone="warning">{`Image preview unavailable for ${caption}.`}</Notice>
            </div>
        );
    }
    return (
        <figure className="tc-image">
            <img src={src} alt={alt} onError={() => setFailed(true)} />
            <figcaption>
                {meta ? (
                    <>
                        <span>{caption}</span>
                        <span className="tc-image-meta">{meta}</span>
                    </>
                ) : (
                    caption
                )}
            </figcaption>
        </figure>
    );
}

function imageCaption(path: string, image: Item, index: number, total: number): string {
    if (total <= 1) return path;
    const page = number(image.page);
    if (page !== undefined) return `${path} · Page ${page}`;
    const label = string(image.label) ?? string(image.name);
    if (label) return `${path} · ${label}`;
    const cellIndex = number(image.cellIndex);
    if (cellIndex !== undefined) return `${path} · Cell ${cellIndex + 1}`;
    return `${path} · Image ${index + 1} of ${total}`;
}

function imageMetaText(image: Item): string | undefined {
    const width = number(image.width);
    const height = number(image.height);
    const bytes = number(image.bytes);
    const parts = [
        width !== undefined && height !== undefined ? `${width}x${height}` : undefined,
        bytes !== undefined ? `${bytes} B` : undefined,
    ].filter(Boolean);
    return parts.length > 0 ? parts.join(" · ") : undefined;
}

function renderImageSlot(state: ToolCallImageSlot, caption: string, meta?: string): ReactNode {
    if (state.status === "loaded") {
        return <ImagePreview src={state.image.src} alt={caption} caption={caption} meta={meta} />;
    }
    if (state.status === "loading") {
        return <Notice>Loading stored image preview…</Notice>;
    }
    return <Notice tone="warning">{state.error}</Notice>;
}

function FileReadView({ result }: ToolCallPresentation): ReactNode {
    const output = record(result?.output);
    const files = entries(output?.files);
    const resultImages = result?.images?.length
        ? result.images
        : result?.image
          ? [result.image]
          : [];
    if (!files.length && !resultImages.length)
        return <Notice>No file content was returned.</Notice>;
    const imageSlots = result?.imageSlots;
    let globalSlot = 0;
    const renderedFiles = files.slice(0, 12).map((file, index) => {
        const path = string(file.path) ?? "File " + (index + 1);
        const view = string(file.view) ?? "content";
        const content = string(file.content);
        const metadata = record(file.metadata);
        const images = entries(file.images);
        const resolvedSlots = images.map((imgMeta, imgIndex) => {
            const slotIndex = globalSlot++;
            const ref = string(imgMeta.imageRef);
            const caption = imageCaption(path, imgMeta, imgIndex, images.length);
            const meta = images.length > 1 ? imageMetaText(imgMeta) : undefined;
            if (ref && imageSlots && ref in imageSlots) {
                return { slotIndex, ref, caption, meta, state: imageSlots[ref]! };
            }
            if (ref) {
                const byRef = resultImages.find((candidate) => candidate.imageRef === ref);
                if (byRef) {
                    return {
                        slotIndex,
                        ref,
                        caption,
                        meta,
                        state: { status: "loaded", image: byRef } as const,
                    };
                }
            }
            const positional = resultImages[slotIndex];
            if (positional && (!positional.imageRef || !ref || positional.imageRef === ref)) {
                return {
                    slotIndex,
                    ref,
                    caption,
                    meta,
                    state: { status: "loaded", image: positional } as const,
                };
            }
            if (slotIndex === 0 && output?.activityImageStatus === "loading") {
                return { slotIndex, ref, caption, meta, state: { status: "loading" } as const };
            }
            if (slotIndex === 0 && string(output?.activityImageError)) {
                return {
                    slotIndex,
                    ref,
                    caption,
                    meta,
                    state: { status: "error", error: string(output?.activityImageError)! } as const,
                };
            }
            return { slotIndex, ref, caption, meta, state: undefined };
        });
        const visibleSlots = resolvedSlots.filter(
            (slot): slot is typeof slot & { state: ToolCallImageSlot } => slot.state !== undefined,
        );
        const mediaTypes = Array.from(
            new Set(
                images
                    .map((entry) => string(entry.mediaType))
                    .filter((value): value is string => !!value),
            ),
        );
        const byteValues = images
            .map((entry) => number(entry.bytes))
            .filter((value): value is number => value !== undefined);
        const totalBytes =
            byteValues.length > 0 ? byteValues.reduce((sum, value) => sum + value, 0) : undefined;
        const imageBlock =
            images.length > 0 ? (
                <div className="tc-view">
                    {images.length === 1 ? (
                        visibleSlots[0] ? (
                            renderImageSlot(visibleSlots[0].state, visibleSlots[0].caption)
                        ) : null
                    ) : visibleSlots.length > 0 ? (
                        <div
                            className="tc-image-gallery"
                            role="list"
                            aria-label={`${path} image previews`}
                        >
                            {visibleSlots.map((slot) => (
                                <div
                                    className="tc-image-gallery-item"
                                    role="listitem"
                                    key={
                                        slot.ref ? `${slot.slotIndex}:${slot.ref}` : slot.slotIndex
                                    }
                                >
                                    {renderImageSlot(slot.state, slot.caption, slot.meta)}
                                </div>
                            ))}
                        </div>
                    ) : null}
                    <div className="tc-stats">
                        <Stat
                            label="Type"
                            value={
                                images.length === 1
                                    ? (string(images[0]?.mediaType) ?? string(file.mediaType))
                                    : mediaTypes.join(", ") || string(file.mediaType)
                            }
                        />
                        {images.length === 1 ? (
                            <Stat
                                label="Size"
                                value={
                                    number(images[0]?.width) !== undefined &&
                                    number(images[0]?.height) !== undefined
                                        ? `${number(images[0]?.width)}x${number(images[0]?.height)}`
                                        : undefined
                                }
                            />
                        ) : null}
                        <Stat
                            label="Bytes"
                            value={images.length === 1 ? number(images[0]?.bytes) : totalBytes}
                        />
                        {images.length > 1 ? <Stat label="Images" value={images.length} /> : null}
                    </div>
                </div>
            ) : null;
        return (
            <section className="tc-file" key={index}>
                <div className="tc-file-header">
                    <span aria-hidden="true">▤</span>
                    <strong title={path}>{path}</strong>
                    <span className="tc-mini-label">{view}</span>
                </div>
                {view === "metadata" ? (
                    <ValueRows value={metadata ?? file} />
                ) : (
                    <>
                        {imageBlock}
                        {content ? (
                            view === "outline" ? (
                                <OutlineView text={content} />
                            ) : (
                                <CodeLines text={content} language={fileLanguage(path)} />
                            )
                        ) : images.length === 0 ? (
                            <Notice>No content returned for this file.</Notice>
                        ) : null}
                    </>
                )}
                {file.truncated === true || file.nextSelector ? (
                    <InfoStrip>
                        {file.mediaType === "application/pdf"
                            ? "More pages available"
                            : "More lines available"}
                    </InfoStrip>
                ) : null}
            </section>
        );
    });
    const extraImages = resultImages.slice(globalSlot);
    return (
        <div className="tc-view tc-files">
            {renderedFiles}
            {extraImages.length === 1 ? (
                <ImagePreview
                    src={extraImages[0]!.src}
                    alt={`Image ${globalSlot + 1}`}
                    caption={`Image ${globalSlot + 1}`}
                />
            ) : extraImages.length > 1 ? (
                <div
                    className="tc-image-gallery"
                    role="list"
                    aria-label="Additional image previews"
                >
                    {extraImages.map((img, index) => {
                        const label = `Image ${globalSlot + index + 1}`;
                        return (
                            <div
                                className="tc-image-gallery-item"
                                role="listitem"
                                key={`extra:${globalSlot + index}`}
                            >
                                <ImagePreview src={img.src} alt={label} caption={label} />
                            </div>
                        );
                    })}
                </div>
            ) : null}
        </div>
    );
}

function SearchView({ input, result }: ToolCallPresentation): ReactNode {
    const args = record(input);
    const output = record(result?.output);
    const files = entries(output?.files);
    const pattern = string(args?.pattern);
    return (
        <div className="tc-view">
            <div className="tc-stats">
                <Stat label="Files" value={files.length} />
                <Stat label="Query" value={pattern} />
            </div>
            {!files.length && <Notice>No matching text was found on this page.</Notice>}
            {files.slice(0, 16).map((file, index) => {
                const path = string(file.path) ?? "File " + (index + 1);
                return (
                    <section className="tc-file" key={index}>
                        <div className="tc-file-header">
                            <span aria-hidden="true">⌕</span>
                            <strong>{path}</strong>
                            {file.truncated === true && (
                                <span className="tc-mini-label">partial</span>
                            )}
                        </div>
                        <CodeLines text={string(file.content) ?? ""} search={pattern} />
                        {number(file.nextLine) !== undefined && (
                            <InfoStrip>More matches after line {number(file.nextLine)!}</InfoStrip>
                        )}
                    </section>
                );
            })}
            {string(output?.nextCursor) && <Notice>More files exist.</Notice>}
        </div>
    );
}

function GlobView({ input, result }: ToolCallPresentation): ReactNode {
    const args = record(input);
    const output = record(result?.output);
    const found = entries(output?.entries);
    const paths = found
        .map((item) => ({
            path: string(item.path) ?? "",
            type: string(item.type),
        }))
        .filter((item) => !!item.path);
    return (
        <div className="tc-view">
            <div className="tc-stats">
                <Stat label="Found" value={found.length} />
                <Stat label="Pattern" value={textList(args?.patterns).join(", ") || undefined} />
            </div>
            <FileTree entries={paths} />
            {string(output?.nextCursor) && (
                <Notice>Additional paths are available on the next page.</Notice>
            )}
        </div>
    );
}

function EditView({ input, result }: ToolCallPresentation): ReactNode {
    const output = record(result?.output);
    const operations = entries(output?.operations);
    const summary = record(output?.editSummary);
    const total = number(summary?.totalOperations) ?? operations.length;
    const failed =
        number(summary?.failedOperations) ??
        operations.filter((item) => item.status === "failed").length;
    const failures = textList(summary?.failures);
    const shown = Math.min(operations.length, 25);
    const added =
        number(summary?.addedLines) ??
        operations.reduce((count, item) => count + (number(item.addedLines) ?? 0), 0);
    const removed =
        number(summary?.removedLines) ??
        operations.reduce((count, item) => count + (number(item.removedLines) ?? 0), 0);
    return (
        <div className="tc-view">
            <div className="tc-stats">
                <Stat label="Operations" value={total} />
                <span className="tc-added">+{added}</span>
                <span className="tc-removed">−{removed}</span>
            </div>
            {failed > 0 && (
                <Notice tone="danger">
                    {failed} of {total} operations failed.
                    {failures.map((failure, index) => (
                        <div key={index}>{failure}</div>
                    ))}
                    {summary && failed > failures.length && (
                        <div>{failed - failures.length} additional failures.</div>
                    )}
                </Notice>
            )}
            {total > shown && (
                <Notice>
                    Showing {shown} of {total} operations; {total - shown} omitted.
                </Notice>
            )}
            {operations.slice(0, 25).map((operation, index) => {
                const status = string(operation.status) ?? "unknown";
                const path = string(operation.path) ?? "File";
                const change = string(operation.diff);
                const error = record(operation.error);
                return (
                    <section key={index} className="tc-edit-operation" data-state={status}>
                        <div className="tc-edit-heading">
                            <span className="tc-edit-state" aria-label={status} />
                            <strong>{path}</strong>
                            <span className="tc-mini-label">
                                {string(operation.action) ?? "edit"}
                            </span>
                            <span className="tc-edit-count">
                                {number(operation.addedLines) !== undefined
                                    ? "+" + number(operation.addedLines)
                                    : ""}
                                {number(operation.removedLines) !== undefined
                                    ? " / −" + number(operation.removedLines)
                                    : ""}
                            </span>
                        </div>
                        {string(operation.movedFrom) && (
                            <InfoStrip>Moved from: {string(operation.movedFrom)}</InfoStrip>
                        )}
                        {change && <UnifiedDiff diff={change} />}
                        {status === "failed" && (
                            <Notice tone="danger">
                                {string(error?.message) ??
                                    string(error?.code) ??
                                    "This operation failed"}
                            </Notice>
                        )}
                        {operation.truncated === true && (
                            <Notice tone="warning">Returned diff is truncated</Notice>
                        )}
                    </section>
                );
            })}
            {operations.length > 0 && !operations.some((item) => typeof item.diff === "string") && (
                <Notice>Only change counts were returned; no actual diff was provided.</Notice>
            )}
            {!operations.length && (
                <Notice>No individual file operation results were returned.</Notice>
            )}
            {!operations.some((item) => typeof item.diff === "string") &&
                string(record(input)?.changes) && (
                    <details className="tc-technical">
                        <summary>Submitted patch (not a verified diff)</summary>
                        <UnifiedDiff diff={string(record(input)?.changes)!} />
                    </details>
                )}
        </div>
    );
}

function warnings(output: Item | undefined): ReactNode {
    const items = entries(output?.warnings);
    return items.map((item, index) => (
        <Notice tone="warning" key={index}>
            {string(item.message) ?? string(item.code) ?? "Terminal warning"}
        </Notice>
    ));
}

function taskSummaryText(task: Item): string {
    const id = string(task.id) ?? "task";
    const name = string(task.name);
    const label = name ? `${name} (${id})` : id;
    const parts = [
        label,
        string(task.kind),
        string(task.state),
        task.pty === true ? "pty" : undefined,
        task.persistent === true ? "persistent" : undefined,
        task.humanControl === true ? "human control" : undefined,
        number(task.exitCode) !== undefined ? `exit ${number(task.exitCode)}` : undefined,
    ].filter(Boolean);
    return parts.join(" · ");
}

function ProcessView({ name, input, result }: ToolCallPresentation): ReactNode {
    const args = record(input);
    const output = record(result?.output);
    const tasks = entries(output?.tasks);
    const createdTask = record(output?.task);
    const terminationTask = output?.killRequested === true ? string(output.taskId) : undefined;
    const state = string(output?.state);
    if (name === "task_inspect") {
        const task = string(output?.task) ?? string(args?.task);
        const rows = number(output?.rows);
        const cols = number(output?.cols);
        const info = [
            task,
            string(output?.state),
            rows !== undefined && cols !== undefined ? `${cols}×${rows}` : undefined,
            output?.humanControl === true ? "human control" : undefined,
            output?.alternateScreen === true ? "alternate screen" : undefined,
        ]
            .filter(Boolean)
            .join(" · ");
        return (
            <div className="tc-view">
                {info && <InfoStrip>{info}</InfoStrip>}
                {string(output?.text) && (
                    <Terminal title="Terminal snapshot" text={string(output?.text)!} />
                )}
                {warnings(output)}
            </div>
        );
    }
    return (
        <div className="tc-view">
            {tasks.map((task, index) => (
                <InfoStrip key={index}>{taskSummaryText(task)}</InfoStrip>
            ))}
            {Array.isArray(output?.tasks) && tasks.length === 0 && (
                <Notice>No active tasks.</Notice>
            )}
            {createdTask && <InfoStrip>{taskSummaryText(createdTask)}</InfoStrip>}
            {createdTask && <ValueRows value={createdTask} />}
            {terminationTask && (
                <InfoStrip>
                    {state === "exited" || state === "failed"
                        ? `Task ${terminationTask} ended (state: ${state}).`
                        : `Termination requested for task ${terminationTask}${state === "running" ? "; it is still running" : ""}. Poll for the final state.`}
                </InfoStrip>
            )}
            {name === "task_manage" &&
                !Array.isArray(output?.tasks) &&
                !createdTask &&
                !terminationTask && <ValueRows value={output ?? {}} />}
            {warnings(output)}
        </div>
    );
}

function ImageView({ input, result }: ToolCallPresentation): ReactNode {
    const output = record(result?.output);
    const source = record(output?.source);
    const image = result?.image ?? result?.images?.[0];
    return (
        <div className="tc-view">
            {image ? (
                <ImagePreview
                    src={image.src}
                    alt={string(output?.name) ?? "Tool output image"}
                    caption={string(output?.name) ?? "Image"}
                />
            ) : output?.activityImageStatus === "loading" ? (
                <Notice>Loading stored image preview…</Notice>
            ) : string(output?.activityImageError) ? (
                <Notice tone="warning">{string(output?.activityImageError)}</Notice>
            ) : (
                <Notice>Image preview is unavailable in this view.</Notice>
            )}
            <div className="tc-stats">
                <Stat label="Type" value={string(output?.mediaType)} />
                <Stat label="Bytes" value={number(output?.bytes)} />
                <Stat
                    label="Source"
                    value={
                        string(source?.path) ??
                        string(source?.handle) ??
                        string(record(input)?.path)
                    }
                />
            </div>
        </div>
    );
}

function EnvironmentView({ input, result, name }: ToolCallPresentation): ReactNode {
    const output = record(result?.output);
    const args = record(input);
    if (name === "mcpapp_open") return <Notice>Workspace was opened for this Context.</Notice>;
    return (
        <div className="tc-view">
            <div className="tc-stats">
                <Stat label="Instance" value={string(output?.instance)} />
                <Stat
                    label="Workspace"
                    value={string(output?.workspace) ?? string(args?.workspace)}
                />
                <Stat label="Connection" value={string(output?.connectionState)} />
            </div>
            <ValueRows value={output ?? {}} />
        </div>
    );
}

function ReportView({ input, result }: ToolCallPresentation): ReactNode {
    const message = string(record(input)?.message) ?? string(record(result?.output)?.message);
    return message ? (
        <div className="tc-report">{message}</div>
    ) : (
        <ValueRows value={result?.output} />
    );
}

function GenericView({ result, detail }: ToolCallPresentation): ReactNode {
    return (
        <div className="tc-view">
            {result?.output !== undefined ? (
                <ValueRows value={result.output} />
            ) : detail ? (
                <div className="tc-report">{redact(detail)}</div>
            ) : (
                <Notice>No additional structured details were returned.</Notice>
            )}
            {result?.output !== undefined && (
                <details className="tc-technical">
                    <summary>Raw data (debugging only)</summary>
                    <pre>{JSON.stringify(safeValue(result.output), null, 2).slice(0, 8_000)}</pre>
                </details>
            )}
        </div>
    );
}

const renderers: Record<string, Renderer> = {
    bash_run: ShellView,
    file_read: FileReadView,
    file_grep: SearchView,
    file_glob: GlobView,
    file_edit: EditView,
    task_input: ShellView,
    task_inspect: ProcessView,
    task_manage: ProcessView,
    progress_report: ReportView,
    artifact_viewImage: ImageView,
    environ_info: EnvironmentView,
    environ_remote: EnvironmentView,
    mcpapp_open: EnvironmentView,
};

/** Exactly one domain renderer serves both immutable Inline and audited Workspace. */
export function ToolCallDetails(view: ToolCallPresentation): ReactNode {
    if (!view.result && !view.detail) return <Notice>Waiting for the tool result.</Notice>;
    // Old audit entries may lack typed output. Preserve the recorded text
    // without treating a debugging dump as the primary display for new calls.
    if (view.result?.output === undefined && view.detail) {
        if (view.name === "bash_run" || view.name === "task_input")
            return <Terminal text={view.detail} title="Recorded output" />;
        if (view.name === "file_read" || view.name === "file_grep")
            return <CodeLines text={view.detail} />;
        return <div className="tc-report">{redact(view.detail)}</div>;
    }
    const renderer = renderers[view.name] ?? GenericView;
    const error = record(view.result?.output);
    const message =
        string(record(error?.error)?.message) ??
        string(error?.message) ??
        string(error?.error) ??
        "Tool execution failed";
    return (
        <>
            {view.result?.isError && <Notice tone="danger">{message}</Notice>}
            {renderer(view)}
        </>
    );
}
