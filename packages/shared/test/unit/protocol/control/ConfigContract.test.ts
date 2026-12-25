import assert from "node:assert/strict";
import test from "node:test";

import {
    CONTROL_CONFIG_CORE_JSON_SCHEMA,
    ConfigInputError,
    getControlConfigCoreJsonSchema,
    applyConfigInstancePatch,
    applyConfigMcpPatch,
    configInstanceChangedPaths,
    configInstanceRequiresRestart,
    hasRemoteInstanceAccess,
    isInstanceControlOperationAllowed,
    isRemoteAclSubsetOf,
    isRemoteInstanceAllowed,
    normalizeConfigDraft,
    normalizeConfigInstanceDraft,
    parseConfigDraft,
    parseConfigGlobalDraft,
    parseConfigInstancePatch,
    resolveInstanceControlPermissions,
    toConfigView,
    validateConfigSemantics,
} from "@portable-devshell/shared";

test("config parser trims values and preserves explicit patch removals", () => {
    const parsed = parseConfigDraft({
        control: { artifactDirectTransfer: true, logLevel: " debug " },
        mcp: {
            enabled: true,
        },
        web: {
            auth: "none",
            enabled: true,
            listenHost: " 192.168.1.5 ",
            listenPort: 17891,
            publicBaseUrl: " 192.168.1.5 ",
        },
        instances: [
            {
                mcp: {
                    auth: " oauth2 ",
                    oauth2: {
                        requiredScopes: [" mcp ", " artifacts "],
                        resourceName: " aromatic ",
                    },
                },
                name: "local-one",
                provider: "local",
            },
        ],
    });

    assert.equal(parsed.control?.artifactDirectTransfer, true);
    assert.equal(parsed.control?.logLevel, "debug");
    assert.equal(parsed.instances?.[0]?.name, "local-one");
    assert.equal(parsed.instances?.[0]?.provider, "local");
    assert.equal(parsed.mcp?.enabled, true);
    assert.equal(parsed.instances?.[0]?.mcp?.auth, "oauth2");
    assert.deepEqual(parsed.instances?.[0]?.mcp?.oauth2, {
        requiredScopes: ["mcp", "artifacts"],
        resourceName: "aromatic",
    });
    assert.equal(parsed.web?.enabled, true);
    assert.equal(parsed.web?.listenHost, "192.168.1.5");
    assert.equal(parsed.web?.publicBaseUrl, "192.168.1.5");

    const patch = parseConfigInstancePatch({
        container: null,
        env: null,
        ssh: null,
        tools: null,
    });
    assert.deepEqual(patch, {
        container: null,
        env: null,
        ssh: null,
        tools: null,
    });
});

test("MCP URLs, not instance configuration, select Context mode", () => {
    const instance = { name: "local-one", provider: "local" } as const;
    assert.equal(normalizeConfigInstanceDraft(instance).mcp.path, "/local-one/mcp");
    assertConfigIssue(
        () => parseConfigDraft({ instances: [{ ...instance, mcp: { contextMode: "explicit" } }] }),
        "parse",
        ["instances", 0, "mcp", "contextMode"],
        "config.field.unknown",
    );
});

test("Workspace switch defaults disabled without restoring persistent workspace path authority", () => {
    const instance = normalizeConfigInstanceDraft({
        name: "local-one",
        provider: "local",
    });

    assert.deepEqual(instance.workspace, { enabled: false, inlineToolCalls: false });
    const parsed = parseConfigDraft({
        instances: [
            {
                name: "workspace-disabled",
                provider: "local",
                workspace: { enabled: false },
            },
        ],
    });
    assert.equal(normalizeConfigDraft(parsed).instances[0]?.workspace.enabled, false);
    const patched = applyConfigInstancePatch(instance, {
        workspace: { enabled: false },
    });
    assert.equal(normalizeConfigInstanceDraft(patched).workspace.enabled, false);
    const optedIn = parseConfigDraft({
        instances: [
            {
                name: "inline-allowed",
                provider: "local",
                workspace: { enabled: true, inlineToolCalls: true },
            },
        ],
    });
    assert.equal(normalizeConfigDraft(optedIn).instances[0]?.workspace.inlineToolCalls, true);
    assert.equal(
        normalizeConfigInstanceDraft(
            applyConfigInstancePatch(instance, {
                workspace: { inlineToolCalls: true },
            }),
        ).workspace.inlineToolCalls,
        true,
    );
    assertConfigIssue(
        () =>
            parseConfigDraft({
                instances: [
                    {
                        name: "legacy-workspace",
                        provider: "local",
                        workspace: "/workspace",
                    },
                ],
            }),
        "parse",
        ["instances", 0, "workspace"],
        "config.type.object",
    );
});

