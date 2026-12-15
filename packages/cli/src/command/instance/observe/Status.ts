import type { InstanceSnapshot } from "@portable-devshell/shared";

import type { CliClientRuntime } from "../../../transport/Runtime.js";
import { followCliCommandWatchStream } from "./Stream.js";

export class CliCommandWatchStatus {
    async execute(
        runtime: CliClientRuntime,
        onSnapshot: (snapshot: InstanceSnapshot) => Promise<void> | void,
        maxEvents?: number,
        outputSignal?: AbortSignal | void,
    ): Promise<void> {
        await followCliCommandWatchStream({
            async loadFromSeq() {
                const envelope = await runtime.snapshot();
                await onSnapshot(envelope.snapshot);
                return envelope.lastSeq + 1;
            },
            maxEvents,
            signal: outputSignal,
            async onEvent() {
                await onSnapshot((await runtime.refresh()).snapshot);
            },
            subscribe: (fromSeq) => runtime.subscribe(fromSeq),
        });
    }
}

import type { CliParsedCommand } from "../../Parse.js";
import type { CliDispatchContext } from "../../Dispatch.js";
import { renderInstanceSnapshot } from "../lifecycle/Render.js";
export async function executeWatchStatus(
    command: CliParsedCommand,
    context: CliDispatchContext,
): Promise<boolean> {
    if (command.kind !== "watch.status") return false;
    const outputSignal = context.requireStreamingOutput("watch status");
    await new CliCommandWatchStatus().execute(
        context.clients.runtime(command.instance),
        async (snapshot) =>
            context.writeValue(snapshot, renderInstanceSnapshot(snapshot)),
        context.followEventLimit,
        outputSignal,
    );
    return true;
}
