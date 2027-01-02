export {
    AttachmentStore,
    MIN_ATTACHMENT_GRACE_MS,
    collectReferencedAttachmentIds,
    type AttachmentGcResult,
    type AttachmentStoreOptions,
    type SaveAttachmentInput,
    type StoredAttachment,
} from "./Attachments.js";
export {
    DomainRouteRegistry,
    hasRequiredScope,
    inferRpcScope,
    RpcRouteError,
    toRpcErrorShape,
    type RpcCallContext,
    type RpcRouteDefinition,
    type RpcRouteHandler,
    type RpcScope,
} from "./DomainRouteRegistry.js";
export { registerClientRpcRoutes, type DaemonDomains } from "./RpcHandlers.js";
export {
    DEFAULT_WS_TICKET_TTL_MS,
    MAX_PENDING_WS_TICKETS,
    parseWsTicketPurpose,
    VALID_WS_TICKET_PURPOSES,
    WS_PATH_PURPOSE,
    WsTicketStore,
    type IssuedWsTicket,
    type RpcAuthScope,
    type WsTicketPurpose,
    type WsTicketRecord,
    type WsTicketStoreOptions,
} from "./WsTicketStore.js";
export { ClientGateway, type ClientGatewayOptions, type DrainResult } from "./ClientGateway.js";
