import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type {
    MemoryRecord,
    ProjectAttachedEnvironment,
} from "@portable-devshell/harness-contracts";

import { buildDevShellContextBlock } from "../src/index.js";

const SAMPLE_MEMORY: readonly MemoryRecord[] = [
    {
        id: "mem-1",
        scope: "project",
        projectId: "proj-1",
        key: "conventions",
        title: "Code Style",
        content: "Always run prettier before committing.",
        tags: ["style"],
        createdAt: "2026-12-26T00:00:00.000Z",
        updatedAt: "2026-12-26T00:00:00.000Z",
    },
];

const SAMPLE_ATTACHED: readonly ProjectAttachedEnvironment[] = [
    { instance: "local", workspace: "/repo", label: "Primary" },
    { instance: "gpu-box", workspace: "/data/train", label: "GPU Cluster" },
    { instance: "mac-mini", workspace: "/Users/dev/app" },
];

describe("buildDevShellContextBlock", () => {
    it("omits all DevShell, attached env, discovery, and PTC content in devshell-disabled mode", () => {
        const empty = buildDevShellContextBlock({
            executionMode: "devshell-disabled",
            exposureMode: "deferred-proxy",
            mcpToolPrefix: "mcp__devshell_harness__",
            target: { instance: "local", path: "/repo" },
            attachedEnvironments: SAMPLE_ATTACHED,
            availableRemoteInstances: ["reverse-mac", "gpu-box"],
            enableProgrammaticToolCalling: true,
            driverKind: "codex",
        });
        assert.equal(empty, undefined);

        const withInstructionsAndMemory = buildDevShellContextBlock({
            executionMode: "devshell-disabled",
            exposureMode: "deferred-proxy",
            mcpToolPrefix: "mcp__devshell_harness__",
            target: { instance: "local", path: "/repo" },
            attachedEnvironments: SAMPLE_ATTACHED,
            availableRemoteInstances: ["reverse-mac"],
            enableProgrammaticToolCalling: true,
            driverKind: "claude",
            projectInstructions: "Follow strict TypeScript rules.",
            memorySnippets: SAMPLE_MEMORY,
        });
        assert.ok(withInstructionsAndMemory);
        assert.match(withInstructionsAndMemory, /Follow strict TypeScript rules\./u);
        assert.match(withInstructionsAndMemory, /Always run prettier before committing\./u);
        assert.doesNotMatch(withInstructionsAndMemory, /Attached Environments/u);
        assert.doesNotMatch(withInstructionsAndMemory, /ds_/u);
        assert.doesNotMatch(withInstructionsAndMemory, /tool_search/u);
        assert.doesNotMatch(withInstructionsAndMemory, /tool_call/u);
        assert.doesNotMatch(withInstructionsAndMemory, /ds_code_eval/u);
        assert.doesNotMatch(withInstructionsAndMemory, /<devshell_context>/u);
        assert.doesNotMatch(withInstructionsAndMemory, /reverse-mac/u);
    });

    it("emits strict-mode instructions with mcpToolPrefix, sandbox clarification, and attached remotes", () => {
        const block = buildDevShellContextBlock({
            executionMode: "devshell-strict",
            exposureMode: "deferred-proxy",
            mcpToolPrefix: "mcp__devshell_harness__",
            target: { instance: "local", path: "/repo" },
            attachedEnvironments: SAMPLE_ATTACHED,
            enableProgrammaticToolCalling: true,
            strictKeepWebSearch: true,
            driverKind: "codex",
        });

        assert.ok(block);
        assert.ok(block.startsWith("<devshell_context>\n"));
        assert.ok(block.endsWith("\n</devshell_context>"));
        assert.match(block, /mcp__devshell_harness__ds_file_read/u);
        assert.match(block, /mcp__devshell_harness__ds_file_edit/u);
        assert.match(block, /mcp__devshell_harness__ds_file_glob/u);
        assert.match(block, /mcp__devshell_harness__ds_file_grep/u);
        assert.match(block, /mcp__devshell_harness__ds_bash_run/u);
        assert.match(block, /read-only local sandbox/iu);
        assert.match(block, /## Attached Environments/u);
        assert.match(block, /gpu-box/u);
        assert.match(block, /GPU Cluster/u);
        assert.match(block, /\/data\/train/u);
        assert.match(block, /mac-mini/u);
        assert.match(block, /Omit `instance` for the primary local workspace/u);
        assert.match(block, /NEVER pass a filesystem path as `instance`/u);
        assert.match(block, /mcp__devshell_harness__tool_search/u);
        assert.match(block, /mcp__devshell_harness__tool_call/u);
        assert.match(block, /mcp__devshell_harness__ds_code_eval/u);
        assert.match(block, /web search/iu);
    });

    it("emits local-hybrid guidance, availableRemoteInstances fallback, Claude eager ToolSearch, and supports wrapTag=false", () => {
        const block = buildDevShellContextBlock({
            executionMode: "local-hybrid",
            exposureMode: "eager",
            mcpToolPrefix: "mcp__devshell-harness__",
            target: { instance: "local", path: "/workspace/app" },
            availableRemoteInstances: [
                "local",
                "reverse-mac",
                "android-arch-5d169a",
                "reverse-mac",
            ],
            driverKind: "claude",
            wrapTag: false,
            projectInstructions: "Keep diffs small.",
            memorySnippets: SAMPLE_MEMORY,
        });

        assert.ok(block);
        assert.doesNotMatch(block, /<devshell_context>/u);
        assert.match(block, /Keep diffs small\./u);
        assert.match(block, /Always run prettier before committing\./u);
        assert.match(
            block,
            /prefer native built-in tools for the primary local workspace \(local:\/workspace\/app\)/iu,
        );
        assert.match(block, /mcp__devshell-harness__ds_\*/u);
        assert.match(block, /mcp__devshell-harness__memory_\*/u);
        assert.match(block, /mcp__devshell-harness__board_\*/u);
        assert.match(block, /mcp__devshell-harness__agent_spawn/u);
        assert.match(
            block,
            /Available remote DevShell instances \(pass as instance=\.\.\., or call mcp__devshell-harness__ds_instance_list\): reverse-mac, android-arch-5d169a/u,
        );
        assert.match(
            block,
            /DevShell, event_wait, trigger_\*, and channel_\* MCP tools are exposed under the mcp__devshell-harness__ prefix and can be loaded on demand with ToolSearch\./u,
        );
        assert.doesNotMatch(block, /ds_code_eval/u);
    });

    it("works with empty mcpToolPrefix (native eager) and PTC enabled without remotes", () => {
        const block = buildDevShellContextBlock({
            executionMode: "devshell-strict",
            exposureMode: "eager",
            mcpToolPrefix: "",
            target: { instance: "local", path: "/repo" },
            enableProgrammaticToolCalling: true,
            driverKind: "native",
        });

        assert.ok(block);
        assert.match(block, /`ds_file_read`/u);
        assert.match(block, /`ds_bash_run`/u);
        assert.match(block, /single ds_code_eval call/u);
        assert.match(block, /Omit `instance` for the primary local workspace/u);
        assert.doesNotMatch(block, /ToolSearch/u);
        assert.doesNotMatch(block, /tool_search/u);
    });
});
