import { ControlObject, type ControlObjectSpec, type JsonValue } from "@portable-devshell/shared";
import type { OperationalOverviewApi } from "./Api.js";

export { OperationalOverviewInstanceCollector } from "./Service.js";
export { OperationalOverviewSystemCollector } from "./System.js";

export function createOperationalOverviewControlObject(
    overview: OperationalOverviewApi,
): ControlObjectSpec {
    return ControlObject.define({
        objectId: "/control/overview",
        methods: {
            get: ControlObject.ownerRead(
                async () => (await overview.read()) as unknown as JsonValue,
            ),
        },
    });
}
