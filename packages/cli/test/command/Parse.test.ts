import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { CliParser } from "../../src/command/Parse.js";

test("CliParser parses Task 11 command fixture", async () => {
    const fixturePath = fileURLToPath(
        new URL("../cli-argv.json", import.meta.url),
    );
    const fixture = JSON.parse(await readFile(fixturePath, "utf8")) as Array<{
        argv: string[];
        expected: Record<string, unknown>;
    }>;
    const parser = new CliParser();

    for (const entry of fixture) {
        assert.deepEqual(parser.parse(entry.argv), entry.expected);
    }
});

test("CliParser accepts explicit launch flags for start and restart", () => {
    const parser = new CliParser();
    assert.deepEqual(parser.parse(["start", "--no-sandbox"]), { kind: "control.start", noSandbox: true });
    assert.deepEqual(parser.parse(["start", "--no-instances"]), { kind: "control.start", noInstances: true });
    assert.deepEqual(parser.parse(["start", "--no-sandbox", "--no-instances"]), {
        kind: "control.start",
        noInstances: true,
        noSandbox: true,
    });
    assert.deepEqual(parser.parse(["start", "--no-instances", "--no-sandbox"]), {
        kind: "control.start",
        noInstances: true,
        noSandbox: true,
    });
    assert.deepEqual(parser.parse(["restart", "--no-sandbox"]), { kind: "control.restart", noSandbox: true });
    assert.deepEqual(parser.parse(["start"]), { kind: "control.start" });
    assert.deepEqual(parser.parse(["restart"]), { kind: "control.restart" });
    assert.deepEqual(parser.parse(["status", "--memory"]), { kind: "control.status", memory: true });
    assert.throws(() => parser.parse(["start", "--no-instances", "--no-instances"]));
    assert.throws(() => parser.parse(["restart", "--no-instances"]));
    assert.throws(() => parser.parse(["stop", "--no-sandbox"]));
});

test("CliParser parses init as a built-in first-run command", () => {
    const parser = new CliParser();
    assert.deepEqual(parser.parse(["init"]), { kind: "init" });
    assert.deepEqual(parser.parse(["init", "--help"]), {
        kind: "help",
        topic: "init",
    });
});

test("CliParser parses migrate as a local built-in command", () => {
    const parser = new CliParser();
    assert.deepEqual(parser.parse(["migrate"]), { kind: "migrate" });
    assert.deepEqual(parser.parse(["migrate", "--help"]), { kind: "help" });
    assert.throws(() => parser.parse(["migrate", "extra"]));
});

test("CliParser parses update with an optional release version", () => {
    const parser = new CliParser();
    assert.deepEqual(parser.parse(["update"]), { kind: "update" });
    assert.deepEqual(parser.parse(["update", "latest"]), { kind: "update" });
    assert.deepEqual(parser.parse(["update", "0.7.7"]), {
        kind: "update",
        version: "0.7.7",
    });
    assert.deepEqual(parser.parse(["update", "v1.0.0"]), {
        kind: "update",
        version: "v1.0.0",
    });
    assert.deepEqual(parser.parse(["update", "v1.0.0-alpha.0"]), {
        kind: "update",
        version: "v1.0.0-alpha.0",
    });
    assert.deepEqual(parser.parse(["update", "1.0.0-alpha"]), {
        kind: "update",
        version: "1.0.0-alpha",
    });
    assert.deepEqual(parser.parse(["update", "--help"]), { kind: "help" });
    assert.throws(() => parser.parse(["update", "0.7"]));
    assert.throws(() => parser.parse(["update", "1.0.0-alpha.01"]));
    assert.throws(() => parser.parse(["update", "0.7.7", "extra"]));
});

