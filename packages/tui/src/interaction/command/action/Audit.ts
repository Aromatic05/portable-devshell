import type {
    ArtifactSourceDescriptor,
    ArtifactViewImageResult,
    JsonValue,
    ToolCallRecord,
} from "@portable-devshell/shared";

import type { TuiAppStore } from "../../../state/store/App.js";
import type { TuiInteractionProjection } from "../../Projection.js";
import type { TuiUiIntent } from "../../../state/Interaction.js";
import { topTuiOverlay } from "../../../state/Overlay.js";
import type { TuiFocusManager } from "../../focus/Manager.js";

type TuiArtifactViewImageSourceRequest =
    | { handle: string; instance?: string }
    | { instance?: string; path: string; workspace?: string };

export type TuiArtifactViewImageRequest =
    | { imageRef: string; name: string; source: ArtifactSourceDescriptor }
    | TuiArtifactViewImageSourceRequest;

interface CommandAuditOptions {
    dispatch(intent: TuiUiIntent): Promise<boolean>;
    focusManager: TuiFocusManager;
    onArtifactViewImage?(
        instance: string,
        input: TuiArtifactViewImageRequest,
    ): Promise<ArtifactViewImageResult>;
    onToolCallDetail?(
        instance: string,
        callId: string,
    ): Promise<ToolCallRecord | undefined>;
    projection: TuiInteractionProjection;
    store: TuiAppStore;
}

export class TuiCommandDispatcherAudit {
    readonly #dispatch: CommandAuditOptions["dispatch"];
    readonly #focusManager: TuiFocusManager;
    readonly #imageSessions = new Map<string, AuditImageSession>();
    #imageSessionSeq = 0;
    readonly #onArtifactViewImage?: CommandAuditOptions["onArtifactViewImage"];
    readonly #onToolCallDetail?: CommandAuditOptions["onToolCallDetail"];
    readonly #projection: TuiInteractionProjection;
    readonly #store: TuiAppStore;

    constructor(options: CommandAuditOptions) {
        this.#dispatch = options.dispatch;
        this.#focusManager = options.focusManager;
        this.#onArtifactViewImage = options.onArtifactViewImage;
        this.#onToolCallDetail = options.onToolCallDetail;
        this.#projection = options.projection;
        this.#store = options.store;
    }

