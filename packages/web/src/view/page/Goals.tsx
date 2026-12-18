import { Format } from "@portable-devshell/shared";
import { useEffect } from "react";
import { useDomainSnapshot, useWebDomains } from "../../app/domain/Context.js";

export function Goals() {
    const domains = useWebDomains();
    const instances = useDomainSnapshot(domains.instances).instances;
    const goalsState = useDomainSnapshot(domains.goals);
    useEffect(() => {
        for (const instance of instances) void domains.goals.load(instance.name);
    }, [domains, instances]);
    const rows = instances.flatMap(({ name }) =>
        (goalsState.instances[name]?.goals ?? []).map((goal) => ({ goal, instance: name })),
    );
    const failures = instances.filter(
        ({ name }) => goalsState.instances[name]?.failure !== undefined,
    );
    const pending = instances.some(({ name }) => goalsState.instances[name] === undefined);
    return (
        <section>
            <h2>Goals</h2>
            <p className="hint">
                Final objectives for each active Workspace. Plans and checkpoints are kept in Agent
                Memory.
            </p>
            {failures.map(({ name }) => (
                <div key={name} role="alert">
                    <p className="error">
                        Could not load Goals for {name}:{" "}
                        {goalsState.instances[name]!.failure!.message}
                    </p>
                    <button type="button" onClick={() => void domains.goals.load(name)}>
                        Retry {name}
                    </button>
                </div>
            ))}
            {rows.length === 0 ? (
                failures.length > 0 ? null : pending ? (
                    <p className="empty">Loading Workspace Goals…</p>
                ) : (
                    <p className="empty">No active Workspace Goals.</p>
                )
            ) : (
                <div className="goal-list">
                    {rows.map(({ goal, instance }) => (
                        <article
                            className="card"
                            data-goal-id={goal.goalId}
                            data-goal-status={goal.status}
                            key={`${instance}-${goal.goalId}`}
                        >
                            <h4>{goal.objective}</h4>
                            <p>
                                {instance} · {Format.workspaceName(goal.workspace)}
                            </p>
                            <strong>{goal.status}</strong>
                            {goal.note === undefined ? null : <p>{goal.note}</p>}
                        </article>
                    ))}
                </div>
            )}
        </section>
    );
}
