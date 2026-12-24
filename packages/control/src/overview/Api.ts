import type { Instance } from "@portable-devshell/core";
import type {
    OAuthApprovalRequest,
    OperationalOverview,
    OperationalOverviewActivity,
    OperationalOverviewAlert,
    OperationalOverviewInstance,
} from "@portable-devshell/shared";

import type { OperationalOverviewSystemCollection } from "./System.js";

export interface OperationalOverviewInstanceCollection {
    activity: OperationalOverviewActivity[];
    alerts: OperationalOverviewAlert[];
    failedCalls24h: number;
    instance: OperationalOverviewInstance;
}

export interface OperationalOverviewApi {
    read(): Promise<OperationalOverview>;
}

export interface OperationalOverviewRuntimeOptions {
    instanceCollector: {
        collect(descriptor: Instance, now: Date): Promise<OperationalOverviewInstanceCollection>;
    };
    instances: { list(): readonly Instance[] };
    now?: () => Date;
    oauthApprovals?: () => { list(): Promise<readonly OAuthApprovalRequest[]> } | undefined;
    processId?: () => number;
    systemCollector?: { collect(): Promise<OperationalOverviewSystemCollection> };
    uptimeSeconds?: () => number;
}