    openDetail(instance: string, approvalId: string): void {
        this.#focusManager.pushRestore("approvalDetail");
        this.#store.pushOverlay({
            approvalId,
            instance,
            kind: "approval",
            selectedAction: "back",
        });
    }

    callIdFromBox(boxId: string): string | undefined {
        return boxId.startsWith("audit-call:")
            ? boxId.slice("audit-call:".length)
            : undefined;
    }

    async openInput(instance: string, callId: string): Promise<boolean> {
        const record = await this.#readToolCall(instance, callId);
        if (record === undefined) return false;
        return await this.#dispatch({
            body: this.#projection.auditInputText(record.input, record.inputSummary),
            title: `${record.toolName} · input`,
            type: "textDetail.open",
        });
    }

    async openOutput(instance: string, callId: string): Promise<boolean> {
        const record = await this.#readToolCall(instance, callId);
        if (record === undefined) return false;
        const output = this.#projection.resolveAuditOutput(record.output, instance, callId);
        const imageInputs =
            record.toolName === "artifact_viewImage"
                ? wrapOptional(readArtifactViewImageInput(record.input, record.output))
                : record.toolName === "file_read"
                  ? readFileReadStoredImageRequests(record, instance)
                  : [];
        if (
            imageInputs.length > 0 &&
            this.#onArtifactViewImage !== undefined
        ) {
            return await this.#openImageOutputs(
                instance,
                record.toolName,
                imageInputs,
                output,
            );
        }
        return await this.#dispatch({
            body: this.#projection.auditOutputText(output),
            title: `${record.toolName} · output`,
            type: "textDetail.open",
        });
    }

    async stepImage(delta: number): Promise<boolean> {
        const overlay = topTuiOverlay(
            this.#store.getState().interaction.overlays,
        );
        if (
            overlay?.kind !== "text-detail" ||
            overlay.imageSessionId === undefined ||
            overlay.imageGallery === undefined ||
            overlay.imageGallery.count <= 1
        ) {
            return false;
        }
        const session = this.#imageSessions.get(overlay.imageSessionId);
        if (session === undefined || session.requests.length <= 1) {
            return false;
        }
        const count = session.requests.length;
        const nextIndex =
            (((overlay.imageGallery.activeIndex + delta) % count) + count) %
            count;
        await this.#loadSessionImage(overlay.imageSessionId, nextIndex);
        return true;
    }

    returnToPage(): boolean {
        const overlay = topTuiOverlay(
            this.#store.getState().interaction.overlays,
        );
        if (overlay?.kind !== "approval") return false;
        this.#store.popOverlay();
        this.#focusManager.restore();
        return true;
    }

    async activate(): Promise<boolean> {
        const state = this.#store.getState();
        const overlay = topTuiOverlay(state.interaction.overlays);
        if (overlay?.kind !== "approval") return false;
        const approval = (
            this.#projection.domains.approval(overlay.instance).approvals ?? []
        ).find(
            (candidate: { approvalId: string }) =>
                candidate.approvalId === overlay.approvalId,
        );
        if (approval === undefined) return this.returnToPage();

        switch (overlay.selectedAction) {
            case "back":
                return this.returnToPage();
            case "input": {
                const toolCall = approval.originalInput === undefined ? await this.#readToolCall(
                    overlay.instance,
                    approval.callId,
                ) : undefined;
                return await this.#dispatch({
                    body: approval.originalInput ?? this.#projection.auditInputText(
                        toolCall?.input,
                        approval.inputSummary,
                    ),
                    title: `${approval.toolName} · approval input`,
                    type: "textDetail.open",
                });
            }
            case "approve":
                return await this.#dispatch({
                    body: `Approve ${approval.toolName} on ${overlay.instance}${approval.workspace === undefined ? "" : ` in workspace ${approval.workspace}`} (risk ${approval.riskLevel})? The requested operation may execute immediately.`,
                    confirmIntent: {
                        approvalId: overlay.approvalId,
                        decision: "approve",
                        instance: overlay.instance,
                        type: "approval.decide",
                    },
                    confirmLabel: "Approve",
                    title: "Confirm Approval",
                    type: "overlay.openConfirm",
                });
            case "deny":
                return await this.#dispatch({
                    body: `Deny ${approval.toolName} on ${overlay.instance}${approval.workspace === undefined ? "" : ` in workspace ${approval.workspace}`} (risk ${approval.riskLevel})?`,
                    confirmIntent: {
                        approvalId: overlay.approvalId,
                        instance: overlay.instance,
                        type: "approval.confirmDeny",
                    },
                    confirmLabel: "Deny",
                    title: "Confirm Deny",
                    type: "overlay.openConfirm",
                });
        }
    }

    async #readToolCall(
        instance: string,
        callId: string,
    ): Promise<ToolCallRecord | undefined> {
        const history = this.#projection.domains.toolCalls;
        const compact = [
            ...(history.context?.instance === instance ? history.context.calls : []),
            ...(history.instances[instance]?.calls ?? []),
        ].find((candidate: ToolCallRecord) => candidate.callId === callId);
        if (compact?.input !== undefined && compact.output !== undefined)
            return compact;
        return (await this.#onToolCallDetail?.(instance, callId)) ?? compact;
    }

    #pruneImageSessions(): void {
        const activeIds = new Set(
            this.#store
                .getState()
                .interaction.overlays.flatMap((overlay) =>
                    overlay.kind === "text-detail" &&
                    overlay.imageSessionId !== undefined
                        ? [overlay.imageSessionId]
                        : [],
                ),
        );
        for (const id of this.#imageSessions.keys()) {
            if (!activeIds.has(id)) {
                this.#imageSessions.delete(id);
            }
        }
    }

    async #openImageOutputs(
        instance: string,
        toolName: string,
        requests: readonly TuiArtifactViewImageRequest[],
        output: JsonValue | undefined,
    ): Promise<boolean> {
        this.#pruneImageSessions();
        const title = `${toolName} · output`;
        const baseBody = this.#projection.auditOutputText(output);
        const sessionId = `audit-image:${++this.#imageSessionSeq}`;
        const multi = requests.length > 1;
        this.#imageSessions.set(sessionId, {
            baseBody,
            cache: new Map(),
            instance,
            requestToken: 0,
            requests,
            title,
        });
        await this.#dispatch({
            body: `${baseBody}\n\nLoading image preview${multi ? ` [1/${requests.length}]` : ""}...`,
            ...(multi
                ? {
                      imageGallery: {
                          activeIndex: 0,
                          count: requests.length,
                          loading: true,
                      },
                  }
                : {}),
            imageSessionId: sessionId,
            title,
            type: "textDetail.open",
        });
        await this.#loadSessionImage(sessionId, 0);
        return true;
    }

    async #loadSessionImage(sessionId: string, index: number): Promise<void> {
        const session = this.#imageSessions.get(sessionId);
        const request = session?.requests[index];
        if (session === undefined || request === undefined) return;
        const count = session.requests.length;
        const multi = count > 1;
        const token = ++session.requestToken;

        const cached = session.cache.get(index);
        if (cached !== undefined) {
            const overlay = topTuiOverlay(
                this.#store.getState().interaction.overlays,
            );
            if (
                overlay?.kind !== "text-detail" ||
                overlay.imageSessionId !== sessionId
            ) {
                return;
            }
            this.#store.replaceTopOverlay({
                ...overlay,
                body: session.baseBody,
                image: cached,
                ...(multi
                    ? { imageGallery: { activeIndex: index, count } }
                    : {}),
            });
            return;
        }

        if (multi) {
            const current = topTuiOverlay(
                this.#store.getState().interaction.overlays,
            );
            if (
                current?.kind === "text-detail" &&
                current.imageSessionId === sessionId &&
                (current.image !== undefined ||
                    current.imageGallery?.activeIndex !== index)
            ) {
                this.#store.replaceTopOverlay({
                    ...current,
                    body: `${session.baseBody}\n\nLoading image preview [${index + 1}/${count}]...`,
                    image: undefined,
                    imageGallery: { activeIndex: index, count, loading: true },
                });
            }
        }

        try {
            const image = await this.#onArtifactViewImage!(
                session.instance,
                request,
            );
            session.cache.set(index, image);
            const overlay = topTuiOverlay(
                this.#store.getState().interaction.overlays,
            );
            if (
                overlay?.kind !== "text-detail" ||
                overlay.imageSessionId !== sessionId ||
                session.requestToken !== token
            ) {
                return;
            }
            this.#store.replaceTopOverlay({
                ...overlay,
                body: session.baseBody,
                image,
                ...(multi
                    ? { imageGallery: { activeIndex: index, count } }
                    : {}),
            });
        } catch (error) {
            const overlay = topTuiOverlay(
                this.#store.getState().interaction.overlays,
            );
            if (
                overlay?.kind === "text-detail" &&
                overlay.imageSessionId === sessionId &&
                session.requestToken === token
            ) {
                const message = readErrorMessage(error);
                this.#store.replaceTopOverlay({
                    ...overlay,
                    body: `${session.baseBody}\n\nImage preview${multi ? ` [${index + 1}/${count}]` : ""} unavailable: ${message}`,
                    image: undefined,
                    ...(multi
                        ? {
                              imageGallery: {
                                  activeIndex: index,
                                  count,
                                  error: message,
                              },
                          }
                        : {}),
                });
            }
        }
    }
}

