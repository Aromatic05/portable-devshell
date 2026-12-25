import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { CliParser } from "../../src/command/Parse.js";

function expectParses(cases: ReadonlyArray<[readonly string[], Record<string, unknown>]>): void {
    const parser = new CliParser();
    for (const [argv, expected] of cases) {
        assert.deepEqual(parser.parse([...argv]), expected);
    }
}

function expectRejects(
    cases: ReadonlyArray<readonly string[] | [readonly string[], RegExp]>,
): void {
    const parser = new CliParser();
    for (const entry of cases) {
        if (entry.length === 2 && Array.isArray(entry[0]) && entry[1] instanceof RegExp) {
            assert.throws(() => parser.parse([...entry[0]]), entry[1]);
        } else {
            assert.throws(() => parser.parse([...(entry as readonly string[])]));
        }
    }
}

test("CliParser parses Task 11 command fixture", async () => {
    const fixturePath = fileURLToPath(new URL("../cli-argv.json", import.meta.url));
    const fixture = JSON.parse(await readFile(fixturePath, "utf8")) as Array<{
        argv: string[];
        expected: Record<string, unknown>;
    }>;
    expectParses(fixture.map((entry) => [entry.argv, entry.expected]));
});

test("CliParser accepts explicit launch flags for start and restart", () => {
    expectParses([
        [["start", "--no-sandbox"], { kind: "control.start", noSandbox: true }],
        [["start", "--no-instances"], { kind: "control.start", noInstances: true }],
        [
            ["start", "--no-sandbox", "--no-instances"],
            { kind: "control.start", noInstances: true, noSandbox: true },
        ],
        [
            ["start", "--no-instances", "--no-sandbox"],
            { kind: "control.start", noInstances: true, noSandbox: true },
        ],
        [["restart", "--no-sandbox"], { kind: "control.restart", noSandbox: true }],
        [["start"], { kind: "control.start" }],
        [["restart"], { kind: "control.restart" }],
        [["status", "--memory"], { kind: "control.status", memory: true }],
    ]);
    expectRejects([
        ["start", "--no-instances", "--no-instances"],
        ["restart", "--no-instances"],
        ["stop", "--no-sandbox"],
    ]);
});

test("CliParser parses init as a built-in first-run command", () => {
    expectParses([
        [["init"], { kind: "init" }],
        [["init", "--help"], { kind: "help", topic: "init" }],
    ]);
});

test("CliParser parses migrate as a local built-in command", () => {
    expectParses([
        [["migrate"], { kind: "migrate" }],
        [["migrate", "--help"], { kind: "help" }],
    ]);
    expectRejects([["migrate", "extra"]]);
});

test("CliParser parses update with an optional release version", () => {
    expectParses([
        [["update"], { kind: "update" }],
        [["update", "latest"], { kind: "update" }],
        [["update", "0.7.7"], { kind: "update", version: "0.7.7" }],
        [["update", "v1.0.0"], { kind: "update", version: "v1.0.0" }],
        [["update", "v1.0.0-alpha.0"], { kind: "update", version: "v1.0.0-alpha.0" }],
        [["update", "1.0.0-alpha"], { kind: "update", version: "1.0.0-alpha" }],
        [["update", "--help"], { kind: "help" }],
    ]);
    expectRejects([
        ["update", "0.7"],
        ["update", "1.0.0-alpha.01"],
        ["update", "0.7.7", "extra"],
    ]);
});

test("CliParser parses key=value config set shorthand and optional terminal attach instance", () => {
    expectParses([
        [
            ["config", "control", "set", "defaultInstance=demo-local"],
            {
                input: {
                    kind: "control",
                    source: JSON.stringify({ defaultInstance: "demo-local" }),
                },
                kind: "config.update",
            },
        ],
        [
            ["config", "control", "patch", '{"defaultInstance":null}'],
            {
                input: { kind: "control", source: '{"defaultInstance":null}' },
                kind: "config.update",
            },
        ],
        [
            ["config", "mcp", "set", "enabled=true", "oauth2.approval=tui", "listenPort=17890"],
            {
                input: {
                    kind: "mcp",
                    source: JSON.stringify({
                        enabled: true,
                        oauth2: { approval: "tui" },
                        listenPort: 17890,
                    }),
                },
                kind: "config.update",
            },
        ],
        [
            ["config", "instance", "set", "local-pc", "mcp.enabled=false"],
            {
                input: {
                    instance: "local-pc",
                    kind: "instance",
                    source: JSON.stringify({ mcp: { enabled: false } }),
                },
                kind: "config.update",
            },
        ],
        [["terminal", "attach", "--takeover"], { kind: "terminal.attach", takeover: true }],
    ]);
    expectRejects([[["config", "mcp", "set", "not-a-pair"], /Expected key=value/u]]);
});