test("CliParser parses key=value config set shorthand and optional terminal attach instance", () => {
    const parser = new CliParser();
    assert.deepEqual(
        parser.parse([
            "config",
            "control",
            "set",
            "defaultInstance=demo-local",
        ]),
        {
            input: {
                kind: "control",
                source: JSON.stringify({
                    defaultInstance: "demo-local",
                }),
            },
            kind: "config.update",
        },
    );
    assert.deepEqual(
        parser.parse([
            "config",
            "control",
            "patch",
            '{"defaultInstance":null}',
        ]),
        {
            input: {
                kind: "control",
                source: '{"defaultInstance":null}',
            },
            kind: "config.update",
        },
    );
    assert.deepEqual(
        parser.parse([
            "config",
            "mcp",
            "set",
            "enabled=true",
            "oauth2.approval=tui",
            "listenPort=17890",
        ]),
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
    );
    assert.deepEqual(
        parser.parse([
            "config",
            "instance",
            "set",
            "local-pc",
            "mcp.enabled=false",
        ]),
        {
            input: {
                instance: "local-pc",
                kind: "instance",
                source: JSON.stringify({ mcp: { enabled: false } }),
            },
            kind: "config.update",
        },
    );
    assert.throws(
        () => parser.parse(["config", "mcp", "set", "not-a-pair"]),
        /Expected key=value/u,
    );
    assert.deepEqual(parser.parse(["terminal", "attach", "--takeover"]), {
        kind: "terminal.attach",
        takeover: true,
    });
});

test("CliParser rejects invalid command shapes", () => {
    const parser = new CliParser();

    assert.throws(() =>
        parser.parse(["instance", "call", "demo-local", "bash_run", "{bad"]),
    );
    assert.throws(() => parser.parse(["instance", "create", "demo-local"]));
    assert.throws(() =>
        parser.parse(["instance", "logs", "demo-local", "--bad"]),
    );
    assert.throws(() => parser.parse(["debug", "load", "worker:demo-local"]));
    assert.throws(() => parser.parse(["watch", "status"]));
    assert.throws(() => parser.parse(["Bad_Command"]));
    assert.throws(() => parser.parse(["instance", "unknown"]));
});

test("CliParser treats unknown top-level namespaces as cli.commands local ids", () => {
    const parser = new CliParser();

    assert.deepEqual(parser.parse(["agent", "start", "worker-a:/repo"]), {
        args: ["start", "worker-a:/repo"],
        commandId: "agent",
        kind: "cli.command",
    });
    assert.deepEqual(parser.parse(["agent", "--help"]), {
        args: ["--help"],
        commandId: "agent",
        kind: "cli.command",
    });
    assert.deepEqual(parser.parse(["extension"]), { kind: "extension.help" });
    assert.deepEqual(parser.parse(["extension", "catalog"]), {
        json: false,
        kind: "extension.catalog",
    });
    assert.deepEqual(parser.parse(["extension", "catalog", "--json"]), {
        json: true,
        kind: "extension.catalog",
    });
    assert.deepEqual(parser.parse(["extension", "list"]), {
        json: false,
        kind: "extension.list",
    });
    assert.deepEqual(parser.parse(["extension", "list", "--json"]), {
        json: true,
        kind: "extension.list",
    });
    assert.deepEqual(
        parser.parse(["extension", "install", "./example.dsext"]),
        {
            kind: "extension.install",
            source: "./example.dsext",
        },
    );
    assert.deepEqual(
        parser.parse([
            "extension",
            "install",
            "web",
            "--version",
            "1.4.0",
            "--instance",
            "local",
        ]),
        {
            instance: "local",
            kind: "extension.install",
            source: "web",
            version: "1.4.0",
        },
    );
    assert.deepEqual(parser.parse(["extension", "update", "./example.dsext"]), {
        kind: "extension.install",
        source: "./example.dsext",
    });
    assert.deepEqual(parser.parse(["extension", "update"]), {
        kind: "extension.updateAll",
    });
    assert.deepEqual(parser.parse(["extension", "remove", "agent"]), {
        extensionId: "agent",
        kind: "extension.remove",
        purge: false,
    });
    assert.deepEqual(
        parser.parse(["extension", "remove", "agent", "--purge"]),
        {
            extensionId: "agent",
            kind: "extension.remove",
            purge: true,
        },
    );
    assert.deepEqual(
        parser.parse(["extension", "remove", "agent", "--purge", "--yes"]),
        {
            extensionId: "agent",
            kind: "extension.remove",
            purge: true,
            yes: true,
        },
    );
    assert.deepEqual(parser.parse(["extension", "inspect", "agent"]), {
        extensionId: "agent",
        kind: "extension.inspect",
    });
    assert.deepEqual(parser.parse(["extension", "enable", "agent"]), {
        extensionId: "agent",
        kind: "extension.enable",
    });
    assert.deepEqual(parser.parse(["extension", "disable", "agent"]), {
        extensionId: "agent",
        kind: "extension.disable",
    });
    assert.deepEqual(
        parser.parse(["extension", "disable", "agent", "--cascade"]),
        {
            cascade: true,
            extensionId: "agent",
            kind: "extension.disable",
        },
    );
    assert.throws(
        () => parser.parse(["extension", "disable", "agent", "--unknown"]),
        /Unknown extension disable option/u,
    );
    assert.deepEqual(parser.parse(["extension", "reload", "agent"]), {
        extensionId: "agent",
        kind: "extension.reload",
    });
    assert.throws(
        () => parser.parse(["extension", "remove", "agent", "--unknown"]),
        /Unknown extension remove option/u,
    );
});