test("top-level MCP rejects auth while instance MCP validates OAuth2 structure", () => {
    assertConfigIssue(
        () =>
            parseConfigDraft({
                instances: [
                    {
                        legacyField: true,
                        name: "local-one",
                        provider: "local",
                    },
                ],
            }),
        "parse",
        ["instances", 0, "legacyField"],
        "config.field.unknown",
    );
    assertConfigIssue(
        () => parseConfigDraft({ mcp: { auth: { mode: "oauth2" } } }),
        "parse",
        ["mcp", "auth"],
        "config.field.unknown",
    );
    assertConfigIssue(
        () =>
            parseConfigDraft({
                instances: [
                    {
                        mcp: {
                            auth: "token",
                            oauth2: { resourceName: "unexpected" },
                        },
                        name: "local-one",
                        provider: "local",
                    },
                ],
            }),
        "parse",
        ["instances", 0, "mcp", "oauth2"],
        "config.auth.unexpectedOauth2",
    );
    assertConfigIssue(
        () =>
            parseConfigDraft({
                instances: [
                    {
                        mcp: { auth: "token" },
                        name: "local-one",
                        provider: "local",
                    },
                ],
            }),
        "parse",
        ["instances", 0, "mcp", "token"],
        "config.auth.tokenRequired",
    );
    assertConfigIssue(
        () =>
            parseConfigDraft({
                instances: [
                    {
                        mcp: {
                            auth: "oauth2",
                            oauth2: {
                                issuer: "https://issuer.example",
                                resourceName: "aromatic",
                            },
                        },
                        name: "local-one",
                        provider: "local",
                    },
                ],
            }),
        "parse",
        ["instances", 0, "mcp", "oauth2", "issuer"],
        "config.field.unknown",
    );
});

test("global MCP OAuth2 approval token uses the same minimum secret strength", () => {
    const weak = normalizeConfigDraft({
        mcp: { oauth2: { approval: "token", token: "too-short" } },
    });
    assertConfigIssue(
        () => validateConfigSemantics(weak),
        "semantic",
        ["mcp", "oauth2", "token"],
        "config.auth.tokenWeak",
    );

    assertConfigIssue(
        () =>
            parseConfigDraft({
                mcp: {
                    oauth2: { approval: "tui", token: "unexpected" },
                },
            }),
        "parse",
        ["mcp", "oauth2", "token"],
        "config.oauth2.approvalTokenUnexpected",
    );
});

test("instance token auth requires a non-trivial configured secret", () => {
    const token = "0123456789abcdef0123456789abcdef";
    assert.deepEqual(
        normalizeConfigDraft({
            instances: [
                {
                    mcp: { auth: "token", token },
                    name: "local-one",
                    provider: "local",
                },
            ],
        }).instances[0]!.mcp.auth,
        { mode: "token", token },
    );

    const weak = normalizeConfigDraft({
        instances: [
            {
                mcp: {
                    auth: "token",
                    token: "too-short",
                },
                name: "local-one",
                provider: "local",
            },
        ],
    });
    assertConfigIssue(
        () => validateConfigSemantics(weak),
        "semantic",
        ["instances", 0, "mcp", "auth", "token"],
        "config.auth.tokenWeak",
    );
});

