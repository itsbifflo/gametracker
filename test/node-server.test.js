import assert from "node:assert/strict";
import { Readable } from "node:stream";
import test from "node:test";

process.env.PUBLIC_URL = "http://games.example.test";
process.env.TWITCH_CLIENT_ID = "";
process.env.TWITCH_CLIENT_SECRET = "";

const { handleRequest } = await import("../server/node/index.js");
const { createPublicConfig, loadServerConfig } = await import("../server/node/config.js");

function createRequest(pathname, { method = "GET", body = "", origin } = {}) {
  const request = Readable.from(body ? [Buffer.from(body)] : []);
  request.url = pathname;
  request.method = method;
  request.headers = {
    host: "games.example.test",
    ...(origin ? { origin } : {})
  };
  request.socket = { remoteAddress: "127.0.0.1" };
  return request;
}

function createResponse() {
  return {
    body: Buffer.alloc(0),
    headers: {},
    headersSent: false,
    status: null,
    writeHead(status, headers) {
      this.status = status;
      this.headers = headers;
      this.headersSent = true;
    },
    end(body) {
      this.body = body ? Buffer.from(body) : Buffer.alloc(0);
    }
  };
}

test("portable server serves the local-first app in degraded mode", async () => {
  const healthResponse = createResponse();
  await handleRequest(createRequest("/healthz"), healthResponse);
  const health = JSON.parse(healthResponse.body);
  assert.equal(healthResponse.status, 200);
  assert.equal(health.status, "degraded");
  assert.equal(health.gameData, "not_configured");
  assert.equal("version" in health, false);

  const configResponse = createResponse();
  await handleRequest(createRequest("/config.js"), configResponse);
  const runtimeConfig = configResponse.body.toString("utf8");
  assert.match(runtimeConfig, /"apiUrl":"\/api\/igdb"/);
  assert.doesNotMatch(runtimeConfig, /TWITCH_CLIENT_SECRET/);

  const indexResponse = createResponse();
  await handleRequest(createRequest("/"), indexResponse);
  assert.equal(indexResponse.status, 200);
  assert.ok(indexResponse.body.toString("utf8").includes(
    "http://games.example.test/assets/preview.png"
  ));

  const apiResponse = createResponse();
  const originalConsoleError = console.error;
  console.error = () => {};
  try {
    await handleRequest(createRequest("/api/igdb", {
      method: "POST",
      origin: "http://games.example.test",
      body: "fields name; limit 1;"
    }), apiResponse);
  } finally {
    console.error = originalConsoleError;
  }
  assert.equal(apiResponse.status, 503);
  assert.equal(JSON.parse(apiResponse.body).code, "service_not_configured");
});

test("portable server does not expose backend files through encoded traversal", async () => {
  const response = createResponse();
  await handleRequest(
    createRequest("/assets/%2e%2e%2fserver/node/config.js"),
    response
  );

  assert.equal(response.status, 302);
  assert.equal(response.headers.Location, "/");
  assert.equal(response.body.length, 0);
});

test("portable server publishes only public browser configuration", () => {
  assert.deepEqual(createPublicConfig(), {
    apiUrl: "/api/igdb"
  });
});

test("portable config errors name the invalid environment setting", () => {
  assert.throws(
    () => loadServerConfig({ PUBLIC_URL: "not a URL" }),
    { message: "PUBLIC_URL must be a valid absolute URL." }
  );
  assert.throws(
    () => loadServerConfig({ PUBLIC_URL: "ftp://games.example.test" }),
    { message: "PUBLIC_URL must use http or https." }
  );
  assert.throws(
    () => loadServerConfig({ PUBLIC_URL: "https://games.example.test/path" }),
    { message: "PUBLIC_URL must not include a path, query, or fragment." }
  );
  assert.throws(
    () => loadServerConfig({ PORT: "70000" }),
    { message: "PORT must be a positive integer no greater than 65535." }
  );
  assert.throws(
    () => loadServerConfig({ TRUST_PROXY: "sometimes" }),
    { message: "TRUST_PROXY must be true or false." }
  );
});
