import { readFileSync } from "node:fs";
import { statfs } from "node:fs/promises";
import { cpus, freemem, homedir, loadavg, totalmem } from "node:os";

import {
    createOperationalOverviewSystemCollection,
    type OperationalOverviewCpuTimes,
    type OperationalOverviewDiskUsage,
    type OperationalOverviewSystemCollection,
} from "./Policy.js";

export type {
    OperationalOverviewCpuTimes,
    OperationalOverviewDiskUsage,
    OperationalOverviewSystemCollection,
} from "./Policy.js";

interface OperationalOverviewSystemCollectorOptions {
    cpuCount?: () => number;
    cpuTimes?: () => OperationalOverviewCpuTimes;
    diskPath?: string;
    diskUsage?: (path: string) => Promise<OperationalOverviewDiskUsage>;
    freeMemoryBytes?: () => number;
    load1m?: () => number;
    totalMemoryBytes?: () => number;
}

export class OperationalOverviewSystemCollector {
    readonly #options: OperationalOverviewSystemCollectorOptions;
    #previousCpu?: OperationalOverviewCpuTimes;

    constructor(options: OperationalOverviewSystemCollectorOptions = {}) {
        this.#options = options;
    }

    async collect(): Promise<OperationalOverviewSystemCollection> {
        const cpu =
            this.#options.cpuTimes?.() ??
            cpus().reduce<OperationalOverviewCpuTimes>(
                (aggregate, item) => ({
                    idle: aggregate.idle + item.times.idle,
                    total:
                        aggregate.total +
                        Object.values(item.times).reduce((total, value) => total + value, 0),
                }),
                { idle: 0, total: 0 },
            );
        const diskPath = this.#options.diskPath ?? homedir();
        let disk: OperationalOverviewDiskUsage | undefined;
        try {
            if (this.#options.diskUsage !== undefined) {
                disk = await this.#options.diskUsage(diskPath);
            } else {
                const stats = await statfs(diskPath);
                const blockSize = Number(stats.bsize);
                disk = {
                    availableBytes: blockSize * Number(stats.bavail),
                    totalBytes: blockSize * Number(stats.blocks),
                };
            }
        } catch {
            // Disk metrics are optional on platforms without statfs support.
        }
        let freeMemoryBytes = this.#options.freeMemoryBytes?.();
        if (freeMemoryBytes === undefined) {
            if (process.platform === "linux") {
                try {
                    const value = readFileSync("/proc/meminfo", "utf8").match(
                        /^MemAvailable:\s+(\d+)\s+kB$/mu,
                    )?.[1];
                    if (value !== undefined) freeMemoryBytes = Number(value) * 1024;
                } catch {
                    // Fall through to the portable OS value.
                }
            }
            freeMemoryBytes ??= freemem();
        }
        const result = createOperationalOverviewSystemCollection({
            cpu,
            cpuCount: this.#options.cpuCount?.() ?? Math.max(1, cpus().length),
            ...(disk === undefined ? {} : { disk }),
            diskPath,
            freeMemoryBytes,
            load1m: this.#options.load1m?.() ?? loadavg()[0] ?? 0,
            ...(this.#previousCpu === undefined ? {} : { previousCpu: this.#previousCpu }),
            totalMemoryBytes: (this.#options.totalMemoryBytes ?? totalmem)(),
        });
        this.#previousCpu = cpu;
        return result;
    }
}