test("config normalization preserves per-instance extension toggles and omits empty maps", () => {
    const config = normalizeConfigDraft({
        instances: [
            {
                extensions: {
                    artifact: { enabled: false },
                    browser: { enabled: true },
                },
                name: "local-one",
                provider: "local",
            },
        ],
    });

    assert.deepEqual(config.instances[0]?.extensions, {
        artifact: { enabled: false },
        browser: { enabled: true },
    });

    const defaultInstance = normalizeConfigInstanceDraft({
        name: "default-model-extensions",
        provider: "local",
    });
    assert.equal(defaultInstance.extensions, undefined);

    const emptyOverrides = normalizeConfigInstanceDraft({
        extensions: {},
        name: "empty-overrides",
        provider: "local",
    });
    assert.equal(emptyOverrides.extensions, undefined);

    // Patching toggles individual overrides, deletes with null, or clears all with null.
    const patched = normalizeConfigInstanceDraft(
        applyConfigInstancePatch(config.instances[0]!, {
            extensions: {
                artifact: null,
                computer: { enabled: false },
            },
        }),
    );
    assert.deepEqual(patched.extensions, {
        browser: { enabled: true },
        computer: { enabled: false },
    });
    const cleared = normalizeConfigInstanceDraft(
        applyConfigInstancePatch(patched, { extensions: null }),
    );
    assert.equal(cleared.extensions, undefined);
});

test("execution config parses, clones, and sorts environment entries by order", () => {
    const parsed = parseConfigInstancePatch({
        execution: {
            environment: [
                { order: 9, name: "late", content: { value: [1, true] }, phase: "process" },
                { order: 2, name: "early", content: "export PATH=/bin" },
            ],
            sandbox: { name: "policy", content: { enabled: true } },
        },
    });
    const normalized = normalizeConfigInstanceDraft({
        name: "execution-config",
        provider: "local",
        execution: parsed.execution ?? undefined,
    });
    assert.deepEqual(
        normalized.execution?.environment?.map(({ order }) => order),
        [2, 9],
    );
    assert.deepEqual(normalized.execution?.sandbox, { name: "policy", content: { enabled: true } });
    assert.equal(
        configInstanceRequiresRestart({}, { execution: normalized.execution as never }),
        true,
    );
    assert.deepEqual(
        normalizeConfigInstanceDraft(applyConfigInstancePatch(normalized, { execution: null }))
            .execution,
        undefined,
    );
});

test("execution accepts empty JSON content for parameterless providers", () => {
    const instance = normalizeConfigInstanceDraft({
        name: "parameterless-direnv",
        provider: "local",
        execution: {
            environment: [{ order: 100, name: "direnv", content: {} }],
            sandbox: { name: "custom-sandbox", content: {} },
        },
    });
    assert.deepEqual(instance.execution?.environment?.[0]?.content, {});
    assert.deepEqual(instance.execution?.sandbox?.content, {});
});

test("execution config rejects invalid order, duplicate order, and invalid names", () => {
    for (const environment of [
        [{ order: 0, name: "good", content: "x" }],
        [
            { order: 1, name: "good", content: "x" },
            { order: 1, name: "also-good", content: "y" },
        ],
        [{ order: 1, name: "Bad_Name", content: "x" }],
        [{ order: 1, name: "good", content: "" }],
    ]) {
        assert.throws(
            () =>
                normalizeConfigInstanceDraft({
                    name: "invalid-execution",
                    provider: "local",
                    execution: { environment },
                }),
            ConfigInputError,
        );
    }
});

test("execution config validates built-in declarative sandbox content eagerly", () => {
    const valid = normalizeConfigInstanceDraft({
        name: "sandbox-valid",
        provider: "local",
        execution: {
            sandbox: {
                name: "auto",
                content: {
                    profile: "strict",
                    allowRead: ["${HOME}/docs"],
                    allowWrite: ["${WORKSPACE}/out"],
                    restrictNetwork: true,
                    allowTcpConnect: [443, 8443],
                    failClosed: true,
                },
            },
        },
    });
    assert.equal(valid.execution?.sandbox?.name, "auto");

    for (const sandbox of [
        { name: "auto", content: { allowWrites: ["/tmp/x"] } },
        { name: "landlock", content: { profile: "full-access" } },
        { name: "seatbelt", content: { allowTcpConnect: [0] } },
        { name: "landlock", content: { failClosed: "yes" } },
        { name: "bubblewrap", content: { args: [123] } },
    ]) {
        assert.throws(
            () =>
                normalizeConfigInstanceDraft({
                    name: "sandbox-invalid",
                    provider: "local",
                    execution: { sandbox: sandbox as never },
                }),
            ConfigInputError,
        );
    }
});

test("instance config rejects the retired mcp.tools policy field", () => {
    assert.throws(
        () =>
            parseConfigDraft({
                instances: [
                    {
                        mcp: { tools: { groups: ["file"] } },
                        name: "legacy-policy",
                        provider: "local",
                    },
                ],
            }),
        /mcp\.tools is not supported/u,
    );
});

