import { CliArgs } from "../Args.js";
import { CliRenderError } from "../../app/Failure.js";
import type { CliParsedCommand } from "../Parse.js";

export function parseContextMessageCommand(
    argv: readonly string[],
): CliParsedCommand {
    if (argv[0] === "messages") {
        if (argv.length !== 2 && argv.length !== 3)
            throw CliRenderError.usage(
                "context messages requires <instance> [ctxId]",
            );
        return {
            ...(argv[2] === undefined
                ? {}
                : { ctxId: CliArgs.required(argv[2], "ctxId is required") }),
            instance: CliArgs.required(argv[1], "instance name is required"),
            kind: "context.messages",
        };
    }
    if (argv[0] === "send") {
        if (argv.length !== 4)
            throw CliRenderError.usage(
                "context send requires <instance> <ctxId> <text>",
            );
        return {
            ctxId: CliArgs.required(argv[2], "ctxId is required"),
            instance: CliArgs.required(argv[1], "instance name is required"),
            kind: "context.send",
            text: CliArgs.required(argv[3], "text is required"),
        };
    }
    throw CliRenderError.usage("context message command is invalid");
}
import type { CliDispatchContext } from "../Dispatch.js";
export async function executeContextMessage(
    command: CliParsedCommand,
    context: CliDispatchContext,
): Promise<boolean> {
    switch (command.kind) {
        case "context.messages":
            context.writeJson(
                await context.clients.contextMessage.listContextMessages(
                    command.instance,
                    command.ctxId === undefined
                        ? undefined
                        : { ctxId: command.ctxId },
                ),
            );
            return true;
        case "context.send":
            context.writeJson(
                await context.clients.contextMessage.queueContextMessage(command.instance, {
                    ctxId: command.ctxId,
                    text: command.text,
                }),
            );
            return true;
        default:
            return false;
    }
}
