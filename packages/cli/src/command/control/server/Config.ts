import type { ConfigBatchUpdateRequest, ConfigDraft, ConfigView } from "@portable-devshell/shared";
import type { CliParsedCommand } from "../../Parse.js";
import type { CliDispatchContext } from "../../Dispatch.js";

export async function executeConfigCommand(
    command: CliParsedCommand,
    context: CliDispatchContext,
): Promise<boolean> {
    switch (command.kind) {
        case "config.get": {
            const result = await context.clients.config.get();
            context.writeValue(result, renderConfigView(result));
            return true;
        }
        case "config.validate": {
            const result = await context.clients.config.validate(
                (await context.readJson(command.draftSource, "config draft")) as ConfigDraft,
            );
            context.writeValue(result, renderConfigView(result, "Config valid."));
            return true;
        }
        case "config.update": {
            const input = command.input;
            const request =
                input.kind === "batch"
                    ? ((await context.readJson(
                          input.source,
                          "config update",
                      )) as ConfigBatchUpdateRequest)
                    : input.kind === "instance"
                      ? ({
                            instance: {
                                instanceName: input.instance,
                                patch: await context.readJson(
                                    input.source,
                                    "instance config patch",
                                ),
                            },
                        } as ConfigBatchUpdateRequest)
                      : ({
                            [input.kind]: await context.readJson(
                                input.source,
                                `${input.kind} config patch`,
                            ),
                        } as ConfigBatchUpdateRequest);
            const result = await context.clients.config.update(request);
            context.writeValue(result, renderConfigView(result, "Config updated."));
            return true;
        }
        default:
            return false;
    }
}

function joinParts(parts: readonly (false | string | undefined)[]): string {
    return parts.filter((part): part is string => typeof part === "string").join(", ");
}

function renderConfigView(view: Partial<ConfigView> | undefined, heading?: string): string {
    const sections: ReadonlyArray<readonly [string, string | undefined]> = [
        [
            "control",
            view?.control &&
                joinParts([
                    `logLevel=${view.control.logLevel}`,
                    view.control.defaultInstance &&
                        `defaultInstance=${view.control.defaultInstance}`,
                    view.control.artifactDirectTransfer && "artifactDirectTransfer=true",
                ]),
        ],
        [
            "mcp",
            view?.mcp &&
                joinParts([
                    view.mcp.enabled ? "enabled" : "disabled",
                    `${view.mcp.listenHost}:${view.mcp.listenPort}`,
                    `oauth2=${view.mcp.oauth2?.approval ?? "-"}`,
                    view.mcp.publicBaseUrl && `public=${view.mcp.publicBaseUrl}`,
                ]),
        ],
        [
            "web",
            view?.web &&
                joinParts([
                    view.web.enabled ? "enabled" : "disabled",
                    `${view.web.listenHost}:${view.web.listenPort}`,
                    `auth=${view.web.auth}`,
                    view.web.publicBaseUrl && `public=${view.web.publicBaseUrl}`,
                ]),
        ],
        [
            "network",
            view?.network &&
                joinParts([
                    `mode=${view.network.mode}`,
                    `direct=${view.network.direct}`,
                    view.network.listenHost !== undefined &&
                        view.network.listenPort !== undefined &&
                        `${view.network.listenHost}:${view.network.listenPort}`,
                ]),
        ],
    ];
    const lines = [
        ...(heading === undefined ? [] : [heading]),
        ...sections.flatMap(([k, v]) => (v === undefined ? [] : [`${k}: ${v}`])),
        ...(Array.isArray(view?.instances)
            ? [
                  `instances (${view.instances.length}):`,
                  ...view.instances.map(
                      (i) =>
                          `  ${i.name} (${i.provider}, ${i.enabled ? "enabled" : "disabled"}, mcp=${i.mcp?.enabled ? "on" : "off"})`,
                  ),
              ]
            : []),
        ...(view?.restartControlRequired === true
            ? ["restartControlRequired: true (run `devshell restart`)"]
            : []),
        ...(view?.cleanupWarnings ?? []).map((warning) => `warning: ${warning}`),
    ];
    return `${(lines.length === 0 ? ["ok"] : lines).join("\n")}\n`;
}
