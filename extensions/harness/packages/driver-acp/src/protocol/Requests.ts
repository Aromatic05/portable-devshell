import type * as C from "@portable-devshell/harness-contracts";
import * as Core from "@portable-devshell/harness-driver-core";

import { emitNotice, pickRec, type TurnState } from "../process/WarmHandle.js";
import {
    CANCEL_OUTCOME,
    evalAgyPerm,
    extractAcpToolIdentity,
    isBridgePerm,
    selectOptOutcome,
    selectPermOutcome,
    type AcpPermOpt,
} from "./ToolIdentity.js";

const isScalar = (v: unknown): v is string | number | boolean =>
    typeof v === "string" || typeof v === "number" || typeof v === "boolean";

function schemaOpts(target: Record<string, unknown>): C.UserQuestionOption[] | undefined {
    const opts: C.UserQuestionOption[] = [];
    if (Array.isArray(target.enum)) {
        const names = Array.isArray(target.enumNames) ? target.enumNames : undefined;
        target.enum.forEach((v, i) => {
            if (isScalar(v))
                opts.push({ id: String(v), label: Core.asOptionalString(names?.[i]) ?? String(v) });
        });
        if (opts.length > 0) return opts;
    }
    const list = Array.isArray(target.oneOf)
        ? target.oneOf
        : Array.isArray(target.anyOf)
          ? target.anyOf
          : [];
    for (const item of list) {
        if (!Core.isRecord(item) || !isScalar(item.const)) continue;
        const id = String(item.const);
        opts.push({
            id,
            label: Core.asOptionalString(item.title) ?? id,
            ...Core.compactObj({ description: Core.asOptionalString(item.description) }),
        });
    }
    return opts.length > 0 ? opts : undefined;
}

function parseElicitation(params: unknown) {
    const fallback = "ACP agent requested interactive user input (elicitation cancelled).";
    if (!Core.isRecord(params)) return { prompt: "Agent requested input", notice: fallback };
    const msg = Core.asOptionalString(params.message);
    const props = pickRec(pickRec(params, "requestedSchema"), "properties");
    const rawT: string[] = [];
    const detT: string[] = [];
    let options: readonly C.UserQuestionOption[] | undefined;
    let multiSelect: boolean | undefined;

    for (const [k, f] of Object.entries(props ?? {})) {
        if (k.endsWith("_other") || !Core.isRecord(f)) continue;
        const t = Core.asOptionalString(f.title);
        const d = Core.asOptionalString(f.description);
        if (t) {
            rawT.push(t);
            detT.push(d ? `${t}: ${d}` : t);
        } else if (d) detT.push(d);
        if (!options) {
            options = schemaOpts(f);
            const sub = !options && Core.isRecord(f.items) ? schemaOpts(f.items) : undefined;
            if (sub) {
                options = sub;
                multiSelect = true;
            }
        }
    }
    const prompt = detT.length > 0 ? detT.join("\n") : (msg ?? "Agent requested input");
    const header = detT.length > 0 && msg && msg !== prompt ? msg : undefined;
    const notice =
        rawT.length > 0
            ? `ACP agent asked: ${rawT.join(" / ")} (interactive elicitation is not supported in this turn).`
            : msg
              ? `ACP agent requested input: ${msg} (interactive elicitation is not supported in this turn).`
              : fallback;
    return { prompt, notice, ...Core.compactObj({ header, options, multiSelect }) };
}

async function pauseIdle<T>(ts: TurnState, fn: () => Promise<T>): Promise<T> {
    ts.pendingApprovals += 1;
    ts.idle?.(true);
    try {
        return await fn();
    } finally {
        ts.pendingApprovals = Math.max(0, ts.pendingApprovals - 1);
        if (ts.pendingApprovals === 0) ts.idle?.(false);
    }
}

async function askUser(
    ts: TurnState,
    req: Core.DriverUserInputRequest,
): Promise<Core.DriverUserInputResponse> {
    const fn = ts.ctx.requestUserInput;
    return fn
        ? pauseIdle(ts, () => fn(req)).catch(() => ({ cancelled: true }))
        : { cancelled: true };
}