test("CliParser rejects invalid command shapes", () => {
    expectRejects([
        ["instance", "call", "demo-local", "bash_run", "{bad"],
        ["instance", "create", "demo-local"],
        ["instance", "logs", "demo-local", "--bad"],
        ["debug", "load", "worker:demo-local"],
        ["watch", "status"],
        ["Bad_Command"],
        ["instance", "unknown"],
    ]);
});

test("CliParser treats unknown top-level namespaces as cli.commands local ids", () => {
    expectParses([
        [
            ["agent", "start", "worker-a:/repo"],
            { args: ["start", "worker-a:/repo"], commandId: "agent", kind: "cli.command" },
        ],
        [["agent", "--help"], { args: ["--help"], commandId: "agent", kind: "cli.command" }],
        [["extension"], { kind: "extension.help" }],
        [["extension", "catalog"], { json: false, kind: "extension.catalog" }],
        [["extension", "catalog", "--json"], { json: true, kind: "extension.catalog" }],
        [["extension", "list"], { json: false, kind: "extension.list" }],
        [["extension", "list", "--json"], { json: true, kind: "extension.list" }],
        [
            ["extension", "install", "./example.dsext"],
            { kind: "extension.install", source: "./example.dsext" },
        ],
        [
            ["extension", "install", "web", "--version", "1.4.0", "--instance", "local"],
            { instance: "local", kind: "extension.install", source: "web", version: "1.4.0" },
        ],
        [
            ["extension", "update", "./example.dsext"],
            { kind: "extension.install", source: "./example.dsext" },
        ],
        [["extension", "update"], { kind: "extension.updateAll" }],
        [
            ["extension", "remove", "agent"],
            { extensionId: "agent", kind: "extension.remove", purge: false },
        ],
        [
            ["extension", "remove", "agent", "--purge"],
            { extensionId: "agent", kind: "extension.remove", purge: true },
        ],
        [
            ["extension", "remove", "agent", "--purge", "--yes"],
            { extensionId: "agent", kind: "extension.remove", purge: true, yes: true },
        ],
        [["extension", "inspect", "agent"], { extensionId: "agent", kind: "extension.inspect" }],
        [["extension", "enable", "agent"], { extensionId: "agent", kind: "extension.enable" }],
        [["extension", "disable", "agent"], { extensionId: "agent", kind: "extension.disable" }],
        [
            ["extension", "disable", "agent", "--cascade"],
            { cascade: true, extensionId: "agent", kind: "extension.disable" },
        ],
        [["extension", "reload", "agent"], { extensionId: "agent", kind: "extension.reload" }],
    ]);
    expectRejects([
        [["extension", "disable", "agent", "--unknown"], /Unknown extension disable option/u],
        [["extension", "remove", "agent", "--unknown"], /Unknown extension remove option/u],
    ]);
});

test("CliParser accepts trailing help consistently across command levels", () => {
    expectParses([
        [["status", "--help"], { kind: "help" }],
        [["instance", "status", "--help"], { command: "status", kind: "instance.help" }],
        [
            ["artifact", "share", "--help"],
            { args: ["share", "--help"], commandId: "artifact", kind: "cli.command" },
        ],
        [["config", "update", "--help"], { command: "update", kind: "help", topic: "config" }],
        [["debug", "load", "--help"], { command: "load", kind: "help", topic: "debug" }],
        [["approval", "approve", "-h"], { command: "approve", kind: "help", topic: "approval" }],
        [["extension", "--help"], { kind: "extension.help" }],
    ]);
});