test("config rejects invalid per-instance extension toggle ids during parsing and normalization", () => {
    assert.throws(
        () =>
            parseConfigDraft({
                instances: [
                    {
                        extensions: { bad_extension: { enabled: false } },
                        name: "bad-extension",
                        provider: "local",
                    },
                ],
            }),
        /must match/u,
    );
    assert.throws(
        () =>
            normalizeConfigDraft({
                instances: [
                    {
                        extensions: { bad_extension: { enabled: false } },
                        name: "bad-extension",
                        provider: "local",
                    },
                ],
            }),
        /must match/u,
    );
});

test("provider changes discard stale provider-specific fields before normalization", () => {
    const current = normalizeConfigInstanceDraft({
        name: "remote-one",
        provider: "ssh",
        ssh: { command: "ssh remote" },
    });
    const draft = applyConfigInstancePatch(current, {
        container: { mode: "preset", preset: "debian" },
        provider: "docker",
    });

    assert.equal(draft.provider, "docker");
    assert.equal(draft.ssh, undefined);
    assert.equal(draft.dockerBinary, undefined);
    assert.deepEqual(draft.container, { mode: "preset", preset: "debian" });

    const normalized = normalizeConfigInstanceDraft(draft);
    assert.equal(normalized.provider, "docker");
    assert.equal(normalized.container.mode, "preset");
});

test("semantic validation rejects duplicate names and mismatched instance MCP paths", () => {
    const duplicate = normalizeConfigDraft({
        instances: [
            { name: "local-one", provider: "local" },
            { name: "local-one", provider: "local" },
        ],
    });
    assertConfigIssue(
        () => validateConfigSemantics(duplicate),
        "semantic",
        ["instances", 1, "name"],
        "config.instance.duplicateName",
    );

    const wrongPath = normalizeConfigDraft({
        instances: [{ name: "local-one", provider: "local" }],
    });
    wrongPath.instances[0]!.mcp.path = "/wrong/mcp";
    assertConfigIssue(
        () => validateConfigSemantics(wrongPath),
        "semantic",
        ["instances", 0, "mcp", "path"],
        "config.instance.mcpPath",
    );
});

test("semantic validation permits explicitly exposed unauthenticated endpoints and validates reverse endpoints", () => {
    const publicWithoutAuth = normalizeConfigDraft({
        instances: [],
        mcp: {
            enabled: true,
            listenHost: "0.0.0.0",
            publicBaseUrl: "https://devshell.example",
        },
    });
    assert.doesNotThrow(() => validateConfigSemantics(publicWithoutAuth));

    const reverseWithoutMcp = normalizeConfigDraft({
        instances: [{ name: "reverse-one", provider: "reverse" }],
        mcp: { enabled: false, publicBaseUrl: null },
    });
    assertConfigIssue(
        () => validateConfigSemantics(reverseWithoutMcp),
        "semantic",
        ["mcp", "enabled"],
        "config.reverse.mcpRequired",
    );

    const reverseWithoutPublicBaseUrl = normalizeConfigDraft({
        instances: [{ name: "reverse-one", provider: "reverse" }],
        mcp: { enabled: true, publicBaseUrl: null },
    });
    assertConfigIssue(
        () => validateConfigSemantics(reverseWithoutPublicBaseUrl),
        "semantic",
        ["mcp", "publicBaseUrl"],
        "config.reverse.publicBaseUrlRequired",
    );
});

