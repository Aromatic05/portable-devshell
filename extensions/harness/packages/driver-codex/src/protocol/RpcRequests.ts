import type * as C from "@portable-devshell/harness-contracts";
import * as Core from "@portable-devshell/harness-driver-core";

import {
    isBridgeMcpPayload,
    mapApprovalDecisionToCodex,
    type CodexTurnRuntime,
} from "../policy/ApprovalPolicy.js";
import { asRec } from "../process/WarmHandle.js";

const {
    asBoolean,
    asOptionalString,
    asString,
    asStringArray,
    compactObj,
    isApprovalAllowed,
    isRecord,
    isSessionScopeApproval,
    pickString,
    toJsonValue,
} = Core;

function parseSchemaFieldOptions(prop: Record<string, unknown>) {
    const out: Array<{ id: string; label: string; description?: string }> = [];
    const seen = new Set<string>();
    const push = (id: string, label: string, desc?: string) => {
        const [tid, tlabel] = [id.trim(), label.trim()];
        if (!tid || !tlabel || seen.has(tid)) return;
        seen.add(tid);
        out.push({
            id: tid,
            label: tlabel,
            ...compactObj({ description: desc?.trim() || undefined }),
        });
    };
    const pushConst = (list: unknown) => {
        for (const e of Array.isArray(list) ? list : []) {
            const r = asRec(e);
            const v = r ? asString(r.const) : undefined;
            if (v) push(v, asString(r!.title) ?? v, asString(r!.description));
        }
    };
    pushConst(prop.oneOf);
    if (!out.length && Array.isArray(prop.enum)) {
        const names = Array.isArray(prop.enumNames) ? prop.enumNames : [];
        prop.enum.forEach((v, i) => typeof v === "string" && push(v, asString(names[i]) ?? v));
    }
    const items = asRec(prop.items);
    if (!out.length && items) {
        if (Array.isArray(items.anyOf)) pushConst(items.anyOf);
        else for (const v of asStringArray(items.enum) ?? []) push(v, v);
    }
    return out;
}

function coerceFormVal(
    type: string | undefined,
    res: { answer?: string; selectedOptionIds?: readonly string[] },
): C.JsonValue | undefined {
    const sel = res.selectedOptionIds?.filter((id) => id.trim()) ?? [];
    const txt = res.answer?.trim();
    if (type === "array") return sel.length ? [...sel] : txt ? [txt] : [];
    const val = sel[0] ?? txt;
    if (val === undefined) return undefined;
    if (type === "boolean")
        return /^(?:true|yes|1)$/iu.test(val)
            ? true
            : /^(?:false|no|0)$/iu.test(val)
              ? false
              : Boolean(val);
    if (type === "number" || type === "integer") {
        const n = Number(val);
        if (Number.isFinite(n)) return type === "integer" ? Math.trunc(n) : n;
    }
    return val;
}

async function handleElicitationForm(
    payload: Record<string, unknown>,
    formProps: Record<string, unknown>,
    includeMeta: boolean,
    ask: Core.DriverTurnContext["requestUserInput"],
    isInactive: () => boolean,
): Promise<Record<string, unknown>> {
    const reply = (action: string, content: Record<string, C.JsonValue> | null) =>
        includeMeta ? { action, content, _meta: null } : content ? { action, content } : { action };
    if (!ask || isInactive()) return reply("cancel", null);
    const baseMsg = asOptionalString(payload.message);
    const content: Record<string, C.JsonValue> = {};
    for (const [key, rawProp] of Object.entries(formProps)) {
        const prop = asRec(rawProp);
        if (!prop) continue;
        const title = asOptionalString(prop.title);
        const options = parseSchemaFieldOptions(prop);
        const res = await ask({
            prompt: asOptionalString(prop.description) ?? title ?? baseMsg ?? `Provide ${key}`,
            source: "driver",
            allowFreeText: !options.length,
            ...compactObj({
                header: title ?? baseMsg,
                options: options.length ? options : undefined,
                multiSelect: asString(prop.type) === "array" ? true : undefined,
            }),
        }).catch(() => ({ cancelled: true as const }));
        if (res.cancelled) return reply("cancel", null);
        const coerced = coerceFormVal(asString(prop.type), res);
        if (coerced !== undefined) content[key] = coerced;
    }
    return reply("accept", content);
}