test("CliParser preserves JSON sources for execution-time materialization", () => {
    expectParses([
        [
            ["config", "validate", "@draft.json"],
            { draftSource: "@draft.json", kind: "config.validate" },
        ],
        [
            ["config", "update", "-"],
            { input: { kind: "batch", source: "-" }, kind: "config.update" },
        ],
        [
            ["config", "instance", "patch", "demo", "@patch.json"],
            {
                input: { instance: "demo", kind: "instance", source: "@patch.json" },
                kind: "config.update",
            },
        ],
        [
            ["instance", "call", "demo", "/repo", "bash_run", "-"],
            {
                inputSource: "-",
                instance: "demo",
                kind: "instance.call",
                toolName: "bash_run",
                workspace: "/repo",
            },
        ],
        [
            ["approval", "approve", "demo", "approval-1", "--policy-patch", "@policy.json"],
            {
                approvalId: "approval-1",
                decision: "approve",
                instance: "demo",
                kind: "approval.decide",
                policyPatchSource: "@policy.json",
            },
        ],
    ]);
});

test("CliParser accepts standard version flags", () => {
    expectParses([
        [["--version"], { kind: "version" }],
        [["-V"], { kind: "version" }],
    ]);
    expectRejects([["--version", "extra"]]);
});

test("CliParser parses protected debug patch lifecycle commands", () => {
    expectParses([
        [["debug", "targets"], { kind: "debug.targets" }],
        [["debug", "list"], { kind: "debug.list" }],
        [
            ["debug", "load", "worker:demo-local", "./probe.js", "--ctx", "ctx-own"],
            {
                ctxId: "ctx-own",
                file: "./probe.js",
                kind: "debug.load",
                target: "worker:demo-local",
            },
        ],
        [
            [
                "debug",
                "load",
                "worker:demo-local",
                "./probe.js",
                "--ctx",
                "ctx-own",
                "--tool",
                "bash_run",
            ],
            {
                ctxId: "ctx-own",
                file: "./probe.js",
                kind: "debug.load",
                target: "worker:demo-local",
                toolName: "bash_run",
            },
        ],
        [["debug", "release", "debug-1"], { kind: "debug.release", patchId: "debug-1" }],
        [["debug", "unload", "debug-1"], { kind: "debug.unload", patchId: "debug-1" }],
    ]);
    expectRejects([["debug", "load", "worker:demo-local", "./probe.js"]]);
});

test("CliParser routes artifact through the native Extension command pipeline", () => {
    expectParses([
        [
            ["artifact", "transfer", "status", "transfer-1"],
            {
                args: ["transfer", "status", "transfer-1"],
                commandId: "artifact",
                kind: "cli.command",
            },
        ],
    ]);
});

test("CliParser parses instance env subcommands", () => {
    expectParses([
        [["instance", "env", "list"], { kind: "instance.env.list" }],
        [
            ["instance", "env", "show", "--instance", "demo-local", "--workspace", "/repo"],
            { instance: "demo-local", kind: "instance.env.show", workspace: "/repo" },
        ],
        [
            [
                "instance",
                "env",
                "set",
                "reverse-mac=/Users/yiming/repo",
                "--instance",
                "demo-local",
                "--workspace",
                "/home/user/repo",
                "--description",
                "Linux dev host",
                "--target-description",
                "reverse-mac=macOS test host",
            ],
            {
                description: "Linux dev host",
                environments: [
                    {
                        description: "macOS test host",
                        instance: "reverse-mac",
                        workspace: "/Users/yiming/repo",
                    },
                ],
                instance: "demo-local",
                kind: "instance.env.set",
                workspace: "/home/user/repo",
            },
        ],
        [
            ["instance", "env", "unset", "reverse-mac", "--instance", "demo-local"],
            { instance: "demo-local", kind: "instance.env.unset", targetInstance: "reverse-mac" },
        ],
        [
            ["instance", "env", "delete", "--workspace", "/repo"],
            { kind: "instance.env.delete", workspace: "/repo" },
        ],
        [
            ["instance", "env", "validate", "--instance", "demo-local", "--workspace", "/repo"],
            { instance: "demo-local", kind: "instance.env.validate", workspace: "/repo" },
        ],
    ]);
    expectRejects([
        [
            [
                "instance",
                "env",
                "set",
                "--description",
                "primary",
                "--target-description",
                "reverse-mac=macOS build",
            ],
            /--target-description reverse-mac=\.\.\. must match/u,
        ],
    ]);
});