test("mcp.additionalBaseUrls parses, deduplicates, patches, and rejects invalid URLs", () => {
    const parsed = parseConfigGlobalDraft({
        mcp: {
            additionalBaseUrls: [
                " https://alt.example.com ",
                "http://10.50.250.105:17890",
                "https://alt.example.com",
            ],
            enabled: true,
            publicBaseUrl: "https://dev.example.com",
        },
    });
    const normalized = normalizeConfigDraft({ ...parsed, instances: [] });
    assert.deepEqual(normalized.mcp.additionalBaseUrls, [
        "https://alt.example.com",
        "http://10.50.250.105:17890",
    ]);
    assert.doesNotThrow(() => validateConfigSemantics(normalized));

    const cleared = normalizeConfigDraft({
        instances: [],
        mcp: applyConfigMcpPatch(normalized.mcp, { additionalBaseUrls: null }),
    });
    assert.equal(cleared.mcp.additionalBaseUrls, undefined);

    const invalidProtocol = normalizeConfigDraft({
        instances: [],
        mcp: {
            additionalBaseUrls: ["ftp://invalid.example.com"],
            enabled: true,
            publicBaseUrl: "https://dev.example.com",
        },
    });
    assertConfigIssue(
        () => validateConfigSemantics(invalidProtocol),
        "semantic",
        ["mcp", "additionalBaseUrls", 0],
        "config.url.protocol",
    );

    const withQuery = normalizeConfigDraft({
        instances: [],
        mcp: {
            additionalBaseUrls: ["https://alt.example.com?bad=1"],
            enabled: true,
            publicBaseUrl: "https://dev.example.com",
        },
    });
    assertConfigIssue(
        () => validateConfigSemantics(withQuery),
        "semantic",
        ["mcp", "additionalBaseUrls", 0],
        "config.url.invalid",
    );
});

test("instance config change semantics distinguish hot and restart-bound fields", () => {
    const previous = {
        logs: { retentionDays: 7 },
        provider: "local",
        workspace: { enabled: true },
    };
    const hot = {
        ...previous,
        workspace: { enabled: false },
    };
    const restart = {
        ...previous,
        logs: { retentionDays: 30 },
    };

    assert.deepEqual(configInstanceChangedPaths(previous, hot), ["workspace.enabled"]);
    assert.equal(configInstanceRequiresRestart(previous, hot), false);
    assert.deepEqual(configInstanceChangedPaths(previous, restart), ["logs.retentionDays"]);
    assert.equal(configInstanceRequiresRestart(previous, restart), true);
});

test("worker rebuilds track startup inputs but not remote ACL or reverse execution settings", () => {
    const previous = { provider: "local", security: { mode: "disabled" } };
    assert.equal(
        configInstanceRequiresRestart(previous, { ...previous, security: { mode: "workspace" } }),
        true,
    );
    assert.equal(
        configInstanceRequiresRestart(previous, {
            ...previous,
            security: { ...previous.security, remote: [] },
        }),
        false,
    );
    assert.equal(
        configInstanceRequiresRestart(previous, { ...previous, env: { PATH: "/bin" } }),
        true,
    );
    assert.equal(
        configInstanceRequiresRestart(previous, { ...previous, alerts: { intervalMs: 2000 } }),
        true,
    );
    const reverse = { ...previous, provider: "reverse" };
    assert.equal(
        configInstanceRequiresRestart(reverse, {
            ...reverse,
            execution: { sandbox: { name: "test" } },
        }),
        false,
    );
});

