import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const agentDir = await mkdtemp(path.join(os.tmpdir(), "pi-web-open-in-explorer-agent-"));
process.env.PI_CODING_AGENT_DIR = agentDir;

const jiti = createJiti(import.meta.url, {
  alias: { "@": process.cwd() },
  interopDefault: true,
  moduleCache: false,
});
const { GET, POST } = await jiti.import("./route.ts");

test.after(() => rm(agentDir, { recursive: true, force: true }));

function withEnv(t, overrides) {
  const previous = new Map();
  for (const [key, value] of Object.entries(overrides)) {
    previous.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  t.after(() => {
    for (const [key, value] of previous.entries()) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

function open(cwd, host = "localhost:30141", extraHeaders = {}) {
  return POST(new Request("http://localhost/api/open-in-explorer", {
    method: "POST",
    headers: { "Content-Type": "application/json", Host: host, ...extraHeaders },
    body: JSON.stringify({ cwd }),
  }));
}

function availability(host = "localhost:30141", extraHeaders = {}) {
  return GET(new Request("http://localhost/api/open-in-explorer", {
    method: "GET",
    headers: { Host: host, ...extraHeaders },
  }));
}

test("direct local standalone requests remain supported and reach the allowed-roots check", async (t) => {
  withEnv(t, { PI_WEB_TRUST_PROXY: undefined });
  const outside = await mkdtemp(path.join(os.tmpdir(), "pi-web-open-in-explorer-outside-"));
  t.after(() => rm(outside, { recursive: true, force: true }));

  for (const host of ["localhost:30141", "127.0.0.1:30141", "[::1]:30141"]) {
    const getRes = await availability(host);
    assert.equal(getRes.status, 200);
    const getData = await getRes.json();
    assert.equal(getData.supported, true, host);
    assert.equal(getData.reason, null, host);
  }

  // Existing and missing paths answer the same, so the route is no existence oracle.
  for (const cwd of [outside, path.join(outside, "missing")]) {
    const response = await open(cwd, "127.0.0.1:30141");
    assert.equal(response.status, 403);
    assert.deepEqual(await response.json(), { error: "access-denied" });
  }
});

test("refuses requests that are not addressed to this machine", async (t) => {
  withEnv(t, { PI_WEB_TRUST_PROXY: undefined });

  const getRes = await availability("192.168.1.20:30141");
  assert.equal(getRes.status, 200);
  const getData = await getRes.json();
  assert.equal(getData.supported, false);
  assert.equal(getData.reason, "remote");

  const response = await open(os.tmpdir(), "192.168.1.20:30141");
  assert.equal(response.status, 403);
  const body = await response.json();
  assert.equal(body.error, "remote");
  assert.match(body.message, /proxied|remote/i);
});

test("refuses requests proxied through Control via x-forwarded-prefix even with loopback Host", async (t) => {
  withEnv(t, { PI_WEB_TRUST_PROXY: "1" });
  const headers = { "x-forwarded-prefix": "/web/extensions/agent" };

  const getRes = await availability("127.0.0.1:30141", headers);
  assert.equal(getRes.status, 200);
  const getData = await getRes.json();
  assert.equal(getData.supported, false);
  assert.equal(getData.reason, "remote");

  const postRes = await open(os.tmpdir(), "127.0.0.1:30141", headers);
  assert.equal(postRes.status, 403);
  const body = await postRes.json();
  assert.equal(body.error, "remote");
  assert.match(body.message, /proxied|remote/i);
});

test("refuses requests with x-forwarded-prefix even when PI_WEB_TRUST_PROXY is unset", async (t) => {
  withEnv(t, { PI_WEB_TRUST_PROXY: undefined });

  const postRes = await open(os.tmpdir(), "127.0.0.1:30141", {
    "x-forwarded-prefix": "/web/extensions/agent",
  });
  assert.equal(postRes.status, 403);
  const body = await postRes.json();
  assert.equal(body.error, "remote");
  assert.match(body.message, /proxied|remote/i);
});

test("refuses requests with non-loopback x-forwarded-host or x-forwarded-for", async (t) => {
  withEnv(t, { PI_WEB_TRUST_PROXY: "1" });

  const cases = [
    { "x-forwarded-host": "dev.example.com" },
    { "x-forwarded-host": "127.0.0.1:30141, 192.168.1.20:30141" },
    { "x-forwarded-for": "203.0.113.42" },
    { "x-forwarded-for": "203.0.113.42, 127.0.0.1" },
    { forwarded: "for=203.0.113.42;proto=https" },
    { forwarded: "for=127.0.0.1;host=dev.example.com" },
    { forwarded: "for=unknown" },
  ];

  for (const headers of cases) {
    const getRes = await availability("127.0.0.1:30141", headers);
    const getData = await getRes.json();
    assert.equal(getData.supported, false, JSON.stringify(headers));
    assert.equal(getData.reason, "remote", JSON.stringify(headers));

    const postRes = await open(os.tmpdir(), "127.0.0.1:30141", headers);
    assert.equal(postRes.status, 403, JSON.stringify(headers));
    const body = await postRes.json();
    assert.equal(body.error, "remote", JSON.stringify(headers));
    assert.match(body.message, /proxied|remote/i, JSON.stringify(headers));
  }
});

test("refuses PI_WEB_TRUST_PROXY=1 requests without verifiable loopback forwarding headers", async (t) => {
  withEnv(t, { PI_WEB_TRUST_PROXY: "1" });

  const getRes = await availability("127.0.0.1:30141");
  const getData = await getRes.json();
  assert.equal(getData.supported, false);
  assert.equal(getData.reason, "remote");

  const postRes = await open(os.tmpdir(), "127.0.0.1:30141");
  assert.equal(postRes.status, 403);
  const body = await postRes.json();
  assert.equal(body.error, "remote");
  assert.match(body.message, /proxied|remote/i);
});

test("allows PI_WEB_TRUST_PROXY=1 requests when forwarded headers verify loopback without x-forwarded-prefix", async (t) => {
  withEnv(t, { PI_WEB_TRUST_PROXY: "1" });
  const outside = await mkdtemp(path.join(os.tmpdir(), "pi-web-open-in-explorer-outside-"));
  t.after(() => rm(outside, { recursive: true, force: true }));

  const headers = {
    "x-forwarded-host": "localhost:8080",
    "x-forwarded-for": "::1, 127.0.0.1",
  };
  const getRes = await availability("127.0.0.1:30141", headers);
  const getData = await getRes.json();
  assert.equal(getData.supported, true);
  assert.equal(getData.reason, null);

  const postRes = await open(outside, "127.0.0.1:30141", headers);
  assert.equal(postRes.status, 403);
  assert.deepEqual(await postRes.json(), { error: "access-denied" });
});

test("a reveal is checked against the allowed roots as an open is", async (t) => {
  withEnv(t, { PI_WEB_TRUST_PROXY: undefined });
  const outside = await mkdtemp(path.join(os.tmpdir(), "pi-web-open-in-explorer-outside-"));
  t.after(() => rm(outside, { recursive: true, force: true }));
  const response = await POST(new Request("http://localhost/api/open-in-explorer", {
    method: "POST",
    headers: { "Content-Type": "application/json", Host: "localhost:30141" },
    body: JSON.stringify({ reveal: path.join(outside, "a.txt") }),
  }));
  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), { error: "access-denied" });
});
