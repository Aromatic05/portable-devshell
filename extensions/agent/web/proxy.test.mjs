import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";
import { NextRequest } from "next/server.js";

const jiti = createJiti(import.meta.url, {
  alias: { "@": process.cwd() },
  interopDefault: true,
  moduleCache: false,
});
const { proxy } = await jiti.import("./proxy.ts");
const { createWebSessionToken } = await jiti.import("./lib/web-auth.ts");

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

function makeRequest(urlPath, { basePath, headers = {} } = {}) {
  return new NextRequest(`http://localhost${urlPath}`, {
    headers: { Host: "localhost", ...headers },
    ...(basePath ? { nextConfig: { basePath } } : {}),
  });
}

test("redirects stay at root when no basePath is configured", (t) => {
  withEnv(t, { PI_WEB_PASSWORD: undefined, PI_WEB_BASE_PATH: undefined });
  const loginWithoutPassword = proxy(makeRequest("/login"));
  assert.equal(loginWithoutPassword.status, 307);
  assert.equal(loginWithoutPassword.headers.get("location"), "http://localhost/");

  process.env.PI_WEB_PASSWORD = "secret";
  const unauthedRoot = proxy(makeRequest("/"));
  assert.equal(unauthedRoot.status, 307);
  assert.equal(unauthedRoot.headers.get("location"), "http://localhost/login");

  const unauthedWithQuery = proxy(makeRequest("/?session=abc"));
  assert.equal(unauthedWithQuery.status, 307);
  assert.equal(
    unauthedWithQuery.headers.get("location"),
    "http://localhost/login?next=%2F%3Fsession%3Dabc",
  );

  const token = createWebSessionToken("secret");
  const authedLogin = proxy(makeRequest("/login", { headers: { Cookie: `pi_web_session=${token}` } }));
  assert.equal(authedLogin.status, 307);
  assert.equal(authedLogin.headers.get("location"), "http://localhost/");
});

test("redirects preserve request.nextUrl.basePath", (t) => {
  const basePath = "/web/extensions/agent";
  withEnv(t, { PI_WEB_PASSWORD: undefined, PI_WEB_BASE_PATH: undefined });

  const loginWithoutPassword = proxy(makeRequest(`${basePath}/login`, { basePath }));
  assert.equal(loginWithoutPassword.status, 307);
  assert.equal(loginWithoutPassword.headers.get("location"), `http://localhost${basePath}/`);

  process.env.PI_WEB_PASSWORD = "secret";
  const unauthedRoot = proxy(makeRequest(`${basePath}/`, { basePath }));
  assert.equal(unauthedRoot.status, 307);
  assert.equal(unauthedRoot.headers.get("location"), `http://localhost${basePath}/login`);

  const unauthedWithQuery = proxy(makeRequest(`${basePath}/?session=abc`, { basePath }));
  assert.equal(unauthedWithQuery.status, 307);
  assert.equal(
    unauthedWithQuery.headers.get("location"),
    `http://localhost${basePath}/login?next=${encodeURIComponent(`${basePath}/?session=abc`)}`,
  );

  const token = createWebSessionToken("secret");
  const authedLogin = proxy(
    makeRequest(`${basePath}/login`, {
      basePath,
      headers: { Cookie: `pi_web_session=${token}` },
    }),
  );
  assert.equal(authedLogin.status, 307);
  assert.equal(authedLogin.headers.get("location"), `http://localhost${basePath}/`);
});

test("redirects fall back to normalized PI_WEB_BASE_PATH when request.nextUrl.basePath is empty", (t) => {
  withEnv(t, {
    PI_WEB_PASSWORD: undefined,
    PI_WEB_BASE_PATH: "/web/extensions/agent/",
  });

  const loginWithoutPassword = proxy(makeRequest("/login"));
  assert.equal(loginWithoutPassword.status, 307);
  assert.equal(loginWithoutPassword.headers.get("location"), "http://localhost/web/extensions/agent/");

  process.env.PI_WEB_PASSWORD = "secret";
  const unauthedWithQuery = proxy(makeRequest("/?session=xyz"));
  assert.equal(unauthedWithQuery.status, 307);
  assert.equal(
    unauthedWithQuery.headers.get("location"),
    `http://localhost/web/extensions/agent/login?next=${encodeURIComponent("/web/extensions/agent/?session=xyz")}`,
  );

  const token = createWebSessionToken("secret");
  const authedLogin = proxy(makeRequest("/login", { headers: { Cookie: `pi_web_session=${token}` } }));
  assert.equal(authedLogin.status, 307);
  assert.equal(authedLogin.headers.get("location"), "http://localhost/web/extensions/agent/");

  process.env.PI_WEB_BASE_PATH = "/";
  const rootSlashLogin = proxy(makeRequest("/login", { headers: { Cookie: `pi_web_session=${token}` } }));
  assert.equal(rootSlashLogin.status, 307);
  assert.equal(rootSlashLogin.headers.get("location"), "http://localhost/");
});

test("enforces PI_WEB_GATEWAY_TOKEN via header or Basic devshell:<token> for pages and API routes", (t) => {
  const gatewayToken = "a".repeat(64);
  withEnv(t, {
    PI_WEB_GATEWAY_TOKEN: gatewayToken,
    PI_WEB_PASSWORD: undefined,
    PI_WEB_BASE_PATH: "/web/extensions/agent",
  });

  // Missing token -> 401 on page and API
  assert.equal(proxy(makeRequest("/")).status, 401);
  assert.equal(proxy(makeRequest("/api/home")).status, 401);

  // Wrong token -> 401
  assert.equal(
    proxy(makeRequest("/api/home", { headers: { "x-devshell-gateway-token": "wrong" } })).status,
    401,
  );
  const wrongBasic = Buffer.from(`devshell:wrong`).toString("base64");
  assert.equal(
    proxy(makeRequest("/api/home", { headers: { Authorization: `Basic ${wrongBasic}` } })).status,
    401,
  );
  const wrongUserBasic = Buffer.from(`other:${gatewayToken}`).toString("base64");
  assert.equal(
    proxy(makeRequest("/api/home", { headers: { Authorization: `Basic ${wrongUserBasic}` } })).status,
    401,
  );

  // Valid x-devshell-gateway-token header -> passes (200 NextResponse.next())
  assert.equal(
    proxy(makeRequest("/api/home", { headers: { "x-devshell-gateway-token": gatewayToken } })).status,
    200,
  );
  assert.equal(
    proxy(makeRequest("/", { headers: { "x-devshell-gateway-token": gatewayToken } })).status,
    200,
  );

  // Valid Authorization: Basic devshell:<token> -> passes (200 NextResponse.next())
  const validBasic = Buffer.from(`devshell:${gatewayToken}`).toString("base64");
  assert.equal(
    proxy(makeRequest("/api/home", { headers: { Authorization: `Basic ${validBasic}` } })).status,
    200,
  );
  assert.equal(
    proxy(makeRequest("/", { headers: { Authorization: `Basic ${validBasic}` } })).status,
    200,
  );
});
