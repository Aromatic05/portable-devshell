// Test-only compatibility for the pre-domain endpoint constructor.
import type { JsonValue } from "@portable-devshell/shared";
import {
    McpEndpoint as ProtocolEndpoint,
    type McpEndpointOptions as ProtocolOptions,
} from "../../src/protocol/Endpoint.ts";
import { McpAppCall } from "../../src/mcpapp/Call.ts";
import { McpAppActionStore } from "../../src/mcpapp/ActionStore.ts";
import type { createMcpAppViewModel } from "../../src/mcpapp/ViewModel.ts";
import type { McpEndpointCallContext } from "../../src/protocol/Api.ts";

export interface McpEndpointOptions extends ProtocolOptions {
    mcpAppBootstrap?: (
        result: JsonValue,
        request: McpEndpointCallContext,
    ) => Promise<
        | {
              ctxId: string;
              token: string;
              liveBaseUrl?: string;
          }
        | undefined
    >;
    mcpAppActions?: McpAppActionStore;
    mcpAppView?: ReturnType<typeof createMcpAppViewModel>;
}

export class McpEndpoint extends ProtocolEndpoint {
    constructor(options: McpEndpointOptions) {
        const hasApp = options.mcpAppActions !== undefined || options.mcpAppBootstrap !== undefined;
        super({
            ...options,
            ...(hasApp
                ? {
                      toolAdapter: (dispatch) =>
                          new McpAppCall({
                              actions: options.mcpAppActions ?? new McpAppActionStore(),
                              context: options.context,
                              dispatch,
                              instance: options.instanceName,
                              ...(options.mcpAppView === undefined
                                  ? {}
                                  : { view: options.mcpAppView }),
                              ...(options.mcpAppBootstrap === undefined
                                  ? {}
                                  : { bootstrap: options.mcpAppBootstrap }),
                          }),
                  }
                : {}),
        });
    }
}
export { McpNativeToolResult, type McpEndpointResult } from "../../src/protocol/Endpoint.ts";