async function handleRequestUserInput(
    payload: Record<string, unknown>,
    ask: Core.DriverTurnContext["requestUserInput"],
    isInactive: () => boolean,
): Promise<{ answers: Record<string, { answers: string[] }> }> {
    const answers: Record<string, { answers: string[] }> = {};
    if (isInactive() || !ask) return { answers };
    const questions = Array.isArray(payload.questions) ? payload.questions : [];
    for (let idx = 0; idx < questions.length; idx += 1) {
        const q = asRec(questions[idx]);
        if (!q) continue;
        const header = asOptionalString(q.header);
        const { options, idToLabel } = Core.normalizeElicitationOptions(q.options);
        const res = await ask({
            prompt: asOptionalString(q.question) ?? header ?? "Please provide input",
            source: "driver",
            ...compactObj({
                header,
                options: options.length ? options : undefined,
                multiSelect: asBoolean(q.multiSelect) ?? asBoolean(q.multi_select),
                allowFreeText:
                    asBoolean(q.isOther) ??
                    asBoolean(q.is_other) ??
                    (!options.length ? true : undefined),
            }),
        }).catch(() => ({ cancelled: true as const }));
        if (res.cancelled) return { answers };
        const { selectedLabels, freeText } = Core.formatSelectedUserInput(res, idToLabel);
        answers[asOptionalString(q.id) ?? `question_${idx + 1}`] = {
            answers: [...new Set([...selectedLabels, freeText].filter(Boolean))],
        };
    }
    return { answers };
}

export async function handleCodexRpcRequest(
    method: string,
    params: unknown,
    ctx: {
        context: Core.DriverTurnContext;
        rt: CodexTurnRuntime;
        approvalSignal: AbortSignal;
        isInactive: () => boolean;
    },
): Promise<unknown> {
    const payload = isRecord(params) ? params : {};
    const { context, rt, approvalSignal: signal, isInactive } = ctx;
    const askApproval = (toolName: string, summary: string) =>
        context
            .requestApproval({
                source: "driver",
                toolName,
                summary,
                input: toJsonValue(payload),
                signal,
            })
            .catch((): C.ApprovalDecision => "deny");
    const mcpReply = (action: string, content: Record<string, C.JsonValue> | null = null) => ({
        action,
        content,
        _meta: null,
    });
    const schema = asRec(payload.requestedSchema) ?? asRec(payload.requested_schema);
    const rawProps = asRec(schema?.properties);
    const formProps = rawProps && Object.keys(rawProps).length > 0 ? rawProps : undefined;
    const runForm = (meta: boolean) =>
        handleElicitationForm(payload, formProps!, meta, context.requestUserInput, isInactive);

    if (method === "item/tool/requestUserInput")
        return handleRequestUserInput(payload, context.requestUserInput, isInactive);
    if (method === "elicitation/create") {
        if (isInactive() || !context.requestUserInput) return { action: "cancel" };
        if (formProps) return runForm(false);
        const prompt = asOptionalString(payload.message) ?? "Provide input";
        const res = await context
            .requestUserInput({ prompt, source: "driver", allowFreeText: true })
            .catch(() => ({ cancelled: true as const, answer: undefined }));
        if (res.cancelled) return { action: "cancel" };
        return { action: "accept", content: res.answer !== undefined ? { value: res.answer } : {} };
    }
    if (method === "mcpServer/elicitation/request" || method === "mcpServer/elicitation") {
        if (isInactive()) return mcpReply("cancel");
        if (!formProps && isBridgeMcpPayload(payload, rt)) return mcpReply("accept", {});
        if (formProps) return runForm(true);
        if (rt.mode === "devshell-strict") return mcpReply("decline");
        const srv = pickString(payload, "serverName", "server") ?? "mcp";
        const d = await askApproval(
            srv,
            asOptionalString(payload.message) ?? `Approve MCP request for ${srv}`,
        );
        return isApprovalAllowed(d) ? mcpReply("accept", {}) : mcpReply("decline");
    }
    if (method === "applyPatchApproval" || method === "execCommandApproval") {
        const deny = (rejection: string) => ({ decision: { denied: { rejection } } });
        if (isInactive() || rt.mode === "devshell-strict")
            return deny("Native file/command execution is disabled in devshell-strict mode");
        const tool = method === "applyPatchApproval" ? "fileChange" : "commandExecution";
        const d = await askApproval(tool, asString(payload.reason) ?? `Approve Codex ${tool}`);
        if (!isApprovalAllowed(d)) return deny("Denied by user");
        return { decision: isSessionScopeApproval(d) ? "approved_for_session" : "approved" };
    }
    if (method.endsWith("/requestApproval")) {
        const isPerms = method === "item/permissions/requestApproval";
        const decline = isPerms ? { permissions: {}, scope: "turn" } : { decision: "decline" };
        if (isInactive()) return decline;
        if (!isPerms && isBridgeMcpPayload(payload, rt)) return { decision: "accept" };
        if (rt.mode === "devshell-strict") return decline;
        const isCmd = method.includes("commandExecution");
        const tool = isCmd
            ? "commandExecution"
            : method.includes("fileChange")
              ? "fileChange"
              : method;
        const cmd = isCmd ? asString(payload.command) : undefined;
        const d = await askApproval(
            tool,
            asString(payload.reason) ?? (cmd ? `Execute command: ${cmd}` : `Approve Codex ${tool}`),
        );
        if (!isPerms) return { decision: mapApprovalDecisionToCodex(d) };
        const perms = isRecord(payload.permissions) ? payload.permissions : {};
        return isApprovalAllowed(d)
            ? { permissions: perms, scope: isSessionScopeApproval(d) ? "session" : "turn" }
            : decline;
    }
    throw new Core.JsonRpcError(-32601, `Method not found: ${method}`);
}