test("security.remote parses wildcard or array, normalizes defaults, validates entries, and drives ACL helpers", () => {
    const defaulted = normalizeConfigInstanceDraft({
        name: "local-one",
        provider: "local",
    });
    assert.deepEqual(defaulted.security, { mode: "disabled", remote: ["*"] });

    const wildcardString = parseConfigDraft({
        instances: [
            {
                name: "local-one",
                provider: "local",
                security: { remote: " * " },
            },
        ],
    });
    const normalizedWildcard = normalizeConfigDraft(wildcardString);
    assert.deepEqual(normalizedWildcard.instances[0]?.security.remote, ["*"]);
    validateConfigSemantics(normalizedWildcard);

    const allowlist = normalizeConfigDraft(
        parseConfigDraft({
            instances: [
                {
                    name: "local-one",
                    provider: "local",
                    security: {
                        mode: "workspace",
                        remote: [" remote-a ", "remote-b", "remote-a"],
                    },
                },
            ],
        }),
    );
    assert.deepEqual(allowlist.instances[0]?.security, {
        mode: "workspace",
        remote: ["remote-a", "remote-b"],
    });
    validateConfigSemantics(allowlist);

    const collapsed = normalizeConfigInstanceDraft({
        name: "local-one",
        provider: "local",
        security: { remote: ["remote-a", "*"] },
    });
    assert.deepEqual(collapsed.security.remote, ["*"]);

    const deniedPatch = applyConfigInstancePatch(defaulted, {
        security: { remote: [] },
    });
    const normalizedDenied = normalizeConfigInstanceDraft(deniedPatch);
    assert.deepEqual(normalizedDenied.security.remote, []);

    const view = toConfigView({
        ...allowlist,
        instances: [normalizedDenied],
    });
    assert.deepEqual(view.instances[0]?.security, {
        effectiveMode: "disabled",
        mode: "disabled",
        remote: [],
    });

    assert.equal(isRemoteInstanceAllowed("local-one", "local-one", []), true);
    assert.equal(isRemoteInstanceAllowed("local-one", "remote-a", []), false);
    assert.equal(isRemoteInstanceAllowed("local-one", "remote-a", ["remote-a"]), true);
    assert.equal(isRemoteInstanceAllowed("local-one", "remote-b", ["remote-a"]), false);
    assert.equal(isRemoteInstanceAllowed("local-one", "remote-b", ["*"]), true);
    assert.equal(hasRemoteInstanceAccess([]), false);
    assert.equal(hasRemoteInstanceAccess(["remote-a"]), true);

    // Mounted [security.control].instances: defaults, explicit overrides, wildcard expansion, and subset guard.
    assert.deepEqual(resolveInstanceControlPermissions({ remote: ["*"] }), ["create"]);
    assert.deepEqual(resolveInstanceControlPermissions({ remote: ["remote-a"] }), []);
    assert.deepEqual(resolveInstanceControlPermissions({ remote: [] }), []);
    assert.deepEqual(
        resolveInstanceControlPermissions({
            control: { instances: [] },
            remote: ["*"],
        }),
        [],
    );
    assert.deepEqual(
        resolveInstanceControlPermissions({
            control: { instances: ["create", "disable", "enable"] },
            remote: ["remote-a"],
        }),
        ["create", "disable", "enable"],
    );
    assert.equal(
        isInstanceControlOperationAllowed(
            { control: { instances: ["disable"] }, remote: ["remote-a"] },
            "disable",
        ),
        true,
    );
    assert.equal(
        isInstanceControlOperationAllowed(
            { control: { instances: ["disable"] }, remote: ["remote-a"] },
            "delete",
        ),
        false,
    );
    assert.equal(isRemoteAclSubsetOf(undefined, ["*"]), true);
    assert.equal(isRemoteAclSubsetOf(undefined, ["remote-a"]), false);
    assert.equal(isRemoteAclSubsetOf(["*"], ["remote-a"]), false);
    assert.equal(isRemoteAclSubsetOf(["remote-a"], ["remote-a", "remote-b"]), true);
    assert.equal(isRemoteAclSubsetOf(["remote-c"], ["remote-a"]), false);

    const parsedControl = parseConfigDraft({
        instances: [
            {
                name: "local-one",
                provider: "local",
                security: {
                    control: { instances: "*" },
                    mode: "workspace",
                    remote: ["remote-a"],
                },
            },
        ],
    });
    const normalizedControl = normalizeConfigDraft(parsedControl);
    assert.deepEqual(normalizedControl.instances[0]?.security.control?.instances, [
        "create",
        "delete",
        "disable",
        "enable",
        "rename",
        "update",
    ]);
    const clearedPatch = parseConfigInstancePatch({
        security: { control: null },
    });
    const cleared = applyConfigInstancePatch(normalizedControl.instances[0]!, clearedPatch);
    assert.equal(cleared.security?.control, undefined);
    assertConfigIssue(
        () =>
            parseConfigDraft({
                instances: [
                    {
                        name: "local-one",
                        provider: "local",
                        security: {
                            control: { instances: ["purge-everything" as never] },
                        },
                    },
                ],
            }),
        "parse",
        ["instances", 0, "security", "control", "instances", 0],
        "config.security.controlInstancesInvalid",
    );

    assertConfigIssue(
        () =>
            parseConfigDraft({
                instances: [
                    {
                        name: "local-one",
                        provider: "local",
                        security: { remote: "remote-a" },
                    },
                ],
            }),
        "parse",
        ["instances", 0, "security", "remote"],
        "config.security.remoteInvalid",
    );

    assertConfigIssue(
        () =>
            validateConfigSemantics(
                normalizeConfigDraft(
                    parseConfigDraft({
                        instances: [
                            {
                                name: "local-one",
                                provider: "local",
                                security: { remote: ["prod-*"] },
                            },
                        ],
                    }),
                ),
            ),
        "semantic",
        ["instances", 0, "security", "remote", 0],
        "config.security.remoteInvalid",
    );
});

