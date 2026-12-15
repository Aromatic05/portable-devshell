import type { CliParsedCommand } from "../../Parse.js";
import type { CliDispatchContext } from "../../Dispatch.js";
import { CliRenderError } from "../../../app/Failure.js";
import type { WorkspaceEnvRecord } from "@portable-devshell/shared";
import { renderInstanceList, renderInstanceSnapshot } from "./Render.js";
import {
    renderReverseDeviceCode,
    renderReverseInviteCreate,
    renderReverseInviteList,
    renderReverseInviteRevoke,
    renderReverseMigrationCancel,
    renderReverseMigrationStart,
    renderReverseMigrationStatus,
    renderReverseTokenRevocation,
    renderReverseTokenRotation,
} from "./Reverse.js";

export async function executeInstanceLifecycle(
    command: CliParsedCommand,
    context: CliDispatchContext,
): Promise<boolean> {
    switch (command.kind) {
        case "instance.list": {
            const instances = await context.clients.instance.listInstances();
            // The Control list is configuration only: its snapshots are
            // inactive placeholders. Get live state from each Instance.
            const live = await Promise.all(instances.map(async (instance) =>
                instance.enabled
                    ? {
                        ...instance,
                        snapshot: (await context.clients.runtime(instance.name).snapshot()).snapshot,
                    }
                    : instance,
            ));
            context.writeRecords(live, renderInstanceList(live));
            return true;
        }
        case "instance.cleanup.list":
            context.writeJson(await context.clients.instance.listCleanupDebts());
            return true;
        case "instance.cleanup.retry":
            context.writeJson(await context.clients.instance.retryCleanupDebt(command.instance));
            return true;
        case "instance.env.list": {
            const records = await context.clients.instance.listWorkspaceEnvs();
            context.writeRecords(records, renderWorkspaceEnvList(records));
            return true;
        }
        case "instance.env.show": {
            const target = await resolveEnvLookup(context, command.instance, command.workspace);
            const record = await context.clients.instance.getWorkspaceEnv(target);
            context.writeValue(
                record,
                record === null
                    ? `No workspace env found for ${target.instance}:${target.workspace}\n`
                    : renderWorkspaceEnvRecord(record),
            );
            return true;
        }
        case "instance.env.set": {
            const target = await resolveEnvLookup(context, command.instance, command.workspace);
            const record = await context.clients.instance.setWorkspaceEnv({
                ...target,
                ...(command.description === undefined
                    ? {}
                    : { description: command.description }),
                environments: command.environments,
            });
            context.writeValue(record, renderWorkspaceEnvRecord(record));
            return true;
        }
        case "instance.env.unset": {
            const target = await resolveEnvLookup(context, command.instance, command.workspace);
            const result = await context.clients.instance.unsetWorkspaceEnv({
                ...target,
                targetInstance: command.targetInstance,
            });
            context.writeValue(
                result,
                result.record === null
                    ? result.deleted
                        ? `Removed ${command.targetInstance} and deleted empty workspace env.\n`
                        : `No workspace env found for ${target.instance}:${target.workspace}\n`
                    : renderWorkspaceEnvRecord(result.record),
            );
            return true;
        }
        case "instance.env.delete": {
            const target = await resolveEnvLookup(context, command.instance, command.workspace);
            const result = await context.clients.instance.deleteWorkspaceEnv(target);
            context.writeValue(
                result,
                result.deleted
                    ? `Deleted workspace env ${result.key}\n`
                    : `No workspace env found for ${target.instance}:${target.workspace}\n`,
            );
            return true;
        }
        case "instance.env.validate": {
            const target = await resolveEnvLookup(context, command.instance, command.workspace);
            const result = await context.clients.instance.validateWorkspaceEnv(target);
            const lines = result.ok
                ? [`ok: ${result.record?.filePath ?? ""}`]
                : result.issues.map((issue) => `${issue.code}: ${issue.message}`);
            context.writeValue(result, `${lines.join("\n")}\n`);
            return true;
        }
        case "instance.delete":
            context.writeJson(
                await context.clients.instance.deleteInstance(command.instance),
            );
            return true;
        case "instance.enable":
            context.writeJson(
                await context.clients.instance.enableInstance(command.instance),
            );
            return true;
        case "instance.disable":
            context.writeJson(
                await context.clients.instance.disableInstance(command.instance),
            );
            return true;
        case "instance.deviceCode": {
            const result = await context.clients.reverse.createCode(
                command.instance,
            );
            context.writeValue(result, renderReverseDeviceCode(result));
            return true;
        }
        case "instance.rotateToken": {
            const result = await context.clients.reverse.rotateToken(
                command.instance,
            );
            context.writeValue(result, renderReverseTokenRotation(result));
            return true;
        }
        case "instance.revokeToken": {
            const result = await context.clients.reverse.revokeToken(
                command.instance,
            );
            context.writeValue(result, renderReverseTokenRevocation(result));
            return true;
        }
        case "instance.invite.list": {
            const result = await context.clients.reverse.listInvites();
            context.writeValue(result, renderReverseInviteList(result.invites));
            return true;
        }
        case "instance.invite.create": {
            const result = await context.clients.reverse.createInvite({
                ...(command.label === undefined ? {} : { label: command.label }),
                ...(command.maxUses === undefined
                    ? {}
                    : { maxUses: command.maxUses }),
                ...(command.ttlSeconds === undefined
                    ? {}
                    : { ttlSeconds: command.ttlSeconds }),
            });
            context.writeValue(result, renderReverseInviteCreate(result));
            return true;
        }
        case "instance.invite.revoke": {
            const result = await context.clients.reverse.revokeInvite(
                command.inviteId,
            );
            context.writeValue(result, renderReverseInviteRevoke(result));
            return true;
        }
        case "instance.migration.status": {
            const result = await context.clients.reverse.getMigrationStatus();
            context.writeValue(
                result,
                renderReverseMigrationStatus(result.migration),
            );
            return true;
        }
        case "instance.migration.start": {
            const result = await context.clients.reverse.startMigration({
                controllerUrl: command.controllerUrl,
                ...(command.spkiSha256 === undefined
                    ? {}
                    : { spkiSha256: command.spkiSha256 }),
            });
            context.writeValue(result, renderReverseMigrationStart(result));
            return true;
        }
        case "instance.migration.cancel": {
            const reverse = context.clients.reverse;
            // Bare cancel targets the migration observed when the command runs.
            // Scripts that already inspected status can pin the ID explicitly.
            const migrationId = command.migrationId ??
                (await reverse.getMigrationStatus()).migration?.migrationId;
            const result = migrationId === undefined
                ? { cancelled: false }
                : await reverse.cancelMigration(migrationId);
            context.writeValue(result, renderReverseMigrationCancel(result));
            return true;
        }
        case "instance.status": {
            const snapshot = (
                await context.clients.runtime(command.instance).snapshot()
            ).snapshot;
            context.writeValue(snapshot, renderInstanceSnapshot(snapshot));
            return true;
        }
        case "instance.start": {
            const snapshot = await context.clients.runtime(command.instance).start({
                    input: context.stdin,
                    output: context.stderr,
                });
            context.writeValue(snapshot, renderInstanceSnapshot(snapshot));
            return true;
        }
        case "instance.stop": {
            const snapshot = await context.clients.runtime(command.instance).stop();
            context.writeValue(snapshot, renderInstanceSnapshot(snapshot));
            return true;
        }
        default:
            return false;
    }
}

