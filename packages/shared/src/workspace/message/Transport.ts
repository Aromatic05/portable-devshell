import { InstanceEventStream, type InstanceEventStreamPort } from "../../client/Stream.js";
import { bindObjectPath } from "../../client/Object.js";
import type { MessagePreferencesPatch, MessagePreferencesSnapshot } from "./Preference.js";
import type { Endpoint } from "../../transport/endpoint/Endpoint.js";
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
    subscribe(instance: string, fromSeq: number): Promise<InstanceEventStreamPort<MessageEvent>>;
}

export interface MessagePreferenceTransport {
    getMessagePreferences(): Promise<MessagePreferencesSnapshot>;
    updateMessagePreferences(
        patch: MessagePreferencesPatch,
        signal?: AbortSignal,
    ): Promise<MessagePreferencesSnapshot>;
}

const MESSAGE_OBJECT_PATH = "/extensions/comment/capabilities/message";

export function createMessagePreferenceTransport(endpoint: Endpoint): MessagePreferenceTransport {
    const object = bindObjectPath(endpoint, MESSAGE_OBJECT_PATH);
    return {
        getMessagePreferences: () => object.invoke<MessagePreferencesSnapshot>("preferences"),
        updateMessagePreferences: (patch, signal) =>
            object.invoke<MessagePreferencesSnapshot>("updatePreferences", patch, { signal }),
    };
}

export function createMessageTransport(endpoint: Endpoint): MessageTransport {
    const object = bindObjectPath(endpoint, MESSAGE_OBJECT_PATH);
    return {
        listContextMessages: (instance, input, signal) =>
            object.invoke<ContextMessageListResult>(
                "listContextMessages",
                { ...input, instance },
                { signal },
            ),
        listMessageEntries: (instance, input, signal) =>
            object.invoke<MessageListResult>(
                "listMessageEntries",
                { ...input, instance },
                { signal },
            ),
        queueContextMessage: (instance, input, signal) =>
            object.invoke<ContextMessageRecord>(
                "queueContextMessage",
                { ...input, instance },
                { signal },
            ),
        subscribe: async (instance, fromSeq) =>
            new InstanceEventStream<MessageEvent>(
                asInstanceName(instance),
                await object.subscribe({ input: { fromSeq, instance } }),
            ),
    };
}
