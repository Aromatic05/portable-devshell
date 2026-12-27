import type { ReplayCursor, StoredEventEnvelope } from "../Events.js";
import type { JsonValue } from "../domain/Primitives.js";
import type { HarnessCommand } from "./Commands.js";
import type { ShellSnapshot, ThreadDetailSnapshot } from "./Snapshots.js";

export const HARNESS_PROTOCOL_VERSION = "1.0.0" as const;
export type WsClientKind = "web" | "tui" | "bot" | "cli";
export type WsClientMessage =
    | { type: "hello"; protocolVersion: string; clientKind?: WsClientKind; clientId?: string }
    | { type: "subscribe_shell"; cursor?: ReplayCursor }
    | { type: "subscribe_thread"; threadId: string; cursor?: ReplayCursor }
    | { type: "unsubscribe_thread"; threadId: string }
    | { type: "ping"; ts?: number }
    | { type: "command"; requestId: string; command: HarnessCommand };
export type WsServerMessage =
    | {
          type: "hello_ok";
          protocolVersion: string;
          serverVersion: string;
          eventLogId: string;
          latestSeq: number;
      }
    | { type: "shell_snapshot"; snapshot: ShellSnapshot }
    | { type: "thread_snapshot"; snapshot: ThreadDetailSnapshot }
    | { readonly type: "thread_subscribed"; readonly threadId: string }
    | { type: "event_delta"; events: StoredEventEnvelope[] }
    | { type: "command_ack"; requestId: string; result?: JsonValue }
    | {
          type: "command_error";
          requestId: string;
          code: string;
          message: string;
          detail?: JsonValue;
      }
    | { type: "pong"; ts?: number; serverTs: number };