async function resolveEnvLookup(
    context: CliDispatchContext,
    explicitInstance?: string,
    explicitWorkspace?: string,
): Promise<{ instance: string; workspace: string }> {
    const workspace = explicitWorkspace ?? process.cwd();
    if (explicitInstance !== undefined) {
        return { instance: explicitInstance, workspace };
    }
    const instances = await context.clients.instance.listInstances();
    const enabled = instances.filter((item) => item.enabled);
    if (enabled.length === 1) {
        return { instance: enabled[0]!.name, workspace };
    }
    if (instances.length === 1) {
        return { instance: instances[0]!.name, workspace };
    }
    throw CliRenderError.usage(
        "Specify --instance <name> when multiple instances are configured.",
    );
}

function renderWorkspaceEnvList(records: readonly WorkspaceEnvRecord[]): string {
    if (records.length === 0) return "no workspace environments\n";
    return `${records
        .map((record) => {
            const desc =
                record.description === undefined
                    ? ""
                    : `\tdescription=${record.description}`;
            return `${record.instance}:${record.workspace}\ttargets=${record.environments.length}${desc}`;
        })
        .join("\n")}\n`;
}

function renderWorkspaceEnvRecord(record: WorkspaceEnvRecord): string {
    const lines = [
        `file: ${record.filePath}`,
        `entry: ${record.instance}  ${record.workspace}${record.description === undefined ? "" : `  (${record.description})`}`,
    ];
    for (const target of record.environments) {
        lines.push(
            `  -> ${target.instance}  ${target.workspace}${target.description === undefined ? "" : `  (${target.description})`}`,
        );
    }
    return `${lines.join("\n")}\n`;
}
