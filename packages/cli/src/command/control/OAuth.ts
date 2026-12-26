import { CliArgs } from "../Args.js";
import {
    generateOAuth2ApprovalToken,
    type AuthStatus,
    type ConfigView,
    type OAuthApprovalRequest,
} from "@portable-devshell/shared";

import { CliRenderError } from "../../app/Failure.js";
import type { CliParsedCommand } from "../Parse.js";
import { renderCliTopicUsage } from "../Usage.js";

export function parseOAuthCommand(argv: readonly string[]): CliParsedCommand {
    switch (argv[0]) {
        case "help":
        case "--help":
        case "-h":
            return CliArgs.expectNoExtra(argv, { kind: "help", topic: "oauth" });
        case "status":
            return CliArgs.expectNoExtra(argv, { kind: "oauth.status" });
        case "list":
            return CliArgs.expectNoExtra(argv, { kind: "oauth.list" });
        case "approval":
            return parseOAuthApprovalCommand(argv.slice(1));
        case "approve":
        case "deny":
            if (argv.length !== 2)
                throw CliRenderError.usage(`oauth ${argv[0]} requires <approvalId>`);
            return {
                approvalId: CliArgs.required(argv[1], "approvalId is required"),
                decision: argv[0],
                kind: "oauth.decide",
            };
        default:
            throw CliRenderError.usage(
                `${`Unknown oauth command: ${argv[0] ?? ""}`.trim()}\n\n${renderCliTopicUsage("oauth")}`,
            );
    }
}
function parseOAuthApprovalCommand(argv: readonly string[]): CliParsedCommand {
    switch (argv[0]) {
        case undefined:
        case "status":
            return expectNoExtraOrEmpty(argv, { kind: "oauth.approval.status" });
        case "tui":
            return CliArgs.expectNoExtra(argv, { kind: "oauth.approval.tui" });
        case "token":
            return CliArgs.expectNoExtra(argv, { kind: "oauth.approval.token" });
        case "rotate":
            return CliArgs.expectNoExtra(argv, { kind: "oauth.approval.rotate" });
        default:
            throw CliRenderError.usage(
                `${`Unknown oauth approval command: ${argv[0] ?? ""}`.trim()}\n\n${renderCliTopicUsage("oauth")}`,
            );
    }
}

function expectNoExtraOrEmpty<T extends CliParsedCommand>(argv: readonly string[], value: T): T {
    if (argv.length > 1) throw CliRenderError.usage(`Unexpected arguments for ${argv[0]}`);
    return value;
}

import type { CliDispatchContext } from "../Dispatch.js";
export async function executeOAuthCommand(
    command: CliParsedCommand,
    context: CliDispatchContext,
): Promise<boolean> {
    switch (command.kind) {
        case "oauth.status": {
            const status = await context.clients.mcp.status();
            context.writeValue(status, renderOAuthStatus(status));
            return true;
        }
        case "oauth.list": {
            const approvals = await context.clients.mcp.listApprovals();
            context.writeRecords(approvals, renderOAuthApprovalList(approvals));
            return true;
        }
        case "oauth.approval.status":
            return await showApprovalStatus(context);
        case "oauth.approval.tui":
            await context.clients.config.update({
                mcp: { oauth2: { approval: "tui" } },
            });
            context.writeValue(
                { mode: "tui", tokenConfigured: false },
                "OAuth2 approval mode: tui\n",
            );
            return true;
        case "oauth.approval.token":
            return await enableTokenApproval(context, false);
        case "oauth.approval.rotate":
            return await enableTokenApproval(context, true);
        case "oauth.decide": {
            const result = await context.clients.mcp.decideApproval(
                command.approvalId,
                command.decision,
            );
            context.writeValue(result, renderOAuthApprovalDetail(result));
            return true;
        }
        default:
            return false;
    }
}

function renderKv(pairs: ReadonlyArray<readonly [string, boolean | string | undefined]>): string {
    return `${pairs.flatMap(([k, v]) => (v === undefined ? [] : [`${k}: ${v}`])).join("\n")}\n`;
}

function renderOAuthStatus(s: AuthStatus): string {
    return renderKv([
        ["running", s.running],
        ["oauthReady", s.oauthReady],
        ["authMode", s.authMode],
        ["publicBaseUrl", s.publicBaseUrl],
        ["reason", s.reason],
    ]);
}

function renderOAuthApprovalList(approvals: readonly OAuthApprovalRequest[]): string {
    return approvals.length === 0
        ? "no oauth approvals\n"
        : `${approvals
              .map((a) =>
                  [
                      a.approvalId,
                      a.status ?? "-",
                      a.kind ?? "-",
                      a.clientName ?? a.clientId ?? "-",
                      a.expiresAt ?? "",
                  ]
                      .join("\t")
                      .trimEnd(),
              )
              .join("\n")}\n`;
}

function renderOAuthApprovalDetail(a: OAuthApprovalRequest): string {
    return renderKv([
        ["approvalId", a.approvalId],
        ["status", a.status],
        ["kind", a.kind],
        ["client", a.clientName ?? a.clientId],
        ["decidedBy", a.decidedBy],
        ["decidedAt", a.decidedAt],
    ]);
}

async function showApprovalStatus(context: CliDispatchContext): Promise<true> {
    const config = (await context.clients.config.get()) as unknown as ConfigView;
    const mode = config.mcp.oauth2.approval;
    const tokenConfigured = mode === "token" && typeof config.mcp.oauth2.token === "string";
    context.writeValue(
        { mode, tokenConfigured },
        `OAuth2 approval mode: ${mode}\nToken: ${tokenConfigured ? "configured" : "not configured"}\n`,
    );
    return true;
}

async function enableTokenApproval(context: CliDispatchContext, rotate: boolean): Promise<true> {
    const config = (await context.clients.config.get()) as unknown as ConfigView;
    const alreadyConfigured =
        config.mcp.oauth2.approval === "token" && typeof config.mcp.oauth2.token === "string";
    if (alreadyConfigured && !rotate) {
        context.writeValue(
            { mode: "token", tokenConfigured: true },
            "OAuth2 approval mode: token\nToken: configured\n",
        );
        return true;
    }
    const token = generateOAuth2ApprovalToken();
    await context.clients.config.update({
        mcp: { oauth2: { approval: "token", token } },
    });
    context.writeValue(
        { mode: "token", token, tokenConfigured: true },
        `OAuth2 approval mode: token\nApproval token: ${token}\nSave this token now; it will be masked in later config reads.\n`,
    );
    return true;
}
