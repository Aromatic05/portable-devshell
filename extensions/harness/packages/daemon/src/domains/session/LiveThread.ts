import type {
    DriverInteractionResolution,
    HarnessHandle,
} from "@portable-devshell/harness-driver-core";

import type { McpScope } from "../../gateways/mcp/ToolRegistry.js";

export interface PendingInteractionWaiter {
    readonly interactionId: string;
    readonly resolve: (resolution: DriverInteractionResolution) => void;
    readonly cancel: () => void;
}

export interface LiveThreadInit {
    readonly threadId: string;
    readonly sessionId: string;
    readonly projectId: string;
    readonly mcpScope: McpScope;
    readonly nowMs?: number;
}

/**
 * Runtime state for a single live `owned` Thread.
 * - Fixed `mcpScope` allocated once for the entire `LiveThread` lifecycle (R01 warm reuse).
 * - Revoked and closed ONLY on eviction or explicit close.
 */
export class LiveThread {
    readonly threadId: string;
    readonly sessionId: string;
    readonly projectId: string;
    readonly mcpScope: McpScope;

    handle?: HarnessHandle;
    openingPromise?: Promise<HarnessHandle>;
    activeTurnId?: string;
    activeAbort?: AbortController;
    readonly activeToolIds = new Set<string>();
    readonly pendingInteractions = new Map<string, PendingInteractionWaiter>();
    activeEventWaits = 0;
    projectedWatch?: { stop(): void };
    readonly projectedBindTimers = new Map<string, NodeJS.Timeout>();
    lastActivityAt: number;
    evicted = false;
    needsHandleReset = false;
    staticPrefixHash?: string;

    constructor(init: LiveThreadInit) {
        this.threadId = init.threadId;
        this.sessionId = init.sessionId;
        this.projectId = init.projectId;
        this.mcpScope = init.mcpScope;
        this.lastActivityAt = init.nowMs ?? Date.now();
    }

    touch(nowMs = Date.now()): void {
        this.lastActivityAt = nowMs;
    }

    canEvict(queuedTurns: number, runningProjectedChildren: number): boolean {
        return (
            this.activeTurnId === undefined &&
            queuedTurns === 0 &&
            this.pendingInteractions.size === 0 &&
            this.activeEventWaits === 0 &&
            runningProjectedChildren === 0
        );
    }

    setProjectedBindTimer(projectedThreadId: string, timer: NodeJS.Timeout): void {
        this.clearProjectedBindTimer(projectedThreadId);
        this.projectedBindTimers.set(projectedThreadId, timer);
    }

    clearProjectedBindTimer(projectedThreadId: string): void {
        const existing = this.projectedBindTimers.get(projectedThreadId);
        if (existing) {
            clearTimeout(existing);
            this.projectedBindTimers.delete(projectedThreadId);
        }
    }

    clearAllProjectedBindTimers(): void {
        for (const timer of this.projectedBindTimers.values()) {
            clearTimeout(timer);
        }
        this.projectedBindTimers.clear();
    }

    cancelAllPendingInteractions(): void {
        for (const waiter of this.pendingInteractions.values()) {
            try {
                waiter.cancel();
            } catch {
                // ignore
            }
        }
        this.pendingInteractions.clear();
    }
}
