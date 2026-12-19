import type { Channel, CommandResult } from "@portable-devshell/shared";

import type { WorkerCommandInteractiveSession } from "../../Api.js";
import type { WorkerConnection } from "../../transport/endpoint/channel/worker/index.js";
import { WorkerBinary, type WorkerCommandName } from "../Binary.js";

export type { WorkerCommandName } from "../Binary.js";

export interface WorkerCommandOptions {
    instanceName: string;
    extraArgs?: readonly string[];
    env?: NodeJS.ProcessEnv;
}

export interface WorkerChannelOptions {
    instanceName: string;
    env?: NodeJS.ProcessEnv;
    interactiveSession?: WorkerCommandInteractiveSession;
}

export type WorkerCommandResult = CommandResult;

export function runWorkerCommand(
    connection: WorkerConnection,
    executable: string,
    command: WorkerCommandName,
    options: WorkerCommandOptions,
    interactiveSession?: WorkerCommandInteractiveSession,
): Promise<WorkerCommandResult> {
    const built = new WorkerBinary(executable).buildCommand(
        command,
        options.instanceName,
        options.extraArgs,
    );
    return connection.runCommand(command, [built.command, ...built.args], {
        env: options.env,
        instance: options.instanceName,
        interactiveSession,
    });
}

export function openWorkerChannel(
    connection: WorkerConnection,
    executable: string,
    options: WorkerChannelOptions,
): Promise<Channel> {
    const built = new WorkerBinary(executable).buildCommand("transport", options.instanceName);
    return connection.openChannel("connectChannel", [built.command, ...built.args], {
        env: options.env,
        instance: options.instanceName,
        interactiveSession: options.interactiveSession,
    });
}

export interface WorkerRuntime {
    connectChannel(options: WorkerChannelOptions): Promise<Channel>;
    retireProviderResources?(): Promise<void>;
    runWorkerCommand(
        command: WorkerCommandName,
        options: WorkerCommandOptions,
        interactiveSession?: WorkerCommandInteractiveSession,
    ): Promise<WorkerCommandResult>;
    installWorker(interactiveSession?: WorkerCommandInteractiveSession): Promise<void>;
}

export class WorkerCommandClient {
    readonly #runtime: WorkerRuntime;
    readonly #instanceName: string;
    readonly #env?: NodeJS.ProcessEnv;
    #resolveExecutionConfig?: () => Promise<string | undefined>;

    constructor(runtime: WorkerRuntime, instanceName: string, env?: NodeJS.ProcessEnv) {
        this.#runtime = runtime;
        this.#instanceName = instanceName;
        this.#env = env;
    }

    setExecutionConfigResolver(resolve: () => Promise<string | undefined>): void {
        this.#resolveExecutionConfig = resolve;
    }

    async start(
        interactiveSession?: WorkerCommandInteractiveSession,
    ): Promise<WorkerCommandResult> {
        const config = await this.#resolveExecutionConfig?.();
        const env =
            config === undefined
                ? this.#env
                : { ...this.#env, DEVSHELL_WORKER_EXECUTION_CONFIG: config };
        return await this.#runtime.runWorkerCommand(
            "start",
            {
                instanceName: this.#instanceName,
                env,
            },
            interactiveSession,
        );
    }
    status(): Promise<WorkerCommandResult> {
        return this.#run("status");
    }
    stop(): Promise<WorkerCommandResult> {
        return this.#run("stop");
    }
    logs(): Promise<WorkerCommandResult> {
        return this.#run("logs");
    }
    retireRuntime(): Promise<WorkerCommandResult> {
        return this.#run("retire");
    }
    async retireProviderResources(): Promise<void> {
        await this.#runtime.retireProviderResources?.();
    }

    #run(command: WorkerCommandName): Promise<WorkerCommandResult> {
        return this.#runtime.runWorkerCommand(command, {
            instanceName: this.#instanceName,
            env: this.#env,
        });
    }
}
