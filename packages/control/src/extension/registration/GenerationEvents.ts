import type { ExtensionGeneration } from "./Generation.js";

async function broadcastToGenerations(
    active: ReadonlyMap<string, ExtensionGeneration>,
    invoke: (generation: ExtensionGeneration) => Promise<void>,
    itemMessage: (id: string) => string,
    summaryMessage: string,
): Promise<void> {
    const failures: unknown[] = [];
    await Promise.all(
        [...active.entries()].map(async ([id, generation]) => {
            try {
                await invoke(generation);
            } catch (error) {
                failures.push(new Error(itemMessage(id), { cause: error }));
            }
        }),
    );
    if (failures.length > 0) throw new AggregateError(failures, summaryMessage);
}

export async function notifyInstanceGenerationRetired(
    active: ReadonlyMap<string, ExtensionGeneration>,
    instance: string,
): Promise<void> {
    const event = { instance };
    await broadcastToGenerations(
        active,
        (generation) => generation.instanceGenerationRetired(event),
        (id) => `Extension ${id} failed to handle Instance generation retirement for ${instance}.`,
        `Extensions failed to handle Instance generation retirement for ${instance}.`,
    );
}

export async function notifyContextEnvironmentRetired(
    active: ReadonlyMap<string, ExtensionGeneration>,
    input: {
        ctxId: string;
        instance: string;
        reason: "disabled" | "expired";
    },
): Promise<void> {
    await broadcastToGenerations(
        active,
        (generation) => generation.contextEnvironmentRetired(input),
        (id) => `Extension ${id} failed to handle retired Context environment ${input.ctxId}.`,
        `Extensions failed to handle retired Context environment ${input.ctxId}.`,
    );
}

export async function retireInstanceHostResources(
    active: ReadonlyMap<string, ExtensionGeneration>,
    instance: string,
): Promise<void> {
    await broadcastToGenerations(
        active,
        (generation) => generation.retireInstanceHostResources(instance),
        (id) => `Extension ${id} failed to retire host-managed resources for instance ${instance}.`,
        `Extensions failed to retire host-managed resources for instance ${instance}.`,
    );
}