test("CliParser parses instance invite and migration subcommands", () => {
    expectParses([
        [["instance", "invite", "list"], { kind: "instance.invite.list" }],
        [["instance", "invite", "create"], { kind: "instance.invite.create" }],
        [
            [
                "instance",
                "invite",
                "create",
                "--label",
                "Build Fleet",
                "--max-uses",
                "5",
                "--ttl",
                "3600",
            ],
            { kind: "instance.invite.create", label: "Build Fleet", maxUses: 5, ttlSeconds: 3600 },
        ],
        [
            [
                "instance",
                "invite",
                "create",
                "--label=CI Runners",
                "--max-uses=100",
                "--expires-in=7200",
            ],
            { kind: "instance.invite.create", label: "CI Runners", maxUses: 100, ttlSeconds: 7200 },
        ],
        [
            ["instance", "invite", "create", "--expires-in", "60"],
            { kind: "instance.invite.create", ttlSeconds: 60 },
        ],
        [
            ["instance", "invite", "revoke", "inv-uuid-123"],
            { inviteId: "inv-uuid-123", kind: "instance.invite.revoke" },
        ],
        [["instance", "migration", "status"], { kind: "instance.migration.status" }],
        [
            ["instance", "migration", "start", "https://new.controller.example"],
            { controllerUrl: "https://new.controller.example", kind: "instance.migration.start" },
        ],
        [
            [
                "instance",
                "migration",
                "start",
                "https://new.controller.example",
                "--spki-sha256",
                "abc123pin",
            ],
            {
                controllerUrl: "https://new.controller.example",
                kind: "instance.migration.start",
                spkiSha256: "abc123pin",
            },
        ],
        [
            [
                "instance",
                "migration",
                "start",
                "--spki-sha256=pin-xyz",
                "https://new.controller.example",
            ],
            {
                controllerUrl: "https://new.controller.example",
                kind: "instance.migration.start",
                spkiSha256: "pin-xyz",
            },
        ],
        [["instance", "migration", "cancel"], { kind: "instance.migration.cancel" }],
        [["instance", "invite", "--help"], { command: "invite", kind: "instance.help" }],
        [["instance", "invite", "help"], { command: "invite", kind: "instance.help" }],
        [
            ["instance", "invite", "create", "--help"],
            { command: "invite create", kind: "instance.help" },
        ],
        [["instance", "migration", "--help"], { command: "migration", kind: "instance.help" }],
        [["instance", "migration", "help"], { command: "migration", kind: "instance.help" }],
        [
            ["instance", "migration", "start", "-h"],
            { command: "migration start", kind: "instance.help" },
        ],
    ]);
});

test("CliParser rejects invalid instance invite and migration arguments", () => {
    expectRejects([
        ["instance", "invite"],
        ["instance", "invite", "unknown"],
        ["instance", "invite", "list", "extra"],
        ["instance", "invite", "list", "--unknown"],
        ["instance", "invite", "create", "--label"],
        ["instance", "invite", "create", "--label", "   "],
        ["instance", "invite", "create", "--label="],
        ["instance", "invite", "create", "--max-uses"],
        ["instance", "invite", "create", "--max-uses", "0"],
        ["instance", "invite", "create", "--max-uses", "101"],
        ["instance", "invite", "create", "--max-uses", "1.5"],
        ["instance", "invite", "create", "--max-uses", "abc"],
        ["instance", "invite", "create", "--ttl"],
        ["instance", "invite", "create", "--ttl", "0"],
        ["instance", "invite", "create", "--ttl", "-10"],
        ["instance", "invite", "create", "--expires-in", "1.5"],
        ["instance", "invite", "create", "--unknown"],
        ["instance", "invite", "create", "positional"],
        ["instance", "invite", "revoke"],
        ["instance", "invite", "revoke", "   "],
        ["instance", "invite", "revoke", "inv-1", "extra"],
        ["instance", "invite", "revoke", "--unknown"],
        ["instance", "migration"],
        ["instance", "migration", "unknown"],
        ["instance", "migration", "status", "extra"],
        ["instance", "migration", "status", "--unknown"],
        ["instance", "migration", "cancel", "extra"],
        ["instance", "migration", "cancel", "--unknown"],
        ["instance", "migration", "start"],
        ["instance", "migration", "start", "   "],
        ["instance", "migration", "start", "https://new.example", "extra"],
        ["instance", "migration", "start", "https://new.example", "--spki-sha256"],
        ["instance", "migration", "start", "https://new.example", "--spki-sha256", "   "],
        ["instance", "migration", "start", "https://new.example", "--spki-sha256="],
        ["instance", "migration", "start", "https://new.example", "--unknown"],
    ]);
});

