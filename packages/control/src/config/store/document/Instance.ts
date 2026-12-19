import {
    parseConfigInstanceDraft,
    type ConfigInstanceDraft,
    type ControlInstanceConfig,
    Input,
} from "@portable-devshell/shared";

import type { ConfigTomlDocument } from "../TomlCodec.js";
import { readVersionedTomlRecord } from "./Global.js";

export class ControlInstanceTomlDocument {
    decode(document: ConfigTomlDocument): ConfigInstanceDraft {
        const cleaned = readVersionedTomlRecord(document, 4);
        // Retire persisted v4 selectors (mcp.contextMode and legacy array extensions.model) on read
        // while preserving per-instance `[extensions.<id>]` toggle tables.
        const { extensions } = cleaned;
        if (
            typeof extensions === "object" &&
            extensions !== null &&
            !Array.isArray(extensions) &&
            Array.isArray((extensions as Record<string, unknown>).model)
        ) {
            const { model: _retiredModel, ...remainingExtensions } = extensions as Record<
                string,
                unknown
            >;
            if (Object.keys(remainingExtensions).length === 0) {
                delete cleaned.extensions;
            } else {
                cleaned.extensions = remainingExtensions;
            }
        }
        const { mcp } = cleaned;
        if (
            typeof mcp === "object" &&
            mcp !== null &&
            !Array.isArray(mcp) &&
            "contextMode" in mcp
        ) {
            const { contextMode: _retired, ...settings } = mcp;
            cleaned.mcp = settings;
        }
        return parseConfigInstanceDraft(cleaned);
    }

    encode(instance: ControlInstanceConfig): ConfigTomlDocument {
        return Input.compactDeep<ConfigTomlDocument>({
            version: 4,
            name: instance.name,
            id: instance.id,
            createdAt: instance.createdAt,
            description: instance.description,
            tags: instance.tags,
            enabled: instance.enabled,
            provider: instance.provider,
            reverseInviteReservation:
                instance.provider === "reverse" ? instance.reverseInviteReservation : undefined,
            container: instance.container,
            ssh: instance.ssh,
            dockerBinary: instance.dockerBinary,
            podmanBinary: instance.podmanBinary,
            env: instance.env,
            extensions: instance.extensions,
            alerts: instance.alerts,
            mcp: {
                auth: instance.mcp.auth.mode,
                enabled: instance.mcp.enabled,
                oauth2:
                    instance.mcp.auth.mode === "oauth2"
                        ? Input.compact(instance.mcp.auth.oauth2)
                        : undefined,
                path: instance.mcp.path,
                token: instance.mcp.auth.mode === "token" ? instance.mcp.auth.token : undefined,
            },
            logs: instance.logs,
            approvalPolicy: instance.approvalPolicy,
            tools: instance.tools,
            security: instance.security,
            workspace: instance.workspace,
        });
    }
}
