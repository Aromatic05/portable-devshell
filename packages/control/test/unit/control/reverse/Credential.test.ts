import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { ReverseCredentialStore } from "../../../../src/instance/reverse/credential/Store.ts";
import { createTestTempDirectory } from "../../../../../../test/TestTempDirectory.ts";

const execFileAsync = promisify(execFile);

test("reverse device code is single-use and device token is stored in user-only files", async () => {
    const home = await createTestTempDirectory("devshell-reverse");
    const store = new ReverseCredentialStore(home);
    const code = await store.createDeviceCode("remote-test");

    assert.match(code.deviceCode, /^[A-Z2-9]{5}-[A-Z2-9]{5}$/u);
    const credential = await store.consumeDeviceCode(
        code.deviceCode.toLowerCase(),
    );
    assert.equal(credential.instance, "remote-test");
    assert.equal(
        await store.authenticate("remote-test", credential.deviceToken),
        true,
    );

    await assert.rejects(
        store.consumeDeviceCode(code.deviceCode),
        (error: unknown) => hasCode(error, "reverse.deviceCodeConsumed"),
    );

    const record = await stat(
        join(home, ".devshell", "control", "control.sqlite3"),
    );
    if (process.platform !== "win32") {
        assert.equal(record.mode & 0o777, 0o600);
    }
});

test("reverse credentials migrate legacy JSON files into SQLite and remove them", async () => {
    const home = await createTestTempDirectory("devshell-reverse-migrate");
    const legacyDir = join(home, ".devshell", "control", "reverse");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(legacyDir, { recursive: true });
    await writeFile(join(legacyDir, "legacy.json"), JSON.stringify({
        enrollmentState: "enrolled",
        instance: "legacy",
        tokenHash: "a".repeat(64),
        version: 1,
    }));
    const store = new ReverseCredentialStore(home);
    assert.equal(await store.enrollmentState("legacy"), "enrolled");
    await assert.rejects(stat(join(legacyDir, "legacy.json")), { code: "ENOENT" });
    store.dispose();
});

test(
    "reverse credentials use owner-only Windows DACLs",
    {
        skip:
            process.platform === "win32"
                ? false
                : "requires Windows DACL semantics",
    },
    async () => {
        const home = await createTestTempDirectory(
            "devshell-reverse-windows-acl",
        );
        const store = new ReverseCredentialStore(home);
        await store.createDeviceCode("remote-test");

        const directoryPath = join(home, ".devshell", "control");
        const credentialPath = join(directoryPath, "control.sqlite3");
        const directoryAcl = await readWindowsAcl(directoryPath);
        const fileAcl = await readWindowsAcl(credentialPath);

        assertOwnerOnlyAcl(directoryAcl);
        assertOwnerOnlyAcl(fileAcl);
        assert.match(
            directoryAcl.rules[0]?.inheritance ?? "",
            /ContainerInherit/u,
        );
        assert.match(
            directoryAcl.rules[0]?.inheritance ?? "",
            /ObjectInherit/u,
        );
        assert.equal(fileAcl.rules[0]?.inheritance, "None");
    },
);

test("issuing a replacement code keeps the old token valid until the code is consumed", async () => {
    const home = await createTestTempDirectory("devshell-reverse");
    const store = new ReverseCredentialStore(home);
    const firstCode = await store.createDeviceCode("remote-test");
    const first = await store.consumeDeviceCode(firstCode.deviceCode);

    const replacementCode = await store.createDeviceCode("remote-test");
    assert.equal(
        await store.authenticate("remote-test", first.deviceToken),
        true,
    );
    const rotated = await store.rotateToken("remote-test");
    assert.equal(await store.authenticate("remote-test", rotated), true);
    assert.equal(
        await store.authenticate("remote-test", first.deviceToken),
        false,
    );

    const replacement = await store.consumeDeviceCode(
        replacementCode.deviceCode,
    );
    assert.equal(await store.authenticate("remote-test", rotated), true);
    assert.equal(
        await store.authenticate("remote-test", first.deviceToken),
        false,
    );
    assert.equal(
        await store.authenticate("remote-test", replacement.deviceToken),
        true,
    );
    const events: string[] = [];
    assert.equal(
        await store.withAuthenticatedToken(
            "remote-test",
            replacement.deviceToken,
            async () => {
                events.push("connected");
            },
        ),
        true,
    );
    assert.deepEqual(events, ["connected"]);
    assert.equal(await store.authenticate("remote-test", rotated), false);
});

