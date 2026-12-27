import type * as C from "@portable-devshell/harness-contracts";
import {
    asBoolean,
    asNumber,
    asString,
    compactObj,
    formatErrorMessage,
    type DriverToolExecutionResult,
} from "@portable-devshell/harness-driver-core";

import { validateEventMatcher } from "../../CommandValidation.js";
import { resolveAuthorizedChannelSend } from "../PolicyGuard.js";
import {
    checkOptEnum,
    errRes,
    okJson,
    type BridgeScopeGrant,
    type ScopedBridgeHost,
} from "../ToolCatalog.js";

export async function handleEventWait(
    host: ScopedBridgeHost,
    scope: BridgeScopeGrant,
    input: Record<string, unknown>,
    signal: AbortSignal,
    onProgress?: (chunk: string) => void,
): Promise<DriverToolExecutionResult> {
    if (!host.waitForEvents) return errRes("event_wait is not available on this bridge host.");
    if (!Array.isArray(input.events) || !input.events.length)
        return errRes('event_wait requires a non-empty array "events".');
    let events: C.EventMatcher[];
    try {
        events = input.events.map((m, i) => validateEventMatcher(m, `events[${i}]`));
    } catch (e) {
        return errRes(formatErrorMessage(e));
    }
    const match = checkOptEnum<C.EventWaitMatchMode>(
        asString(input.match),
        ["any", "all"],
        "match",
    );
    if (!match.ok) return errRes(match.err);
    const timeoutMs = asNumber(input.timeoutMs);
    if (timeoutMs !== undefined && timeoutMs < 0)
        return errRes('Field "timeoutMs" must be non-negative.');
    try {
        return okJson(
            await host.waitForEvents(
                scope,
                { events, ...compactObj({ match: match.value, timeoutMs }) },
                signal,
                onProgress,
            ),
        );
    } catch (e) {
        return errRes(formatErrorMessage(e));
    }
}

export async function handleTriggerManage(
    host: ScopedBridgeHost,
    scope: BridgeScopeGrant,
    input: Record<string, unknown>,
): Promise<DriverToolExecutionResult> {
    const action = asString(input.action)?.trim();
    if (action === "list") {
        return okJson({
            threadId: scope.threadId,
            triggers: host.listTriggers
                ? host.listTriggers(scope)
                : host.store.listTriggers({ threadId: scope.threadId }),
        });
    }
    if (action === "delete") {
        const triggerId = asString(input.triggerId)?.trim() || asString(input.id)?.trim();
        if (!triggerId)
            return errRes('trigger_manage(action="delete") requires a non-empty "triggerId".');
        if (host.store.getTrigger(triggerId)?.threadId !== scope.threadId)
            return errRes("Trigger not found.");
        return okJson(
            host.deleteTrigger
                ? await host.deleteTrigger(scope, triggerId)
                : { triggerId, deleted: host.store.deleteTrigger(triggerId) },
        );
    }
    if (action !== "upsert")
        return errRes('trigger_manage requires action: "list", "upsert", or "delete".');
    if (!host.upsertTrigger)
        return errRes('trigger_manage(action="upsert") is not available on this bridge host.');
    const label = asString(input.label)?.trim();
    if (!label) return errRes('trigger_manage(action="upsert") requires a non-empty "label".');
    if (!Array.isArray(input.matchers) || !input.matchers.length)
        return errRes('trigger_manage(action="upsert") requires a non-empty "matchers" array.');
    let matchers: C.EventMatcher[];
    try {
        matchers = input.matchers.map((m, i) => validateEventMatcher(m, `matchers[${i}]`));
    } catch (e) {
        return errRes(formatErrorMessage(e));
    }
    const match = checkOptEnum<C.EventWaitMatchMode>(
        asString(input.match),
        ["any", "all"],
        "match",
    );
    const deliveryMode = checkOptEnum<C.InteractMode>(
        asString(input.deliveryMode),
        ["followUp", "steer", "interrupt"],
        "deliveryMode",
    );
    const contextMode = checkOptEnum<C.TriggerContextMode>(
        asString(input.contextMode),
        ["shared", "isolated"],
        "contextMode",
    );
    for (const c of [match, deliveryMode, contextMode]) if (!c.ok) return errRes(c.err);
    const id = asString(input.id)?.trim() || undefined;
    if (id && host.store.getTrigger(id) && host.store.getTrigger(id)!.threadId !== scope.threadId)
        return errRes("Trigger not found.");
    try {
        return okJson(
            await host.upsertTrigger(scope, {
                label,
                matchers,
                ...compactObj({
                    id,
                    enabled: asBoolean(input.enabled),
                    once: asBoolean(input.once),
                    match: match.ok ? match.value : undefined,
                    deliveryMode: deliveryMode.ok ? deliveryMode.value : undefined,
                    contextMode: contextMode.ok ? contextMode.value : undefined,
                    prompt: asString(input.prompt),
                    callbackId: asString(input.callbackId),
                    callbackSecret: asString(input.callbackSecret),
                }),
            }),
        );
    } catch (e) {
        return errRes(formatErrorMessage(e));
    }
}

export async function handleChannel(
    host: ScopedBridgeHost,
    scope: BridgeScopeGrant,
    input: Record<string, unknown>,
): Promise<DriverToolExecutionResult> {
    const action = asString(input.action)?.trim();
    if (action === "list") {
        return okJson({
            threadId: scope.threadId,
            channels: host.listBoundChannels
                ? host.listBoundChannels(scope)
                : host.store.listChannelBindings({ threadId: scope.threadId }).map((binding) => {
                      const bot = host.store.getBotConfig(binding.channelId);
                      return {
                          binding,
                          channelName: bot?.name ?? binding.channelId,
                          channelKind: bot?.kind ?? "custom",
                          connected: bot?.enabled ?? false,
                      };
                  }),
        });
    }
    if (action !== "reply" && action !== "send")
        return errRes('channel requires action: "list", "reply", or "send".');
    const isReply = action === "reply";
    const tool = `channel(action="${action}")`;
    const text = asString(input.text);
    if (!text?.trim()) return errRes(`${tool} requires a non-empty "text".`);
    const pm = checkOptEnum<"plain" | "markdown">(
        asString(input.parseMode),
        ["plain", "markdown"],
        "parseMode",
    );
    if (!pm.ok) return errRes(pm.err);
    if (!host.sendChannelMessage) return errRes(`${tool} is not available on this bridge host.`);
    let payload: C.ChannelSendInput & { readonly isReply: boolean };
    if (isReply) {
        payload = { text, isReply: true, ...compactObj({ parseMode: pm.value }) };
    } else {
        const resolved = resolveAuthorizedChannelSend(host.store, scope.threadId, {
            bindingId: asString(input.bindingId),
            channelId: asString(input.channelId),
            chatId: asString(input.chatId),
            isReply: false,
        });
        if (!resolved.ok) return errRes(resolved.detail);
        payload = {
            bindingId: resolved.binding.id,
            channelId: resolved.binding.channelId,
            text,
            isReply: false,
            ...compactObj({ chatId: resolved.chatId, parseMode: pm.value }),
        };
    }
    try {
        const res = await host.sendChannelMessage(scope, payload);
        return res.ok ? okJson(res) : errRes(res.detail);
    } catch (e) {
        return errRes(formatErrorMessage(e));
    }
}
