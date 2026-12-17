import type { JsonValue } from "@portable-devshell/shared";

import { defineControlObject, ownerRead, type ControlObjectSpec } from "../util/ControlObject.js";
import type { OperationalOverviewApi } from "./Api.js";

export function createOperationalOverviewControlObject(
    overview: OperationalOverviewApi,
): ControlObjectSpec {
    return defineControlObject({
        objectId: "overview",
        methods: {
            get: ownerRead(async () => (await overview.read()) as unknown as JsonValue),
        },
    });
}
