import { randomUUID } from "node:crypto";

import { extractUiPlainText } from "@portable-devshell/harness-contracts";
import type * as C from "@portable-devshell/harness-contracts";
import {
    asNumber,
    asString,
    asStringArray,
    compactObj,
    formatErrorMessage,
    isRecord,
    type DriverToolExecutionResult,
} from "@portable-devshell/harness-driver-core";

import {
    MAX_UI_RENDER_BYTES,
    errRes,
    okJson,
    type BridgeScopeGrant,
    type ScopedBridgeHost,
} from "../ToolCatalog.js";

const VALID_SCOPES = new Set(["global", "project", "thread"]);
const isMemoryScope = (v: string | undefined): v is C.MemoryScope =>
    v !== undefined && VALID_SCOPES.has(v);

export const canReadMemory = (scope: BridgeScopeGrant, m: C.MemoryRecord): boolean =>
    m.scope === "global" ||
    (m.scope === "project" ? m.projectId === scope.projectId : m.threadId === scope.threadId);

function findAccessibleMemory(
    host: ScopedBridgeHost,
    scope: BridgeScopeGrant,
    input: Record<string, unknown>,
    action: "get" | "delete",
): { ok: true; memory: C.MemoryRecord } | { ok: false; err: string } {
    const id = asString(input.id)?.trim();
    if (id) {
        const found = host.store.getMemory(id);
        return found && canReadMemory(scope, found)
            ? { ok: true, memory: found }
            : { ok: false, err: "Memory not found." };
    }
    const key = asString(input.key)?.trim();
    if (!key)
        return { ok: false, err: `Provide either "id" or "key" to memory(action="${action}").` };
    const rawScope = asString(input.scope);
    const ms = rawScope ?? "project";
    if (!isMemoryScope(ms))
        return {
            ok: false,
            err: 'Invalid memory scope; expected "global", "project", or "thread".',
        };
    const found = host.store.findMemoryByKey(
        ms,
        key,
        ms === "project" ? scope.projectId : undefined,
        ms === "thread" ? scope.threadId : undefined,
    );
    return found ? { ok: true, memory: found } : { ok: false, err: "Memory not found." };
}

export async function handleMemory(
    host: ScopedBridgeHost,
    scope: BridgeScopeGrant,
    input: Record<string, unknown>,
): Promise<DriverToolExecutionResult> {
    const action = asString(input.action)?.trim();
    if (action === "search") {
        const reqScope = asString(input.scope);
        const query = asString(input.query);
        const limit = asNumber(input.limit) ?? 20;
        const scopes: C.MemoryScope[] = isMemoryScope(reqScope)
            ? [reqScope]
            : ["thread", "project", "global"];
        const merged = new Map<string, C.MemoryRecord>();
        for (const sc of scopes) {
            for (const r of host.store.searchMemories({
                scope: sc,
                query,
                limit,
                ...(sc === "project" ? { projectId: scope.projectId } : {}),
                ...(sc === "thread" ? { threadId: scope.threadId } : {}),
            })) {
                merged.set(r.id, r);
            }
        }
        return okJson({ memories: [...merged.values()].slice(0, limit) });
    }
    if (action === "get") {
        const res = findAccessibleMemory(host, scope, input, "get");
        return res.ok ? okJson({ memory: res.memory }) : errRes(res.err);
    }
    if (action === "upsert") {
        const ms = asString(input.scope);
        const key = asString(input.key)?.trim();
        const title = asString(input.title)?.trim();
        const content = asString(input.content);
        if (!isMemoryScope(ms))
            return errRes('Invalid memory scope; expected "global", "project", or "thread".');
        if (!key || !title || content === undefined)
            return errRes('memory(action="upsert") requires scope, key, title, and content.');
        const id = asString(input.id);
        if (id) {
            const ex = host.store.getMemory(id);
            if (ex && !canReadMemory(scope, ex)) return errRes("Memory not found.");
        }
        try {
            return okJson({
                memory: await host.upsertMemory(scope, {
                    id,
                    scope: ms,
                    key,
                    title,
                    content,
                    tags: asStringArray(input.tags),
                }),
            });
        } catch (e) {
            return errRes(formatErrorMessage(e));
        }
    }
    if (action === "delete") {
        const res = findAccessibleMemory(host, scope, input, "delete");
        if (!res.ok) return errRes(res.err);
        try {
            if (host.deleteMemory) return okJson(await host.deleteMemory(scope, res.memory.id));
            host.store.appendEvent(
                { type: "memory.deleted", memoryId: res.memory.id },
                { projectId: res.memory.projectId, threadId: res.memory.threadId },
            );
            return okJson({ memoryId: res.memory.id, deleted: true });
        } catch (e) {
            return errRes(formatErrorMessage(e));
        }
    }
    return errRes('memory requires action: "search", "get", "upsert", or "delete".');
}

