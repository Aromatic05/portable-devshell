import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { scanSecrets, scanSecretText } from "../../src/builtin/scan/SecretScan.ts";

test("secret scan reports locations without returning secret values", async () => {
    const root = await mkdtemp(join(tmpdir(), "devshell-secret-scan-"));
    try {
        const token = "ghp_1234567890123456789012345678901234567890";
        await writeFile(join(root, "visible.txt"), `const value = '${token}';\n`, "utf8");

        const result = await scanSecrets({ cwd: root, limit: 20 });

        assert.deepEqual(result.findings, [{ line: 1, path: "visible.txt", type: "github_token" }]);
        assert.equal(JSON.stringify(result).includes(token), false);
        assert.equal(result.truncated, false);
    } finally {
        await rm(root, { force: true, recursive: true });
    }
});

test("secret scan respects ignore files and skips obvious placeholders", async () => {
    const root = await mkdtemp(join(tmpdir(), "devshell-secret-ignore-"));
    try {
        await mkdir(join(root, ".git"));
        await writeFile(join(root, ".gitignore"), "ignored.txt\n", "utf8");
        await writeFile(
            join(root, "ignored.txt"),
            "TOKEN = 'ghp_1234567890123456789012345678901234567890'\n",
            "utf8",
        );
        await writeFile(
            join(root, "placeholder.env"),
            "SECRET = '${EXAMPLE:-dev-change-me}'\n",
            "utf8",
        );
        await writeFile(
            join(root, "visible.env"),
            "API_KEY = 'realistic-live-value-123'\n",
            "utf8",
        );

        const result = await scanSecrets({ cwd: root, limit: 20 });
        const paths = result.findings.map((finding) => finding.path);

        assert.deepEqual(paths, ["visible.env"]);
        assert.equal(result.findings[0]?.type, "generic_assignment");
    } finally {
        await rm(root, { force: true, recursive: true });
    }
});

test("secret scan respects ignored directories", async () => {
    const root = await mkdtemp(join(tmpdir(), "devshell-secret-ignore-directory-"));
    try {
        await mkdir(join(root, "ignored"));
        await writeFile(join(root, ".gitignore"), "ignored/\n", "utf8");
        await writeFile(
            join(root, "ignored/secret.env"),
            "PASSWORD = 'ignored-secret-value'\n",
            "utf8",
        );
        await writeFile(join(root, "visible.env"), "PASSWORD = 'visible-secret-value'\n", "utf8");
        const result = await scanSecrets({ cwd: root, limit: 20 });
        assert.deepEqual(
            result.findings.map((finding) => finding.path),
            ["visible.env"],
        );
    } finally {
        await rm(root, { force: true, recursive: true });
    }
});

test("secret scan applies glob and result limits", async () => {
    const root = await mkdtemp(join(tmpdir(), "devshell-secret-limit-"));
    try {
        await writeFile(join(root, "a.env"), "PASSWORD = 'real-secret-value-a'\n", "utf8");
        await writeFile(join(root, "b.env"), "PASSWORD = 'real-secret-value-b'\n", "utf8");
        await writeFile(join(root, "c.txt"), "PASSWORD = 'real-secret-value-c'\n", "utf8");

        const result = await scanSecrets({
            cwd: root,
            glob: "*.env",
            limit: 1,
        });

        assert.equal(result.findings.length, 1);
        assert.equal(result.findings[0]?.path.endsWith(".env"), true);
        assert.equal(result.truncated, true);
    } finally {
        await rm(root, { force: true, recursive: true });
    }
});

test("secret scan honors nested ignore scopes and negation", async () => {
    const root = await mkdtemp(join(tmpdir(), "devshell-secret-nested-ignore-"));
    try {
        await mkdir(join(root, "nested"));
        await writeFile(join(root, ".gitignore"), "*.env\n!keep.env\n", "utf8");
        await writeFile(join(root, "drop.env"), "PASSWORD = 'drop-secret-value'\n", "utf8");
        await writeFile(join(root, "keep.env"), "PASSWORD = 'keep-secret-value'\n", "utf8");
        await writeFile(join(root, "nested", ".ignore"), "local.txt\n", "utf8");
        await writeFile(
            join(root, "nested", "local.txt"),
            "PASSWORD = 'nested-secret-value'\n",
            "utf8",
        );
        await writeFile(
            join(root, "nested", "visible.txt"),
            "PASSWORD = 'visible-secret-value'\n",
            "utf8",
        );
        const result = await scanSecrets({ cwd: root, limit: 20 });
        assert.deepEqual(
            result.findings.map((finding) => finding.path),
            ["keep.env", "nested/visible.txt"],
        );
    } finally {
        await rm(root, { force: true, recursive: true });
    }
});

test("secret scan detects provider tokens and unquoted .env assignments without false positives in code", () => {
    const providerSamples = [
        [["sk", "ant", "api03", "abcdefghijklmnopqrstuvwxyz123456"].join("-"), "anthropic_api_key"],
        [["sk", "proj", "abcdefghijklmnopqrstuvwxyz123456"].join("-"), "openai_api_key"],
        [["AIza", "SyABCDEFGHIJKLMNOPQRSTUVWXYZ1234567"].join(""), "google_api_key"],
        [["xoxb", "1234567890", "1234567890", "abcdefghij"].join("-"), "slack_token"],
        [["sk", "live", "1234567890abcdefghijklmnop"].join("_"), "stripe_live_key"],
        [["glpat", "1234567890abcdefghij"].join("-"), "gitlab_token"],
    ] as const;
    for (const [sample, expectedType] of providerSamples) {
        const findings = scanSecretText("config.txt", `val = "${sample}"\n`);
        assert.deepEqual(findings, [{ line: 1, path: "config.txt", type: expectedType }]);
    }

    const envFindings = scanSecretText(
        ".env.local",
        "API_KEY=real-unquoted-secret-123\nSECRET=${PLACEHOLDER}\n",
    );
    assert.deepEqual(envFindings, [{ line: 1, path: ".env.local", type: "env_assignment" }]);
    assert.deepEqual(scanSecretText(".env", "API_KEY=\nOTHER_VAR=12345678\n"), []);
    assert.deepEqual(scanSecretText(".env", "\nAPI_KEY=real-secret-123\n"), [
        { line: 2, path: ".env", type: "env_assignment" },
    ]);

    assert.deepEqual(
        scanSecretText(
            "src/app.ts",
            "const password = options.password;\nconst token = req.headers;\n",
        ),
        [],
    );
});
