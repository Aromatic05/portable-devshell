import type {
    ApprovalRecord,
    BoardPostRecord,
    DiffCommentRecord,
    MemoryRecord,
    ProjectRecord,
    RunState,
    SessionRecord,
    StepItem,
    ThreadRecord,
    ToolCallStatus,
    TurnRecord,
} from "./Domain.js";

export interface ReplayCursor {
    eventLogId: string;
    seq: number;
}

export type ItemDeltaField = "text" | "output" | "status" | "error";

export type HarnessEvent =
    | {
          type: "project.upserted";
          project: ProjectRecord;
      }
    | {
          type: "project.deleted";
          projectId: string;
      }
    | {
          type: "session.created";
          session: SessionRecord;
      }
    | {
          type: "session.updated";
          session: SessionRecord;
      }
    | {
          type: "thread.created";
          thread: ThreadRecord;
      }
    | {
          type: "thread.updated";
          thread: ThreadRecord;
      }
    | {
          type: "thread.terminated";
          threadId: string;
          path: string;
          reason?: string;
      }
    | {
          type: "turn.started";
          turn: TurnRecord;
      }
    | {
          type: "turn.state_changed";
          threadId: string;
          turnId: string;
          state: RunState;
          error?: string;
      }
    | {
          type: "turn.completed";
          turn: TurnRecord;
      }
    | {
          type: "item.appended";
          item: StepItem;
      }
    | {
          type: "item.delta";
          threadId: string;
          turnId: string;
          itemId: string;
          field: ItemDeltaField;
          delta?: string;
          status?: ToolCallStatus;
          error?: string;
          streaming?: boolean;
          durationMs?: number;
      }
    | {
          type: "approval.requested";
          approval: ApprovalRecord;
      }
    | {
          type: "approval.resolved";
          approval: ApprovalRecord;
      }
    | {
          type: "memory.upserted";
          memory: MemoryRecord;
      }
    | {
          type: "memory.deleted";
          memoryId: string;
      }
    | {
          type: "board.posted";
          post: BoardPostRecord;
      }
    | {
          type: "checkpoint.recorded";
          threadId: string;
          turnId: string;
          checkpointRef: string;
      }
    | {
          type: "diff.comment_added";
          comment: DiffCommentRecord;
      };

export interface StoredEventEnvelope {
    seq: number;
    eventLogId: string;
    timestamp: string;
    projectId?: string;
    sid?: string;
    threadId?: string;
    event: HarnessEvent;
}