test("instance description and tags parse, normalize, clear via patch, and validate", () => {
    const parsed = parseConfigDraft({
        instances: [
            {
                description: "  Production web node  ",
                name: "prod-web-1",
                provider: "local",
                tags: [" prod ", "web", "prod", "us-east/a"],
            },
        ],
    });
    const normalized = normalizeConfigDraft(parsed);
    validateConfigSemantics(normalized);
    assert.equal(normalized.instances[0]?.description, "Production web node");
    assert.deepEqual(normalized.instances[0]?.tags, ["prod", "web", "us-east/a"]);

    const cleared = normalizeConfigInstanceDraft(
        applyConfigInstancePatch(
            normalized.instances[0]!,
            parseConfigInstancePatch({ description: null, tags: null }),
        ),
    );
    assert.equal(cleared.description, undefined);
    assert.equal(cleared.tags, undefined);

    assertConfigIssue(
        () =>
            validateConfigSemantics(
                normalizeConfigDraft(
                    parseConfigDraft({
                        instances: [
                            {
                                name: "bad-tag",
                                provider: "local",
                                tags: ["bad tag"],
                            },
                        ],
                    }),
                ),
            ),
        "semantic",
        ["instances", 0, "tags", 0],
        "config.instance.tagInvalid",
    );

    assertConfigIssue(
        () =>
            validateConfigSemantics(
                normalizeConfigDraft(
                    parseConfigDraft({
                        instances: [
                            {
                                description: "x".repeat(257),
                                name: "long-desc",
                                provider: "local",
                            },
                        ],
                    }),
                ),
            ),
        "semantic",
        ["instances", 0, "description"],
        "config.instance.descriptionTooLong",
    );
});

test("ApprovalPolicyRuleSchema accepts web and extension sources matching Policy.ts", () => {
    const parsed = normalizeConfigDraft(
        parseConfigDraft({
            instances: [
                {
                    approvalPolicy: {
                        mode: "ask",
                        rules: [
                            {
                                decision: "allow",
                                match: "exact",
                                source: "web",
                                toolName: "file_read",
                            },
                            { decision: "deny", match: "exact", source: "extension" },
                        ],
                    },
                    name: "local-one",
                    provider: "local",
                },
            ],
        }),
    );
    validateConfigSemantics(parsed);
    assert.deepEqual(
        parsed.instances[0]?.approvalPolicy?.rules?.map((rule) => rule.source),
        ["web", "extension"],
    );
});

test("Zod config schema emits Draft 2020-12 JSON Schema for core and individual sections", () => {
    assert.equal(CONTROL_CONFIG_CORE_JSON_SCHEMA.type, "object");
    assert.equal(CONTROL_CONFIG_CORE_JSON_SCHEMA.additionalProperties, false);
    const props = CONTROL_CONFIG_CORE_JSON_SCHEMA.properties as Record<string, unknown>;
    assert.deepEqual(Object.keys(props).sort(), ["control", "instances", "mcp", "network", "web"]);

    const fullCopy = getControlConfigCoreJsonSchema();
    assert.deepEqual(fullCopy, CONTROL_CONFIG_CORE_JSON_SCHEMA);
    assert.notEqual(fullCopy, CONTROL_CONFIG_CORE_JSON_SCHEMA);

    const webSchema = getControlConfigCoreJsonSchema("web");
    assert.equal(webSchema.type, "object");
    assert.equal(webSchema.additionalProperties, false);
    assert.ok("listenPort" in (webSchema.properties as Record<string, unknown>));

    const instanceSchema = getControlConfigCoreJsonSchema("instance");
    assert.equal(instanceSchema.type, "object");
    assert.ok("provider" in (instanceSchema.properties as Record<string, unknown>));
});

function assertConfigIssue(
    action: () => unknown,
    phase: "normalize" | "parse" | "semantic",
    path: readonly (number | string)[],
    code: string,
): void {
    assert.throws(action, (error: unknown) => {
        assert.ok(error instanceof ConfigInputError);
        assert.equal(error.issue.phase, phase);
        assert.deepEqual(error.issue.path, path);
        assert.equal(error.issue.code, code);
        return true;
    });
}