test("CliParser supports @<instance> prefix shorthand and enforces canonical names, help, and conflict rules", () => {
    const parser = new CliParser();
    assert.deepEqual(
        parser.parse([
            "@aromatic-server",
            "code",
            'await devshell.bash.run({ command: "uname -a" })',
        ]),
        parser.parse([
            "code",
            "-i",
            "aromatic-server",
            'await devshell.bash.run({ command: "uname -a" })',
        ]),
    );
    expectParses([
        [
            ["@aromatic-server", "code", "--dts"],
            { instance: "aromatic-server", kind: "code.describe" },
        ],
        [["@aromatic-server", "code", "--help"], { kind: "help", topic: "code" }],
        [
            ["@aromatic-server", "doctor", "--quick"],
            { fix: false, instance: "aromatic-server", kind: "doctor", quick: true, strict: false },
        ],
        [
            ["@aromatic-server", "extension", "install", "browser"],
            { instance: "aromatic-server", kind: "extension.install", source: "browser" },
        ],
        [
            ["@aromatic-server", "instance", "env", "show"],
            { instance: "aromatic-server", kind: "instance.env.show" },
        ],
        [["approval", "list"], { kind: "approval.list" }],
        [
            ["@aromatic-server", "approval", "list"],
            { instance: "aromatic-server", kind: "approval.list" },
        ],
        [
            ["@aromatic-server", "approval", "show", "appr-1"],
            { approvalId: "appr-1", instance: "aromatic-server", kind: "approval.show" },
        ],
        [
            ["@aromatic-server", "approval", "approve", "appr-1", "--remember"],
            {
                approvalId: "appr-1",
                decision: "approve",
                instance: "aromatic-server",
                kind: "approval.decide",
                remember: true,
            },
        ],
        [
            ["@aromatic-server", "tool", "calls", "--limit", "10"],
            { instance: "aromatic-server", kind: "tool.calls", limit: 10 },
        ],
        [
            ["@aromatic-server", "terminal", "list", "--all"],
            { all: true, instance: "aromatic-server", kind: "terminal.list" },
        ],
        [
            ["@aromatic-server", "terminal", "attach", "dev-shell", "--takeover"],
            {
                instance: "aromatic-server",
                kind: "terminal.attach",
                takeover: true,
                target: "dev-shell",
            },
        ],
        [
            ["@aromatic-server", "instance", "status"],
            { instance: "aromatic-server", kind: "instance.status" },
        ],
        [
            ["@aromatic-server", "instance", "logs", "-f"],
            { follow: true, instance: "aromatic-server", kind: "instance.logs" },
        ],
        [
            ["@aromatic-server", "instance", "cleanup", "retry"],
            { instance: "aromatic-server", kind: "instance.cleanup.retry" },
        ],
        [
            ["config", "validate", "@draft.json"],
            { draftSource: "@draft.json", kind: "config.validate" },
        ],
    ]);
    expectRejects([
        [["@"], /Invalid instance prefix/u],
        [["@singleword", "code", "1"], /Invalid instance prefix/u],
        [["@bad/name", "code", "1"], /Invalid instance prefix/u],
        [["@bad_name", "code", "1"], /Invalid instance prefix/u],
        [["@aromatic-server"], /Usage: devshell @<instance> <command\.\.\.>/u],
        [["code", "-i", "alpha-1", "-i", "beta-2", "1"], /--instance may only be specified once/u],
        [
            ["@aromatic-server", "code", "-i", "other-box", "1"],
            /Cannot combine @<instance> prefix with -i\/--instance/u,
        ],
        [
            ["@aromatic-server", "web", "runtime", "list", "-iother-box"],
            /Cannot combine @<instance> prefix with -i\/--instance/u,
        ],
        [
            ["@aromatic-server", "approval", "list", "other-box"],
            /Cannot combine @<instance> prefix with -i\/--instance/u,
        ],
        [["@aromatic-server", "instance", "status", "other-box"], /status requires <instance>/u],
        [
            ["@aromatic-server", "instance", "list"],
            /Cannot use @aromatic-server prefix with this command/u,
        ],
        [["@aromatic-server", "start"], /Cannot use @aromatic-server prefix with this command/u],
        [
            ["@aromatic-server", "start", "--help"],
            /Cannot use @aromatic-server prefix with this command/u,
        ],
        [["@aromatic-server", "help"], /Cannot use @aromatic-server prefix with this command/u],
        [["@aromatic-server", "--help"], /Cannot use @aromatic-server prefix with this command/u],
    ]);
});
