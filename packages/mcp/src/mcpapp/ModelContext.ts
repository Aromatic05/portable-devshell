import { Input } from "@portable-devshell/shared";
import type { JsonValue } from "@portable-devshell/shared";
import type {
    McpAppHostModelContext,
    McpAppSnapshot,
} from "./model/Contract.js";

export function mcpAppModelContext(
    snapshot: McpAppSnapshot,
    domain: { goal?: unknown; tasks: unknown[]; background: unknown[] },
): McpAppHostModelContext {
    const state = {
        background: domain.background.flatMap((value) => {
            const item = Input.asRecord(value);
            return item === undefined
                ? []
                : [
                      Input.compact({
                          detachedAt: item.detachedAt,
                          goalId: item.goalId,
                          kind: item.kind,
                          result: item.result,
                          status: item.status,
                          taskId: item.taskId,
                      }),
                  ];
        }),
        ctxId: snapshot.ctxId,
        goal: domain.goal ?? null,
        instance: snapshot.instance,
        tasks: domain.tasks.flatMap((value) => {
            const task = Input.asRecord(value);
            return task === undefined
                ? []
                : [
                      Input.compact({
                          checkpoint: task.checkpoint,
                          currentItem: task.currentItem,
                          status: task.status,
                          taskId: task.taskId,
                          title: task.title,
                      }),
                  ];
        }),
    } as unknown as JsonValue;
    return {
        content: [
            {
                type: "text",
                text: `portable-devshell durable McpApp state:\n${JSON.stringify(state, null, 2)}`,
            },
        ],
        structuredContent: { portableDevshellMcpApp: state },
    };
}