test("CliParser accepts trailing help consistently across command levels", () => {
    const parser = new CliParser();

    assert.deepEqual(parser.parse(["status", "--help"]), { kind: "help" });
    assert.deepEqual(parser.parse(["instance", "status", "--help"]), {
        command: "status",
        kind: "instance.help",
    });
    assert.deepEqual(parser.parse(["artifact", "share", "--help"]), {
        args: ["share", "--help"],
        commandId: "artifact",
        kind: "cli.command",
    });
    assert.deepEqual(parser.parse(["config", "update", "--help"]), {
        command: "update",
        kind: "help",
        topic: "config",
    });
    assert.deepEqual(parser.parse(["debug", "load", "--help"]), {
        command: "load",
        kind: "help",
        topic: "debug",
    });
    assert.deepEqual(parser.parse(["approval", "approve", "-h"]), {
        command: "approve",
        kind: "help",
        topic: "approval",
    });
    assert.deepEqual(parser.parse(["extension", "--help"]), {
        kind: "extension.help",
    });
});

test("CliParser preserves JSON sources for execution-time materialization", () => {
    const parser = new CliParser();

    assert.deepEqual(parser.parse(["config", "validate", "@draft.json"]), {
        draftSource: "@draft.json",
        kind: "config.validate",
    });
    assert.deepEqual(parser.parse(["config", "update", "-"]), {
        input: { kind: "batch", source: "-" },
        kind: "config.update",
    });
    assert.deepEqual(
        parser.parse(["config", "instance", "patch", "demo", "@patch.json"]),
        {
            input: {
                instance: "demo",
                kind: "instance",
                source: "@patch.json",
            },
            kind: "config.update",
        },
    );
    assert.deepEqual(
        parser.parse(["instance", "call", "demo", "/repo", "bash_run", "-"]),
        {
            inputSource: "-",
            instance: "demo",
            kind: "instance.call",
            toolName: "bash_run",
            workspace: "/repo",
        },
    );
    assert.deepEqual(
        parser.parse([
            "approval",
            "approve",
            "demo",
            "approval-1",
            "--policy-patch",
            "@policy.json",
        ]),
        {
            approvalId: "approval-1",
            decision: "approve",
            instance: "demo",
            kind: "approval.decide",
            policyPatchSource: "@policy.json",
        },
    );
});

test("CliParser accepts standard version flags", () => {
    const parser = new CliParser();

    assert.deepEqual(parser.parse(["--version"]), { kind: "version" });
    assert.deepEqual(parser.parse(["-V"]), { kind: "version" });
    assert.throws(() => parser.parse(["--version", "extra"]));
});

test("CliParser parses protected debug patch lifecycle commands", () => {
    const parser = new CliParser();

    assert.deepEqual(parser.parse(["debug", "targets"]), {
        kind: "debug.targets",
    });
    assert.deepEqual(parser.parse(["debug", "list"]), { kind: "debug.list" });
    assert.deepEqual(
        parser.parse([
            "debug",
            "load",
            "worker:demo-local",
            "./probe.js",
            "--ctx",
            "ctx-own",
        ]),
        {
            ctxId: "ctx-own",
            file: "./probe.js",
            kind: "debug.load",
            target: "worker:demo-local",
        },
    );
    assert.deepEqual(
        parser.parse([
            "debug",
            "load",
            "worker:demo-local",
            "./probe.js",
            "--ctx",
            "ctx-own",
            "--tool",
            "bash_run",
        ]),
        {
            ctxId: "ctx-own",
            file: "./probe.js",
            kind: "debug.load",
            target: "worker:demo-local",
            toolName: "bash_run",
        },
    );
    assert.throws(() =>
        parser.parse(["debug", "load", "worker:demo-local", "./probe.js"]),
    );
    assert.deepEqual(parser.parse(["debug", "release", "debug-1"]), {
        kind: "debug.release",
        patchId: "debug-1",
    });
    assert.deepEqual(parser.parse(["debug", "unload", "debug-1"]), {
        kind: "debug.unload",
        patchId: "debug-1",
    });
});