interface AuditImageSession {
    readonly baseBody: string;
    readonly cache: Map<number, ArtifactViewImageResult>;
    readonly instance: string;
    requestToken: number;
    readonly requests: readonly TuiArtifactViewImageRequest[];
    readonly title: string;
}

function wrapOptional<T>(value: T | undefined): T[] {
    return value === undefined ? [] : [value];
}

function readArtifactViewImageInput(
    input: JsonValue | undefined,
    output: JsonValue | undefined,
): TuiArtifactViewImageRequest | undefined {
    const stored = readStoredArtifactViewImageRequest(output);
    if (stored !== undefined) return stored;
    const inputRequest = readArtifactViewImageRequest(input);
    const outputSource = readArtifactViewImageSource(output);
    if (outputSource === undefined) return inputRequest;
    if ("handle" in outputSource) return outputSource;
    if (
        inputRequest !== undefined &&
        "path" in inputRequest &&
        inputRequest.path === outputSource.path
    ) {
        return {
            ...inputRequest,
            ...outputSource,
            workspace: outputSource.workspace ?? inputRequest.workspace,
        };
    }
    return outputSource;
}

function readFileReadStoredImageRequests(
    record: ToolCallRecord,
    defaultInstance: string,
): Extract<TuiArtifactViewImageRequest, { imageRef: string }>[] {
    if (!isRecord(record.output) || !Array.isArray(record.output.files)) {
        return [];
    }
    const requests: Extract<TuiArtifactViewImageRequest, { imageRef: string }>[] =
        [];
    for (const fileValue of record.output.files) {
        if (!isRecord(fileValue) || !Array.isArray(fileValue.images)) continue;
        const path =
            typeof fileValue.path === "string" && fileValue.path.length > 0
                ? fileValue.path
                : undefined;
        const totalInFile = fileValue.images.length;
        for (let index = 0; index < totalInFile; index += 1) {
            const imageValue = fileValue.images[index];
            if (!isRecord(imageValue)) continue;
            const imageRef =
                typeof imageValue.imageRef === "string" &&
                imageValue.imageRef.length > 0
                    ? imageValue.imageRef
                    : undefined;
            if (imageRef === undefined) continue;
            const baseName = path ?? imageRef;
            const name = formatFileReadImageName(
                baseName,
                imageValue,
                index,
                totalInFile,
            );
            requests.push({
                imageRef,
                name,
                source: {
                    instance: record.instance || defaultInstance,
                    path: baseName,
                    type: "file",
                    ...(record.workspace === undefined
                        ? {}
                        : { workspace: record.workspace }),
                },
            });
        }
    }
    return requests;
}

