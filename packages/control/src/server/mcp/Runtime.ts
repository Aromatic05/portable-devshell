import {
    McpHost,
    type McpHostInstanceConfig,
    type McpHttpAccess,
    McpServer,
    resolvePortableDevshellApplicationVersion,
    type McpOAuthApprovalConfig,
    type McpToolSource,
    type McpToolProvenanceRecorder,
} from "@portable-devshell/mcp";
import type { ControlConfig, ControlMcpAuthConfig } from "@portable-devshell/shared";
import type { Instance } from "@portable-devshell/core";

import type { InstanceRegistry } from "../../instance/Api.js";

export class McpEndpointFactory {
    map(
        descriptor: Instance,
        auth: ControlMcpAuthConfig = { mode: "none" },
    ): McpHostInstanceConfig {
        return {
            auth:
                auth.mode === "none"
                    ? { enabled: false, provider: "none" }
                    : auth.mode === "token"
                      ? { enabled: true, provider: "token", token: auth.token }
                      : { enabled: true, provider: "oauth2", oauth2: auth.oauth2 },
            inlineToolCalls:
                descriptor.config.workspaceEnabled === true &&
                descriptor.config.inlineToolCalls === true,
            name: descriptor.config.name,
            path: descriptor.config.mcpPath,
            remoteAcl: () => descriptor.config.remoteAcl,
        };
    }
}

export class McpRuntimeFactory {
    readonly #mapper: McpEndpointFactory;
    readonly #serverVersion?: string;

    constructor(options?: { mapper?: McpEndpointFactory; serverVersion?: string }) {
        this.#mapper = options?.mapper ?? new McpEndpointFactory();
        this.#serverVersion = options?.serverVersion;
    }

    wire(
        config: ControlConfig,
        registry: InstanceRegistry,
        options?: {
            runtimeState?: McpServer;
            http: McpHttpAccess;
            storageDir?: string;
            toolProvenance?: McpToolProvenanceRecorder;
            toolSource: McpToolSource;
            mcpAppLeaseFile?: string;
            requestLogger?: (line: string) => void;
        },
    ): McpHost | undefined {
        if (!config.mcp.enabled) {
            return undefined;
        }

        const endpoints = config.mcp.enabled
            ? registry
                  .list()
                  .filter((descriptor) => descriptor.config.mcpEnabled)
                  .map((descriptor) => {
                      const instance = config.instances.find(
                          (entry) => entry.name === descriptor.config.name,
                      );
                      if (instance === undefined)
                          throw new Error(
                              `Missing config for MCP instance ${descriptor.config.name}.`,
                          );
                      return this.#mapper.map(descriptor, instance.mcp.auth);
                  })
            : [];

        if (options?.runtimeState === undefined)
            throw new Error("MCP requires the Control-owned Context runtime.");
        return new McpHost(
            {
                ...(config.mcp.additionalBaseUrls === undefined
                    ? {}
                    : { additionalBaseUrls: config.mcp.additionalBaseUrls }),
                instances: endpoints,
                listenHost: config.mcp.listenHost,
                listenPort: config.mcp.listenPort,
                modelOutput: config.mcp.modelOutput,
                ...(options?.requestLogger === undefined
                    ? {}
                    : { requestLogger: options.requestLogger }),
                oauthApproval: toMcpOAuthApprovalConfig(config.mcp.oauth2),
                publicBaseUrl: config.mcp.publicBaseUrl,
                serverVersion: this.#serverVersion ?? resolvePortableDevshellApplicationVersion(),
                ...(options?.storageDir === undefined ? {} : { storageDir: options.storageDir }),
                ...(options?.toolProvenance === undefined
                    ? {}
                    : { toolProvenance: options.toolProvenance }),
                toolSource: options.toolSource,
                ...(config.network?.mode === "unified" ? { trustProxy: true } : {}),
                ...(options?.mcpAppLeaseFile === undefined
                    ? {}
                    : {
                          mcpAppLeaseFile: options.mcpAppLeaseFile,
                      }),
            },
            options.runtimeState,
            options.http,
        );
    }
}

export function toMcpOAuthApprovalConfig(
    config: ControlConfig["mcp"]["oauth2"],
): McpOAuthApprovalConfig {
    return config.approval === "tui"
        ? { mode: "tui" }
        : {
              mode: "token",
              ...(config.token === undefined ? {} : { token: config.token }),
          };
}