test("slow reverse activation does not lock out another instance's credential updates", async () => {
    const home = await createTestTempDirectory("reverse-activation-lock");
    const store = new ReverseCredentialStore(home);
    const code = await store.createDeviceCode("slow-worker");
    const { deviceToken } = await store.consumeDeviceCode(code.deviceCode);
    let started!: () => void;
    const activationStarted = new Promise<void>((resolve) => { started = resolve; });
    let release!: () => void;
    const finishActivation = new Promise<void>((resolve) => { release = resolve; });
    const activation = store.withAuthenticatedToken("slow-worker", deviceToken, async () => {
        started();
        await finishActivation;
    });
    await activationStarted;
    const unrelated = await store.createDeviceCode("healthy-worker");
    assert.equal(unrelated.instance, "healthy-worker");
    release();
    assert.equal(await activation, true);
});

test("a malformed unrelated credential file does not block enrollment", async () => {
    const home = await createTestTempDirectory("devshell-reverse-corrupt");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(join(home, ".devshell", "control", "reverse"), { recursive: true });
    await writeFile(
        join(home, ".devshell", "control", "reverse", "unrelated.json"),
        "{broken",
    );
    const store = new ReverseCredentialStore(home);
    const code = await store.createDeviceCode("remote-test");
    const enrolled = await store.consumeDeviceCode(code.deviceCode);
    assert.equal(enrolled.instance, "remote-test");
    assert.equal(
        await store.authenticate("remote-test", enrolled.deviceToken),
        true,
    );
    store.dispose();
});

test("revoked rollover credentials cannot revive after generating a new code", async () => {
    const home = await createTestTempDirectory("devshell-reverse-revocation");
    const store = new ReverseCredentialStore(home);
    const original = await store.createDeviceCode("remote-test");
    const first = await store.consumeDeviceCode(original.deviceCode);
    const code = await store.createDeviceCode("remote-test");
    const replacement = await store.consumeDeviceCode(code.deviceCode);
    assert.equal(
        await store.authenticate("remote-test", first.deviceToken),
        true,
    );
    assert.equal(
        await store.authenticate("remote-test", replacement.deviceToken),
        true,
    );
    await store.revoke("remote-test");
    await store.createDeviceCode("remote-test");
    assert.equal(
        await store.authenticate("remote-test", first.deviceToken),
        false,
    );
    assert.equal(
        await store.authenticate("remote-test", replacement.deviceToken),
        false,
    );
});

test("token rotation and revocation invalidate the previous credential", async () => {
    const home = await createTestTempDirectory("devshell-reverse");
    const store = new ReverseCredentialStore(home);
    const code = await store.createDeviceCode("remote-test");
    const first = await store.consumeDeviceCode(code.deviceCode);
    const rotated = await store.rotateToken("remote-test");

    assert.equal(
        await store.authenticate("remote-test", first.deviceToken),
        false,
    );
    assert.equal(await store.authenticate("remote-test", rotated), true);

    await store.revoke("remote-test");
    assert.equal(await store.authenticate("remote-test", rotated), false);
});

test("retiring a reverse instance invalidates both its device token and pending enrollment code", async () => {
    const home = await createTestTempDirectory("devshell-reverse-retire");
    const store = new ReverseCredentialStore(home);
    assert.equal(await store.retire("missing-instance"), false);

    const firstCode = await store.createDeviceCode("remote-test");
    const enrolled = await store.consumeDeviceCode(firstCode.deviceCode);
    const pendingCode = await store.createDeviceCode("remote-test");
    assert.equal(
        await store.authenticate("remote-test", enrolled.deviceToken),
        true,
    );

    assert.equal(await store.retire("remote-test"), true);
    assert.equal(
        await store.authenticate("remote-test", enrolled.deviceToken),
        false,
    );
    await assert.rejects(
        store.consumeDeviceCode(pendingCode.deviceCode),
        (error: unknown) => hasCode(error, "reverse.deviceCodeInvalid"),
    );
    assert.equal(await store.enrollmentState("remote-test"), "revoked");
});

