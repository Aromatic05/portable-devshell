import type { Instance } from "@portable-devshell/core";
import type { OAuthApprovalRequest, OperationalOverview } from "@portable-devshell/shared";

import type { OperationalOverviewInstanceCollection } from "./collector/Instance.js";
import type { OperationalOverviewSystemCollection } from "./collector/System.js";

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
