// In-process Extension adapters used by Control composition and route hosts.
export { createCliRouteModule } from "./api/point/cli/Endpoint.js";
export { CliExtensionCommandService } from "./api/point/cli/command/Service.js";
export { CodeExtensionObjectService } from "./api/point/code/Service.js";
export { ControlExtensionRouteService } from "./api/point/control/Dispatch.js";
export { ExtensionPageService } from "./api/point/PageService.js";
export { TuiExtensionPageService } from "./api/point/tui/Service.js";
export { createExtensionControlObject } from "./manager/Endpoint.js";
export {
    isInstanceLive,
    resolveDefaultLocalInstance,
    resolveInstanceDefaults,
} from "./InstanceDefaults.js";
export { syncCapabilityObjectHandlers } from "./api/point/capability/Guard.js";
export { CONTROL_BUILTIN_EXTENSION_SOURCES_ENV } from "./install/BuiltinSource.js";
