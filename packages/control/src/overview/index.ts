import type { OperationalOverviewApi, OperationalOverviewRuntimeOptions } from "./Api.js";
import { OperationalOverviewService } from "./Service.js";

export function createOperationalOverviewRuntime(
    options: OperationalOverviewRuntimeOptions,
): OperationalOverviewApi {
    return new OperationalOverviewService(options);
}
