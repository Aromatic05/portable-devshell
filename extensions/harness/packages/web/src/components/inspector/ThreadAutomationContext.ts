import type * as C from "@portable-devshell/harness-contracts";
import { createContext } from "react";

export interface ThreadAutomationContextValue {
    readonly triggers: readonly C.TriggerRecord[];
    readonly channelBindings: readonly C.SessionChannelBinding[];
    readonly bots: readonly C.BotStatusEntry[];
    readonly onSetTriggerEnabled?: (triggerId: string, enabled: boolean) => void | Promise<void>;
    readonly onFireTrigger?: (triggerId: string) => void | Promise<void>;
    readonly onDeleteTrigger?: (triggerId: string) => void | Promise<void>;
    readonly onPromoteToBot?: (thread: C.ThreadRecord) => void | Promise<void>;
    readonly onManageInBots?: (threadId: string) => void;
}

export const ThreadAutomationContext = createContext<ThreadAutomationContextValue | undefined>(
    undefined,
);
