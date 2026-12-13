export interface McpEndpointCallContext {
    grepPageBytes?: number;
    principal: string;
    requestMeta?: Record<string, unknown>;
    requestId?: string;
}