function formatFileReadImageName(
    baseName: string,
    imageValue: Record<string, JsonValue>,
    index: number,
    totalInFile: number,
): string {
    if (totalInFile <= 1) return baseName;
    if (typeof imageValue.page === "number" && Number.isFinite(imageValue.page)) {
        return `${baseName} · page ${imageValue.page}`;
    }
    if (typeof imageValue.label === "string" && imageValue.label.length > 0) {
        return `${baseName} · ${imageValue.label}`;
    }
    if (typeof imageValue.name === "string" && imageValue.name.length > 0) {
        return `${baseName} · ${imageValue.name}`;
    }
    if (
        typeof imageValue.cellIndex === "number" &&
        Number.isFinite(imageValue.cellIndex)
    ) {
        return `${baseName} · cell ${imageValue.cellIndex + 1}`;
    }
    return `${baseName} · image ${index + 1}/${totalInFile}`;
}

function readStoredArtifactViewImageRequest(
    value: JsonValue | undefined,
): Extract<TuiArtifactViewImageRequest, { imageRef: string }> | undefined {
    if (!isRecord(value)) return undefined;
    const imageRef =
        typeof value.imageRef === "string" && value.imageRef.length > 0
            ? value.imageRef
            : undefined;
    const name =
        typeof value.name === "string" && value.name.length > 0
            ? value.name
            : undefined;
    const source = readArtifactSourceDescriptor(value.source);
    return imageRef === undefined || name === undefined || source === undefined
        ? undefined
        : { imageRef, name, source };
}

function readArtifactSourceDescriptor(
    value: JsonValue | undefined,
): ArtifactSourceDescriptor | undefined {
    const source = readArtifactViewImageRequest(value);
    if (source === undefined || source.instance === undefined) return undefined;
    const type =
        isRecord(value) &&
        (value.type === "artifact" ||
            value.type === "file" ||
            value.type === "directory")
            ? value.type
            : undefined;
    return {
        ...source,
        ...(type === undefined ? {} : { type }),
        instance: source.instance,
    };
}

function readArtifactViewImageSource(
    value: JsonValue | undefined,
): TuiArtifactViewImageSourceRequest | undefined {
    if (!isRecord(value)) return undefined;
    return readArtifactViewImageRequest(value.source);
}

function readArtifactViewImageRequest(
    value: JsonValue | undefined,
): TuiArtifactViewImageSourceRequest | undefined {
    if (typeof value !== "object" || value === null || Array.isArray(value))
        return undefined;
    const handle =
        typeof value.handle === "string" && value.handle.length > 0
            ? value.handle
            : undefined;
    const path =
        typeof value.path === "string" && value.path.length > 0
            ? value.path
            : undefined;
    const instance =
        typeof value.instance === "string" && value.instance.length > 0
            ? value.instance
            : undefined;
    const workspace =
        typeof value.workspace === "string" && value.workspace.length > 0
            ? value.workspace
            : undefined;
    if ((handle === undefined) === (path === undefined)) return undefined;
    return handle === undefined
        ? {
              ...(instance === undefined ? {} : { instance }),
              path: path!,
              ...(workspace === undefined ? {} : { workspace }),
          }
        : { handle, ...(instance === undefined ? {} : { instance }) };
}

function isRecord(
    value: JsonValue | undefined,
): value is Record<string, JsonValue> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readErrorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}