test("CliParser routes artifact through the native Extension command pipeline", () => {
    const parser = new CliParser();
    assert.deepEqual(
        parser.parse(["artifact", "transfer", "status", "transfer-1"]),
        {
            args: ["transfer", "status", "transfer-1"],
            commandId: "artifact",
            kind: "cli.command",
        },
    );
});

test("CliParser parses instance env subcommands", () => {
    const parser = new CliParser();

    assert.deepEqual(parser.parse(["instance", "env", "list"]), {
        kind: "instance.env.list",
    });
    assert.deepEqual(
        parser.parse(["instance", "env", "show", "--instance", "demo-local", "--workspace", "/repo"]),
        {
            instance: "demo-local",
            kind: "instance.env.show",
            workspace: "/repo",
        },
    );
    assert.deepEqual(
        parser.parse([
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
        ]),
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
    );
    assert.deepEqual(
        parser.parse(["instance", "env", "unset", "reverse-mac", "--instance", "demo-local"]),
        {
            instance: "demo-local",
            kind: "instance.env.unset",
            targetInstance: "reverse-mac",
        },
    );
    assert.deepEqual(
        parser.parse(["instance", "env", "delete", "--workspace", "/repo"]),
        {
            kind: "instance.env.delete",
            workspace: "/repo",
        },
    );
    assert.deepEqual(
        parser.parse(["instance", "env", "validate", "--instance", "demo-local", "--workspace", "/repo"]),
        {
            instance: "demo-local",
            kind: "instance.env.validate",
            workspace: "/repo",
        },
    );
    assert.throws(
        () =>
            parser.parse([
                "instance",
                "env",
                "set",
                "--description",
                "primary",
                "--target-description",
                "reverse-mac=macOS build",
            ]),
        /--target-description reverse-mac=\.\.\. must match/u,
    );
});

test("CliParser parses instance invite and migration subcommands", () => {
    const parser = new CliParser();

    assert.deepEqual(parser.parse(["instance", "invite", "list"]), {
        kind: "instance.invite.list",
    });
    assert.deepEqual(parser.parse(["instance", "invite", "create"]), {
        kind: "instance.invite.create",
    });
    assert.deepEqual(
        parser.parse([
            "instance",
            "invite",
            "create",
            "--label",
            "Build Fleet",
            "--max-uses",
            "5",
            "--ttl",
            "3600",
        ]),
        {
            kind: "instance.invite.create",
            label: "Build Fleet",
            maxUses: 5,
            ttlSeconds: 3600,
        },
    );
    assert.deepEqual(
        parser.parse([
            "instance",
            "invite",
            "create",
            "--label=CI Runners",
            "--max-uses=100",
            "--expires-in=7200",
        ]),
        {
            kind: "instance.invite.create",
            label: "CI Runners",
            maxUses: 100,
            ttlSeconds: 7200,
        },
    );
    assert.deepEqual(
        parser.parse([
            "instance",
            "invite",
            "create",
            "--expires-in",
            "60",
        ]),
        {
            kind: "instance.invite.create",
            ttlSeconds: 60,
        },
    );
    assert.deepEqual(
        parser.parse(["instance", "invite", "revoke", "inv-uuid-123"]),
        {
            inviteId: "inv-uuid-123",
            kind: "instance.invite.revoke",
        },
    );

    assert.deepEqual(parser.parse(["instance", "migration", "status"]), {
        kind: "instance.migration.status",
    });
    assert.deepEqual(
        parser.parse([
            "instance",
            "migration",
            "start",
            "https://new.controller.example",
        ]),
        {
            controllerUrl: "https://new.controller.example",
            kind: "instance.migration.start",
        },
    );
    assert.deepEqual(
        parser.parse([
            "instance",
            "migration",
            "start",
            "https://new.controller.example",
            "--spki-sha256",
            "abc123pin",
        ]),
        {
            controllerUrl: "https://new.controller.example",
            kind: "instance.migration.start",
            spkiSha256: "abc123pin",
        },
    );
    assert.deepEqual(
        parser.parse([
            "instance",
            "migration",
            "start",
            "--spki-sha256=pin-xyz",
            "https://new.controller.example",
        ]),
        {
            controllerUrl: "https://new.controller.example",
            kind: "instance.migration.start",
            spkiSha256: "pin-xyz",
        },
    );
    assert.deepEqual(parser.parse(["instance", "migration", "cancel"]), {
        kind: "instance.migration.cancel",
    });

    assert.deepEqual(parser.parse(["instance", "invite", "--help"]), {
        command: "invite",
        kind: "instance.help",
    });
    assert.deepEqual(parser.parse(["instance", "invite", "help"]), {
        command: "invite",
        kind: "instance.help",
    });
    assert.deepEqual(
        parser.parse(["instance", "invite", "create", "--help"]),
        {
            command: "invite create",
            kind: "instance.help",
        },
    );
    assert.deepEqual(parser.parse(["instance", "migration", "--help"]), {
        command: "migration",
        kind: "instance.help",
    });
    assert.deepEqual(parser.parse(["instance", "migration", "help"]), {
        command: "migration",
        kind: "instance.help",
    });
    assert.deepEqual(
        parser.parse(["instance", "migration", "start", "-h"]),
        {
            command: "migration start",
            kind: "instance.help",
        },
    );
});

