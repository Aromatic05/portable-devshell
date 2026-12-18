import {
    InstanceEventStream,
    type InstanceEventStreamPort,
} from "../../client/Stream.js";
import { CONTROL_HOST } from "../../client/Control.js";
import type {
    MessagePreferencesPatch,
    MessagePreferencesSnapshot,
} from "./Preference.js";
import type { Endpoint } from "../../transport/endpoint/Endpoint.js";
import {
    createPortClient,
    type PortClient,
} from "../../transport/endpoint/PortClient.js";
import { asInstanceName } from "../../types/Instance.js";
import type {
    ContextMessageListInput,
    ContextMessageListResult,
    ContextMessageQueueInput,
    ContextMessageRecord,
    MessageListInput,
    MessageListResult,
    MessageEvent,
} from "./Model.js";

export interface MessageTransport {
    listContextMessages(
        instance: string,
        input?: ContextMessageListInput,
        signal?: AbortSignal,
    ): Promise<ContextMessageListResult>;
    listMessageEntries(
        instance: string,
        input?: MessageListInput,
        signal?: AbortSignal,
    ): Promise<MessageListResult>;
    queueContextMessage(
        instance: string,
        input: ContextMessageQueueInput,
        signal?: AbortSignal,
    ): Promise<ContextMessageRecord>;
    subscribe(
        instance: string,
        fromSeq: number,
    ): Promise<InstanceEventStreamPort<MessageEvent>>;
}

export interface MessagePreferenceTransport {
    getMessagePreferences(): Promise<MessagePreferencesSnapshot>;
    updateMessagePreferences(
        patch: MessagePreferencesPatch,
        signal?: AbortSignal,
    ): Promise<MessagePreferencesSnapshot>;
}

const MESSAGE_OBJECT_PATH = "/extensions/comment/capabilities/message";

export function createMessagePreferenceTransport(
    endpoint: Endpoint,
): MessagePreferenceTransport {
    const port = createPortClient(endpoint, CONTROL_HOST, "object");
    return {
        getMessagePreferences: () =>
            port.request<MessagePreferencesSnapshot>("invoke", {
                path: MESSAGE_OBJECT_PATH,
                method: "preferences",
            }),
        updateMessagePreferences: (patch, signal) =>
            port.request<MessagePreferencesSnapshot>(
                "invoke",
                {
                    path: MESSAGE_OBJECT_PATH,
                    method: "updatePreferences",
                    input: patch,
                },
                signal,
            ),
    };
}

export function createMessageTransport(endpoint: Endpoint): MessageTransport {
    const port: PortClient = createPortClient(endpoint, CONTROL_HOST, "object");
    return {
        listContextMessages: (instance, input, signal) =>
            port.request<ContextMessageListResult>(
                "invoke",
                {
                    path: MESSAGE_OBJECT_PATH,
                    method: "listContextMessages",
                    input: { ...(input ?? {}), instance },
                },
                signal,
            ),
        listMessageEntries: (instance, input, signal) =>
            port.request<MessageListResult>(
                "invoke",
                {
                    path: MESSAGE_OBJECT_PATH,
                    method: "listMessageEntries",
                    input: { ...(input ?? {}), instance },
                },
                signal,
            ),
        queueContextMessage: (instance, input, signal) =>
            port.request<ContextMessageRecord>(
                "invoke",
                {
                    path: MESSAGE_OBJECT_PATH,
                    method: "queueContextMessage",
                    input: { ...input, instance },
                },
                signal,
            ),
        subscribe: async (instance, fromSeq) =>
            new InstanceEventStream<MessageEvent>(
                asInstanceName(instance),
                await port.open("subscribe", {
                    path: MESSAGE_OBJECT_PATH,
                    input: { fromSeq, instance },
                }),
            ),
    };
}
