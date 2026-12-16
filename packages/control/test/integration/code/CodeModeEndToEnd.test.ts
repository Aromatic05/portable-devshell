import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import ts from "typescript";
import { artifactExtensionDirectory } from "@portable-devshell/artifact-extension";
import { secretExtensionDirectory } from "@portable-devshell/secret-extension";
import { skillExtensionDirectory } from "@portable-devshell/skill-extension";
import {
    createToolCallRuntime,
    normalizeConfigDraft,
    type JsonValue,
    type ToolDefinition,
} from "@portable-devshell/shared";

import { ControlNativeCodeObjectProvider } from "../../../src/code/registry/ControlNativeProvider.js";
import { CodeService } from "../../../src/code/Service.js";
import { codeEvalToolName } from "../../../src/code/tool/Definition.js";
import { installCodeTools } from "../../../src/code/tool/Installer.js";
import { CodeExtensionObjectService } from "../../../src/extension/api/point/code/Service.js";
import { createExtensionRuntime } from "../../../src/extension/index.js";
import { InstanceChangeHub } from "../../../src/instance/Change.js";
import { InstanceRegistry } from "../../../src/instance/Registry.js";
import { createToolCallRegistry } from "../../../src/toolcall/index.js";

const recallExtensionDirectory = () =>
    fileURLToPath(
        new URL("../../../../../extensions/recall/src/builtin", import.meta.url),
    );
const browserExtensionDirectory = () =>
    fileURLToPath(
        new URL("../../../../../extensions/browser/dist", import.meta.url),
    );
const computerExtensionDirectory = () =>
    fileURLToPath(
        new URL("../../../../../extensions/computer/dist", import.meta.url),
    );