test("CliParser rejects invalid instance invite and migration arguments", () => {
    const parser = new CliParser();

    assert.throws(() => parser.parse(["instance", "invite"]));
    assert.throws(() => parser.parse(["instance", "invite", "unknown"]));
    assert.throws(() => parser.parse(["instance", "invite", "list", "extra"]));
    assert.throws(() =>
        parser.parse(["instance", "invite", "list", "--unknown"]),
    );

    assert.throws(() =>
        parser.parse(["instance", "invite", "create", "--label"]),
    );
    assert.throws(() =>
        parser.parse(["instance", "invite", "create", "--label", "   "]),
    );
    assert.throws(() =>
        parser.parse(["instance", "invite", "create", "--label="]),
    );
    assert.throws(() =>
        parser.parse(["instance", "invite", "create", "--max-uses"]),
    );
    assert.throws(() =>
        parser.parse(["instance", "invite", "create", "--max-uses", "0"]),
    );
    assert.throws(() =>
        parser.parse(["instance", "invite", "create", "--max-uses", "101"]),
    );
    assert.throws(() =>
        parser.parse(["instance", "invite", "create", "--max-uses", "1.5"]),
    );
    assert.throws(() =>
        parser.parse(["instance", "invite", "create", "--max-uses", "abc"]),
    );
    assert.throws(() =>
        parser.parse(["instance", "invite", "create", "--ttl"]),
    );
    assert.throws(() =>
        parser.parse(["instance", "invite", "create", "--ttl", "0"]),
    );
    assert.throws(() =>
        parser.parse(["instance", "invite", "create", "--ttl", "-10"]),
    );
    assert.throws(() =>
        parser.parse(["instance", "invite", "create", "--expires-in", "1.5"]),
    );
    assert.throws(() =>
        parser.parse(["instance", "invite", "create", "--unknown"]),
    );
    assert.throws(() =>
        parser.parse(["instance", "invite", "create", "positional"]),
    );

    assert.throws(() => parser.parse(["instance", "invite", "revoke"]));
    assert.throws(() => parser.parse(["instance", "invite", "revoke", "   "]));
    assert.throws(() =>
        parser.parse(["instance", "invite", "revoke", "inv-1", "extra"]),
    );
    assert.throws(() =>
        parser.parse(["instance", "invite", "revoke", "--unknown"]),
    );

    assert.throws(() => parser.parse(["instance", "migration"]));
    assert.throws(() => parser.parse(["instance", "migration", "unknown"]));
    assert.throws(() =>
        parser.parse(["instance", "migration", "status", "extra"]),
    );
    assert.throws(() =>
        parser.parse(["instance", "migration", "status", "--unknown"]),
    );
    assert.throws(() =>
        parser.parse(["instance", "migration", "cancel", "extra"]),
    );
    assert.throws(() =>
        parser.parse(["instance", "migration", "cancel", "--unknown"]),
    );
    assert.throws(() => parser.parse(["instance", "migration", "start"]));
    assert.throws(() =>
        parser.parse(["instance", "migration", "start", "   "]),
    );
    assert.throws(() =>
        parser.parse([
            "instance",
            "migration",
            "start",
            "https://new.example",
            "extra",
        ]),
    );
    assert.throws(() =>
        parser.parse([
            "instance",
            "migration",
            "start",
            "https://new.example",
            "--spki-sha256",
        ]),
    );
    assert.throws(() =>
        parser.parse([
            "instance",
            "migration",
            "start",
            "https://new.example",
            "--spki-sha256",
            "   ",
        ]),
    );
    assert.throws(() =>
        parser.parse([
            "instance",
            "migration",
            "start",
            "https://new.example",
            "--spki-sha256=",
        ]),
    );
    assert.throws(() =>
        parser.parse([
            "instance",
            "migration",
            "start",
            "https://new.example",
            "--unknown",
        ]),
    );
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

    assert.deepEqual(parser.parse(["@aromatic-server", "code", "--dts"]), {
        instance: "aromatic-server",
        kind: "code.describe",
    });

    assert.deepEqual(parser.parse(["@aromatic-server", "code", "--help"]), {
        kind: "help",
        topic: "code",
    });

    assert.deepEqual(parser.parse(["@aromatic-server", "doctor", "--quick"]), {
        fix: false,
        instance: "aromatic-server",
        kind: "doctor",
        quick: true,
        strict: false,
    });

    assert.deepEqual(
        parser.parse(["@aromatic-server", "extension", "install", "browser"]),
        {
            instance: "aromatic-server",
            kind: "extension.install",
            source: "browser",
        },
    );

    assert.deepEqual(
        parser.parse(["@aromatic-server", "instance", "env", "show"]),
        {
            instance: "aromatic-server",
            kind: "instance.env.show",
        },
    );

    // @file arguments in non-leading positions remain untouched.
    assert.deepEqual(parser.parse(["config", "validate", "@draft.json"]), {
        draftSource: "@draft.json",
        kind: "config.validate",
    });

    // Rejects invalid instance names (unified with Control config grammar).
    assert.throws(() => parser.parse(["@"]), /Invalid instance prefix/u);
    assert.throws(() => parser.parse(["@singleword", "code", "1"]), /Invalid instance prefix/u);
    assert.throws(() => parser.parse(["@bad/name", "code", "1"]), /Invalid instance prefix/u);
    assert.throws(() => parser.parse(["@bad_name", "code", "1"]), /Invalid instance prefix/u);
    assert.throws(() => parser.parse(["@aromatic-server"]), /Usage: devshell @<instance> <command\.\.\.>/u);

    // Rejects duplicate -i/--instance and compact -i<val> conflicts.
    assert.throws(
        () => parser.parse(["code", "-i", "alpha-1", "-i", "beta-2", "1"]),
        /--instance may only be specified once/u,
    );
    assert.throws(
        () => parser.parse(["@aromatic-server", "code", "-i", "other-box", "1"]),
        /Cannot combine @<instance> prefix with -i\/--instance/u,
    );
    assert.throws(
        () => parser.parse(["@aromatic-server", "web", "runtime", "list", "-iother-box"]),
        /Cannot combine @<instance> prefix with -i\/--instance/u,
    );

    // Rejects unsupported commands and bare/unsupported help forms.
    assert.throws(
        () => parser.parse(["@aromatic-server", "start"]),
        /Cannot use @aromatic-server prefix with this command/u,
    );
    assert.throws(
        () => parser.parse(["@aromatic-server", "start", "--help"]),
        /Cannot use @aromatic-server prefix with this command/u,
    );
    assert.throws(
        () => parser.parse(["@aromatic-server", "help"]),
        /Cannot use @aromatic-server prefix with this command/u,
    );
    assert.throws(
        () => parser.parse(["@aromatic-server", "--help"]),
        /Cannot use @aromatic-server prefix with this command/u,
    );
});