export async function onRequest(ts: TurnState, method: string, params: unknown): Promise<unknown> {
    ts.idle?.();
    const dead = ts.aborted || ts.handle.exited || ts.abortCtrl.signal.aborted;
    if (method === "elicitation/create") {
        if (dead) return { action: "cancel" };
        const p = parseElicitation(params);
        if (!ts.ctx.requestUserInput) {
            emitNotice(ts.ctx, "info", p.notice);
            return { action: "cancel" };
        }
        const resp = await askUser(ts, {
            prompt: p.prompt,
            source: "driver",
            allowFreeText: true,
            ...Core.compactObj({
                header: p.header,
                options: p.options,
                multiSelect: p.multiSelect,
            }),
        });
        if (resp.cancelled) return { action: "cancel" };
        const answer = resp.answer?.length
            ? resp.answer
            : (resp.selectedOptionIds?.join(", ") ?? "");
        return { action: "accept", content: { answer } };
    }
    if (method !== "session/request_permission")
        throw new Core.JsonRpcError(-32601, `Method not found: ${method}`);
    if (dead) return CANCEL_OUTCOME;

    const payload = Core.isRecord(params) ? params : {};
    const tc = pickRec(payload, "toolCall") ?? {};
    const id = extractAcpToolIdentity(tc, ts.mcp, "permission");
    const opts: AcpPermOpt[] = [];
    for (const o of Array.isArray(payload.options) ? payload.options : []) {
        const optionId = Core.isRecord(o) ? Core.asString(o.optionId) : undefined;
        if (Core.isRecord(o) && optionId)
            opts.push({ optionId, name: Core.asString(o.name), kind: Core.asString(o.kind) });
    }

    if (
        (Core.asOptionalString(tc.toolCallId) ?? "").startsWith("interaction_") ||
        id.toolName === "ask_question"
    ) {
        const prompt = Core.asOptionalString(tc.title) ?? id.summary;
        if (!ts.ctx.requestUserInput) {
            const lbls = opts.map((o) => o.name?.trim() || o.optionId).filter(Boolean);
            emitNotice(
                ts.ctx,
                "info",
                `ACP agent asked: ${prompt}.${lbls.length > 0 ? ` Options: ${lbls.join(", ")}.` : ""} (interactive prompts are not supported in this turn).`,
            );
            return CANCEL_OUTCOME;
        }
        const qOpts = opts.map((o) => ({ id: o.optionId, label: o.name?.trim() || o.optionId }));
        const resp = await askUser(ts, {
            prompt,
            source: "driver",
            allowFreeText: true,
            ...Core.compactObj({ options: qOpts.length > 0 ? qOpts : undefined }),
        });
        if (!resp.cancelled) {
            const sel = resp.selectedOptionIds?.find((x) => opts.some((o) => o.optionId === x));
            const ans = resp.answer?.trim();
            const byAns =
                !sel && ans
                    ? opts.find(
                          (o) =>
                              o.optionId === ans ||
                              o.name?.trim().toLowerCase() === ans.toLowerCase(),
                      )?.optionId
                    : undefined;
            const chosenId = sel ?? byAns ?? opts[0]?.optionId;
            if (chosenId) return selectOptOutcome(chosenId);
        }
        return CANCEL_OUTCOME;
    }

    const helper =
        id.toolName === "ask_question" ||
        id.toolName === "update_steps" ||
        id.toolName === "update_focus" ||
        (ts.ctx.strictKeepWebSearch !== false && id.toolName === "search_web");
    if (ts.execMode === "devshell-strict" && !isBridgePerm(tc, id.toolName, ts.mcp) && !helper) {
        emitNotice(
            ts.ctx,
            "warning",
            `Blocked non-DevShell tool "${id.toolName}" in devshell-strict mode.`,
        );
        return selectPermOutcome("deny", opts);
    }
    if (ts.handle.isAgySession && evalAgyPerm(ts, tc, id.toolName) === "allow")
        return selectPermOutcome("approve", opts);

    const decision: C.ApprovalDecision = await pauseIdle(ts, () =>
        ts.ctx.requestApproval({
            source: "driver",
            toolName: id.toolName,
            summary: id.summary,
            input: Core.toJsonValue(tc.rawInput !== undefined ? tc.rawInput : tc),
            signal: ts.abortCtrl.signal,
        }),
    ).catch((): C.ApprovalDecision => "deny");
    return selectPermOutcome(decision, opts);
}