test("Code Mode natively loads and invokes builtin extension code.objects end-to-end", async (t) => {
    const home = await mkdtemp(join(tmpdir(), "devshell-code-e2e-"));
    const scanDir = join(home, "workspace");
    const extensions = createExtensionRuntime({
        instanceRuntime: () => {
            throw new Error("unused in code e2e test");
        },
        instances: new InstanceRegistry([]),
        pathOptions: { homeDirectory: home },
        readToolCalls: async () => [],
    });
    t.after(async () => {
        await extensions.stop().catch(() => undefined);
        await rm(home, { force: true, recursive: true }).catch(() => undefined);
    });

    await extensions.start();
    await extensions.installBuiltin("artifact", artifactExtensionDirectory());
    await extensions.installBuiltin("skill", skillExtensionDirectory());
    await extensions.installBuiltin("recall", recallExtensionDirectory());
    await extensions.installBuiltin("secret", secretExtensionDirectory());

    const listed: string[] = [];
    const code = new CodeService({
        providers: [new CodeExtensionObjectService(extensions, () => ({
            list: (ctxId: string) => { listed.push(ctxId); return []; },
        } as never))],
    });

    const principal = {
        audience: "native" as const,
        instance: "local",
        localOwner: true,
        requestId: "req-e2e",
        workingDirectory: home,
        workspace: scanDir,
    };

    const secrets = await code.eval({ source: "devshell.secret.list()" }, {
        principal: { audience: "model", ctxId: "ctx-code", instance: "local", localOwner: false, requestId: "list" },
    });
    assert.deepEqual(secrets.value, { secrets: [] });
    assert.deepEqual(listed, ["ctx-code"]);

    // 1. Static .d.ts discovery includes all 4 migrated builtin extensions
    const described = code.describe({}, principal);
    for (const ns of ["artifact", "recall", "secret", "skill"]) {
        assert.ok(
            described.namespaces.includes(ns),
            `expected namespace ${ns} in ${JSON.stringify(described.namespaces)}`,
        );
    }
    for (const target of ["secret", "secret.delete"]) {
        const { dts } = code.describe({ target }, principal);
        const file = ts.createSourceFile("code.d.ts", dts, ts.ScriptTarget.Latest);
        const program = ts.createProgram([file.fileName], { noLib: true, types: [] }, {
            ...ts.createCompilerHost({}), getSourceFile: () => file,
        });
        assert.deepEqual(program.getSyntacticDiagnostics().map((error) => error.messageText), []);
        assert.match(dts, /\bdelete\b/u);
    }
    const artifactDts = code.describe({ target: "artifact" }, principal).dts;
    assert.match(artifactDts, /declare namespace devshell\.artifact/u);
    assert.match(artifactDts, /function shares\(/u);
    assert.match(artifactDts, /function transfer\(/u);

    // 2. Native QuickJS execution invokes skill.list() and secret.scan() inside extension sandboxes
    await writeFile(join(home, "clean.txt"), "hello world\n", "utf8");
    const result = await code.eval(
        {
            source: `
                const [skills, scan, recallHelp] = await Promise.all([
                    devshell.skill.list({ workspace: ${JSON.stringify(scanDir)} }),
                    devshell.secret.scan({ directory: ${JSON.stringify(home)} }),
                    Promise.resolve(devshell.help("recall")),
                ]);
                return {
                    hasSkillArray: Array.isArray(skills.skills),
                    findings: scan.findings.length,
                    recallHelpHasCalls: recallHelp.includes("function calls("),
                };
            `,
            workingDirectory: home,
        },
        { principal },
    );

    assert.deepEqual(result.value, {
        findings: 0,
        hasSkillArray: true,
        recallHelpHasCalls: true,
    });
    assert.equal(result.meta.toolCalls, 2);
});

test("Code Mode loads computer and browser extensions, emits dynamic devshell.* Lark CFG, and invokes devshell.computer without a workspace", async (t) => {
    const home = await mkdtemp(join(tmpdir(), "devshell-computer-code-e2e-"));
    const definitions: ToolDefinition[] = [];
    const toolRuntime = createToolCallRuntime({
        resolveTarget: () => ({
            dispatch: async (request) => {
                if (request.execute === undefined) throw new Error("no execute");
                return (await request.execute(
                    request.callId,
                    request.value.payload,
                    request.value,
                )) as JsonValue;
            },
        }),
    });
    const fakeInstance = {
        config: {
            mcpEnabled: true,
            modelExtensions: ["browser", "computer"],
            name: "desktop-a",
            provider: "local",
        },
        toolCallHooks: toolRuntime.hooks,
        toolDefinitions: {
            list: () => definitions,
            register: (next: readonly ToolDefinition[]) => {
                definitions.push(...next);
                return {
                    dispose: () => {
                        definitions.length = 0;
                    },
                    replace: (updated: readonly ToolDefinition[]) => {
                        definitions.length = 0;
                        definitions.push(...updated);
                    },
                };
            },
        },
    };
    const instances = new InstanceRegistry([fakeInstance as never]);
    const configRegistry = createCoreConfigRegistry();
    const configChanges = new ConfigChangeHub();
    const configMutations = {
        runExclusive: async <T>(operation: () => Promise<T>) =>
            await operation(),
    };
    const defaultConfig = normalizeConfigDraft({});
    const extensions = createExtensionRuntime({
        configFactory: ({ declaration, extensionId, generation, stateDirectory }) =>
            new ExtensionConfigControl({
                changeHub: configChanges,
                declaration,
                extensionId,
                generation,
                mutationRunner: configMutations,
                readCoreConfig: () => defaultConfig,
                registry: configRegistry,
                stateDirectory,
                updateCoreConfig: async () => undefined,
            }),
        configRegistry,
        instanceRuntime: () => {
            throw new Error("unused worker spawn for status/profiles");
        },
        instances,
        pathOptions: { homeDirectory: home },
        readToolCalls: async () => [],
    });
    t.after(async () => {
        await extensions.stop().catch(() => undefined);
        await rm(home, { force: true, recursive: true }).catch(() => undefined);
    });

    await extensions.start();
    await extensions.control.install(browserExtensionDirectory());
    await extensions.control.enable("browser");
    await extensions.control.install(computerExtensionDirectory());
    await extensions.control.enable("computer");

    const code = new CodeService({
        instances,
        providers: [
            new ControlNativeCodeObjectProvider({
                endpoint: {} as never,
                instances,
            }),
            new CodeExtensionObjectService(extensions),
        ],
    });

    const principal = {
        allowedExtensions: ["browser", "computer"],
        audience: "model" as const,
        instance: "desktop-a",
        localOwner: false,
        requestId: "req-computer-e2e",
        // Intentionally omit workingDirectory to verify requiresWorkspace: false.
    };

    // 1. Static .d.ts discovery includes both computer and browser with typed Handle interfaces
    const described = code.describe({}, principal);
    assert.ok(described.namespaces.includes("computer"));
    assert.ok(described.namespaces.includes("browser"));

    const computerDts = code.describe({ target: "computer" }, principal).dts;
    assert.match(computerDts, /declare namespace devshell\.computer/u);
    assert.match(computerDts, /interface ComputerHandle/u);
    assert.match(computerDts, /function observe\(/u);
    assert.match(computerDts, /function act\(/u);
    assert.match(computerDts, /function screenshot\(/u);
    assert.match(computerDts, /function status\(/u);

    const browserDts = code.describe({ target: "browser" }, principal).dts;
    assert.match(browserDts, /declare namespace devshell\.browser/u);
    assert.match(browserDts, /interface BrowserHandle/u);
    assert.match(browserDts, /function open\(/u);
    assert.match(browserDts, /function snapshot\(/u);

    // 2. Global static devshell.* island Lark CFG includes computer & browser and stays pure DFA
    const grammar = code.larkGrammar();
    assert.doesNotMatch(grammar, /\(\?[=!<]/u);
    assert.match(grammar, /"computer"/u);
    assert.match(grammar, /"browser"/u);
    assert.match(grammar, /"observe"/u);
    assert.match(grammar, /"screenshot"/u);
    assert.match(grammar, /"snapshot"/u);

    // 3. CodeToolInstaller projects dynamic grammar into code_eval tool _meta
    const changes = new InstanceChangeHub();
    const toolRegistry = createToolCallRegistry();
    const unbind = toolRegistry.bind({
        changes,
        instances: {
            list: () => instances.list() as never,
            onAdding: (install) => instances.onAdding(install as never),
        },
    });
    const uninstall = installCodeTools(code, instances, changes, toolRegistry);
    t.after(() => {
        uninstall();
        unbind();
    });
    const evalTool = definitions.find((tool) => tool.name === codeEvalToolName);
    assert.ok(evalTool, "expected code_eval tool to be installed");
    const metaGrammar = (
        evalTool._meta as
            | { devshell?: { code?: { openaiLarkGrammar?: string } } }
            | undefined
    )?.devshell?.code?.openaiLarkGrammar;
    assert.equal(typeof metaGrammar, "string");
    assert.ok(metaGrammar!.includes('"computer"'));
    assert.ok(metaGrammar!.includes('"browser"'));
    assert.ok(metaGrammar!.includes('"observe"'));

    // 4. Native QuickJS execution invokes devshell.computer + devshell.browser WITHOUT a workspace
    const modelResult = await code.eval(
        {
            source: `
                const [statusDirect, profiles, computerHelp, browserHelp] = await Promise.all([
                    devshell.computer.status(),
                    devshell.browser.profiles(),
                    Promise.resolve(devshell.help("computer")),
                    Promise.resolve(devshell.help("browser")),
                ]);
                return {
                    browserHelpHasOpen: browserHelp.includes("function open("),
                    computerHelpHasObserve: computerHelp.includes("function observe("),
                    profilesIsArray: Array.isArray(profiles),
                    statusDirectMode: statusDirect.controlMode,
                    statusDirectRevision: statusDirect.revision,
                    statusDirectViewers: statusDirect.viewers,
                };
            `,
        },
        { principal },
    );

    assert.deepEqual(modelResult.value, {
        browserHelpHasOpen: true,
        computerHelpHasObserve: true,
        profilesIsArray: true,
        statusDirectMode: "shared",
        statusDirectRevision: 0,
        statusDirectViewers: 0,
    });
    assert.equal(modelResult.meta.toolCalls, 2);

    await assert.rejects(code.eval({ source: 'devshell.browser({ profle: "work" }).source()' }, { principal }),
        /accepts a profile name/u);
    await assert.rejects(code.eval({ source: 'devshell.computer({ windowId: 42 }).observe()' }, { principal }),
        /windowId must be a non-empty string/u);

    // 5. Native audience can target explicit instances via devshell.instance(...).computer without a workspace
    const nativeResult = await code.eval(
        {
            source: `
                const status = await devshell.instance("desktop-a").computer.status();
                return { mode: status.controlMode, revision: status.revision, viewers: status.viewers };
            `,
        },
        {
            principal: {
                audience: "native",
                localOwner: true,
                requestId: "req-computer-native-e2e",
            },
        },
    );
    assert.deepEqual(nativeResult.value, {
        mode: "shared",
        revision: 0,
        viewers: 0,
    });
    assert.equal(nativeResult.meta.toolCalls, 1);
});
import { ConfigChangeHub } from "../../../src/config/change/Config.js";
import { createCoreConfigRegistry } from "../../../src/config/domain/Registry.js";
import { ExtensionConfigControl } from "../../../src/extension/api/cap/config/index.js";
