import { readFileSync } from "node:fs";
import { statfs } from "node:fs/promises";
import { cpus, freemem, homedir, loadavg, totalmem } from "node:os";
import type {
    OperationalOverviewAlert,
    OperationalOverviewSystem,
} from "@portable-devshell/shared";

export interface OperationalOverviewCpuTimes {
    idle: number;
    total: number;
}

export interface OperationalOverviewDiskUsage {
    availableBytes: number;
    totalBytes: number;
}

export interface OperationalOverviewSystemCollection {
    alerts: OperationalOverviewAlert[];
    system: OperationalOverviewSystem;
}

interface SystemCollectorOptions {
    cpuCount?: () => number;
    cpuTimes?: () => OperationalOverviewCpuTimes;
    diskPath?: string;
    diskUsage?: (path: string) => Promise<OperationalOverviewDiskUsage>;
    freeMemoryBytes?: () => number;
    load1m?: () => number;
    totalMemoryBytes?: () => number;
}

const norm = (v: number) => (Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);
const pct = (v: number) => Math.round(Math.max(0, Math.min(100, v)) * 10) / 10;
const usedPct = (used: number, total: number) => (total <= 0 ? 0 : pct((used * 100) / total));

function readLinuxAvailableMemory(): number | undefined {
    if (process.platform !== "linux") return undefined;
    try {
        const m = readFileSync("/proc/meminfo", "utf8").match(
            /^MemAvailable:\s+(\d+)\s+kB$/mu,
        )?.[1];
        return m === undefined ? undefined : Number(m) * 1024;
    } catch {
        return undefined;
    }
}

export class OperationalOverviewSystemCollector {
    readonly #options: SystemCollectorOptions;
    #previousCpu?: OperationalOverviewCpuTimes;

    constructor(options: SystemCollectorOptions = {}) {
        this.#options = options;
    }

    async collect(): Promise<OperationalOverviewSystemCollection> {
        const rawCpu =
            this.#options.cpuTimes?.() ??
            cpus().reduce<OperationalOverviewCpuTimes>(
                (acc, item) => ({
                    idle: acc.idle + item.times.idle,
                    total: acc.total + Object.values(item.times).reduce((s, v) => s + v, 0),
                }),
                { idle: 0, total: 0 },
            );
        const cpu = { idle: norm(rawCpu.idle), total: norm(rawCpu.total) };
        const prev = this.#previousCpu;
        this.#previousCpu = cpu;
        const cpuTotal = prev === undefined ? cpu.total : cpu.total - prev.total;
        const cpuIdle = prev === undefined ? cpu.idle : cpu.idle - prev.idle;
        const cpuPercent =
            cpuTotal <= 0 || cpuIdle < 0 || cpuIdle > cpuTotal
                ? undefined
                : pct(((cpuTotal - cpuIdle) * 100) / cpuTotal);

        const diskPath = this.#options.diskPath ?? homedir();
        const disk = await (async (): Promise<OperationalOverviewDiskUsage | undefined> => {
            try {
                if (this.#options.diskUsage !== undefined) {
                    return await this.#options.diskUsage(diskPath);
                }
                const stats = await statfs(diskPath);
                const blockSize = Number(stats.bsize);
                return {
                    availableBytes: blockSize * Number(stats.bavail),
                    totalBytes: blockSize * Number(stats.blocks),
                };
            } catch {
                return undefined;
            }
        })();

        const freeMem =
            this.#options.freeMemoryBytes?.() ?? readLinuxAvailableMemory() ?? freemem();
        const memoryTotalBytes = norm((this.#options.totalMemoryBytes ?? totalmem)());
        const memoryAvailableBytes = Math.min(memoryTotalBytes, norm(freeMem));
        const memoryPercent = usedPct(memoryTotalBytes - memoryAvailableBytes, memoryTotalBytes);
        const load = this.#options.load1m?.() ?? loadavg()[0] ?? 0;
        const system: OperationalOverviewSystem = {
            cpuCount: Math.max(1, Math.floor(this.#options.cpuCount?.() ?? cpus().length)),
            ...(cpuPercent === undefined ? {} : { cpuPercent }),
            diskPath,
            load1m: Number.isFinite(load) && load >= 0 ? Math.round(load * 100) / 100 : undefined,
            memoryAvailableBytes,
            memoryPercent,
            memoryTotalBytes,
        };

        const alerts: OperationalOverviewAlert[] = [];
        const pushPressure = (
            kind: "controller.diskPressure" | "controller.memoryPressure",
            title: string,
            detail: string,
            percent: number,
            attention: number,
            critical: number,
        ) => {
            if (percent >= attention) {
                alerts.push({
                    detail: `${percent}% used; ${detail}`,
                    id: kind,
                    kind,
                    severity: percent >= critical ? "critical" : "attention",
                    title,
                });
            }
        };

        if (disk !== undefined) {
            const diskTotalBytes = norm(disk.totalBytes);
            const diskAvailableBytes = Math.min(diskTotalBytes, norm(disk.availableBytes));
            const diskPercent = usedPct(diskTotalBytes - diskAvailableBytes, diskTotalBytes);
            Object.assign(system, { diskAvailableBytes, diskPercent, diskTotalBytes });
            pushPressure(
                "controller.diskPressure",
                "Controller disk pressure",
                `${diskPath} has ${diskAvailableBytes} bytes available.`,
                diskPercent,
                85,
                95,
            );
        }
        pushPressure(
            "controller.memoryPressure",
            "Controller memory pressure",
            `${memoryAvailableBytes} of ${memoryTotalBytes} bytes available.`,
            memoryPercent,
            90,
            97,
        );
        return { alerts, system };
    }
}