export async function handleUiRender(
    host: ScopedBridgeHost,
    scope: BridgeScopeGrant,
    input: Record<string, unknown>,
): Promise<DriverToolExecutionResult> {
    if (!isRecord(input.root) || typeof input.root.type !== "string" || !input.root.type.trim())
        return errRes('ui_render requires "root" to be an object with a non-empty string "type".');
    let state: C.UiStateMap | undefined;
    if (input.state !== undefined) {
        if (!isRecord(input.state)) return errRes('ui_render "state" must be a flat object.');
        const bad = Object.entries(input.state).find(
            ([, v]) => !/^(string|number|boolean)$/u.test(typeof v),
        );
        if (bad) return errRes(`ui_render "state.${bad[0]}" must be string, number, or boolean.`);
        state = input.state as C.UiStateMap;
    }
    const spec = compactObj({
        title: asString(input.title)?.trim() || undefined,
        summary: asString(input.summary)?.trim() || undefined,
        state,
        root: input.root as unknown as C.UiNode,
    }) as C.UiRenderSpec;
    if (Buffer.byteLength(JSON.stringify(spec), "utf8") > MAX_UI_RENDER_BYTES)
        return errRes(`ui_render spec exceeds ${MAX_UI_RENDER_BYTES}-byte limit.`);
    const plainText = extractUiPlainText(spec);
    let itemId: string;
    if (host.emitUiRender) {
        itemId = (await host.emitUiRender(scope, spec, plainText)).itemId;
    } else {
        itemId = `ui:${randomUUID()}`;
        host.store.appendEvent(
            {
                type: "item.appended",
                item: compactObj({
                    kind: "ui_render" as const,
                    id: itemId,
                    threadId: scope.threadId,
                    turnId: host.store.getThread(scope.threadId)?.lastTurnId ?? "ui",
                    seq: host.store.nextItemSeq(scope.threadId),
                    spec,
                    plainText: plainText || undefined,
                    createdAt: new Date().toISOString(),
                }) as C.UiRenderStepItem,
            },
            { projectId: scope.projectId, sid: scope.sid, threadId: scope.threadId },
        );
    }
    return okJson({
        ok: true,
        itemId,
        summary: spec.title ?? spec.summary ?? "Rendered interactive UI",
    });
}

export async function handleBoard(
    host: ScopedBridgeHost,
    scope: BridgeScopeGrant,
    input: Record<string, unknown>,
): Promise<DriverToolExecutionResult> {
    const action = asString(input.action)?.trim();
    if (action === "read") {
        return okJson({
            sid: scope.sid,
            posts: host.store.listBoardPosts(scope.sid, asNumber(input.limit) ?? 30),
        });
    }
    if (action === "post") {
        const title = asString(input.title)?.trim();
        const content = asString(input.content);
        return title && content !== undefined
            ? okJson({ post: await host.postBoard(scope, title, content) })
            : errRes('board(action="post") requires "title" and "content".');
    }
    return errRes('board requires action: "read" or "post".');
}