test("failed replacement does not revoke the previous reverse credential", async () => {
    const home = await createTestTempDirectory("devshell-reverse-atomic-replace");
    const store = new ReverseCredentialStore(home);
    const code = await store.createDeviceCode("remote-test");
    const initial = await store.consumeDeviceCode(code.deviceCode);
    await assert.rejects(store.rotateToken("unknown-instance"), /does not exist/u);
    assert.equal(await store.authenticate("remote-test", initial.deviceToken), true);
    store.dispose();
});

function hasCode(error: unknown, code: string): boolean {
    return (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        error.code === code
    );
}

interface WindowsAclSnapshot {
    currentSid: string;
    ownerSid: string;
    protected: boolean;
    rules: Array<{
        identitySid: string;
        inheritance: string;
        inherited: boolean;
        rights: string;
        type: string;
    }>;
}

async function readWindowsAcl(path: string): Promise<WindowsAclSnapshot> {
    const script = [
        "$path = $env:PORTABLE_DEVSHELL_TEST_ACL_PATH",
        "$acl = if ([System.IO.Directory]::Exists($path)) { [System.IO.Directory]::GetAccessControl($path) } else { [System.IO.File]::GetAccessControl($path) }",
        "$sidType = [System.Security.Principal.SecurityIdentifier]",
        "$rules = @($acl.Access | ForEach-Object {",
        "  [pscustomobject]@{",
        "    identitySid = $_.IdentityReference.Translate($sidType).Value",
        "    inheritance = $_.InheritanceFlags.ToString()",
        "    inherited = $_.IsInherited",
        "    rights = $_.FileSystemRights.ToString()",
        "    type = $_.AccessControlType.ToString()",
        "  }",
        "})",
        "[pscustomobject]@{",
        "  currentSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value",
        "  ownerSid = $acl.GetOwner($sidType).Value",
        "  protected = $acl.AreAccessRulesProtected",
        "  rules = $rules",
        "} | ConvertTo-Json -Depth 4 -Compress",
    ].join("\n");
    const { stdout } = await execFileAsync(
        "powershell.exe",
        ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script],
        {
            env: { ...process.env, PORTABLE_DEVSHELL_TEST_ACL_PATH: path },
            windowsHide: true,
        },
    );
    return JSON.parse(stdout) as WindowsAclSnapshot;
}

function assertOwnerOnlyAcl(snapshot: WindowsAclSnapshot): void {
    assert.equal(snapshot.protected, true);
    assert.equal(snapshot.ownerSid, snapshot.currentSid);
    assert.equal(snapshot.rules.length, 1);
    assert.equal(snapshot.rules[0]?.identitySid, snapshot.currentSid);
    assert.equal(snapshot.rules[0]?.type, "Allow");
    assert.match(snapshot.rules[0]?.rights ?? "", /FullControl/u);
    assert.equal(snapshot.rules[0]?.inherited, false);
}


test("failed replacement activation preserves rollover credentials until a successful retry", async (t) => {
    const home = await createTestTempDirectory("reverse-activation-retry");
    t.after(() => rm(home, { recursive: true, force: true }));
    const store = new ReverseCredentialStore(home);
    const firstCode = await store.createDeviceCode("remote-retry");
    const first = await store.consumeDeviceCode(firstCode.deviceCode);
    const replacementCode = await store.createDeviceCode("remote-retry");
    const replacement = await store.consumeDeviceCode(replacementCode.deviceCode);
    await assert.rejects(store.withAuthenticatedToken("remote-retry", replacement.deviceToken, async (replacing) => {
        assert.equal(replacing, true);
        throw new Error("worker handshake failed");
    }), /worker handshake failed/u);
    const reopened = new ReverseCredentialStore(home);
    assert.equal(await reopened.authenticate("remote-retry", first.deviceToken), true);
    assert.equal(await reopened.authenticate("remote-retry", replacement.deviceToken), true);
    assert.equal(await store.withAuthenticatedToken("remote-retry", replacement.deviceToken, async (replacing) => {
        assert.equal(replacing, true);
    }), true);
    assert.equal(await reopened.authenticate("remote-retry", first.deviceToken), false);
    assert.equal(await reopened.authenticate("remote-retry", replacement.deviceToken), true);
    let unauthorizedActivations = 0;
    assert.equal(await store.withAuthenticatedToken("remote-retry", first.deviceToken, async () => { unauthorizedActivations += 1; }), false);
    assert.equal(unauthorizedActivations, 0);
});
