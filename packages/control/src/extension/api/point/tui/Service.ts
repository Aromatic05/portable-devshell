import { Input } from "@portable-devshell/shared";
import { pages, type TuiPageRequest } from "@portable-devshell/extension/tui";
import type { TuiPageDescriptor, TuiPageSnapshot } from "@portable-devshell/shared";
import type { ExtensionHost } from "../../../host/index.js";
import { ExtensionPageService } from "../PageService.js";

export interface TuiPagePort {
    invoke(
        pageId: string,
        request: TuiPageRequest,
        context: { localOwner: boolean; requestId: string; signal: AbortSignal },
    ): Promise<TuiPageSnapshot>;
    list(): readonly TuiPageDescriptor[];
}

export class TuiExtensionPageService extends ExtensionPageService<TuiPageRequest, TuiPageSnapshot> implements TuiPagePort {
    constructor(extensions: Pick<ExtensionHost, "acquireRegistration" | "listDeclarations">) {
        super(extensions, pages.id, "TUI", validateSnapshot);
    }
}

function validateSnapshot(
    value: TuiPageSnapshot,
    pageId: string,
): TuiPageSnapshot {
    if (!Input.isRecord(value) || !Array.isArray(value.items))
        throw new TypeError(`TUI page ${pageId} returned an invalid snapshot.`);
    const itemIds = new Set<string>();
    for (const item of value.items) {
        if (!Input.isRecord(item) || !Array.isArray(item.summary)) {
            throw new TypeError(`TUI page ${pageId} returned an invalid item.`);
        }
        const itemId = readSnapshotText(item.id, pageId, "item id");
        assertUnique(itemIds, itemId, pageId, "item id");
        readSnapshotText(item.title, pageId, "item title");
        for (const line of item.summary) validateLine(line, pageId);
        if (item.detail !== undefined) {
            if (!Array.isArray(item.detail)) invalid(pageId, "item detail");
            for (const line of item.detail) validateLine(line, pageId);
        }
        if (
            item.status !== undefined &&
            ![
                "normal",
                "ready",
                "running",
                "warning",
                "failed",
                "disabled",
                "pending",
            ].includes(String(item.status))
        )
            invalid(pageId, "item status");
        if (item.actions !== undefined) {
            if (!Array.isArray(item.actions)) invalid(pageId, "item actions");
            const actionIds = new Set<string>();
            for (const action of item.actions) {
                if (!Input.isRecord(action)) invalid(pageId, "item action");
                const actionId = readSnapshotText(
                    action.id,
                    pageId,
                    "action id",
                );
                assertUnique(actionIds, actionId, pageId, "action id");
                readSnapshotText(action.label, pageId, "action label");
                if (
                    action.tone !== undefined &&
                    action.tone !== "normal" &&
                    action.tone !== "danger"
                )
                    invalid(pageId, "action tone");
            }
        }
    }
    return structuredClone(value);
}

function validateLine(value: unknown, pageId: string): void {
    if (!Input.isRecord(value)) invalid(pageId, "line");
    readSnapshotText(value.text, pageId, "line text");
    if (
        value.tone !== undefined &&
        !["normal", "muted", "accent", "success", "warning", "danger"].includes(
            String(value.tone),
        )
    )
        invalid(pageId, "line tone");
}

function readSnapshotText(
    value: unknown,
    pageId: string,
    label: string,
): string {
    if (typeof value === "string" && value.length > 0 && value.trim() === value)
        return value;
    return invalid(pageId, label);
}

function assertUnique(
    values: Set<string>,
    value: string,
    pageId: string,
    label: string,
): void {
    if (values.has(value)) invalid(pageId, `duplicate ${label}`);
    values.add(value);
}

function invalid(pageId: string, label: string): never {
    throw new TypeError(`TUI page ${pageId} returned invalid ${label}.`);
}
