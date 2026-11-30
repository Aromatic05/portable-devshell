import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { artifactExtensionDirectory } from "@portable-devshell/artifact-extension";
import { secretExtensionDirectory } from "@portable-devshell/secret-extension";
import { skillExtensionDirectory } from "@portable-devshell/skill-extension";

import { CodeService } from "../../../src/code/Service.js";
import { CodeExtensionObjectService } from "../../../src/extension/api/point/code/Service.js";
import { createExtensionRuntime } from "../../../src/extension/index.js";
import { InstanceRegistry } from "../../../src/instance/Registry.js";

const recallExtensionDirectory = () =>
    fileURLToPath(
        new URL("../../../../../extensions/recall/src/builtin", import.meta.url),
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

    const code = new CodeService({
        providers: [new CodeExtensionObjectService(extensions)],
    });

    const principal = {
        audience: "native" as const,
        localOwner: true,
        requestId: "req-e2e",
        workingDirectory: home,
    };

    // 1. Static .d.ts discovery includes all 4 migrated builtin extensions
    const described = code.describe({}, principal);
    for (const ns of ["artifact", "recall", "secret", "skill"]) {
        assert.ok(
            described.namespaces.includes(ns),
            `expected namespace ${ns} in ${JSON.stringify(described.namespaces)}`,
        );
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
