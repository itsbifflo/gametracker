import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import worker, {
  IgdbGatewayCoordinator,
  cacheTtlForQuery,
  normalizeQuery,
  validateQuery
} from "../worker/src/index.js";
import { MAX_QUERY_BYTES } from "../server/igdb/gateway.js";

const API_URL = "https://gametracker.bifflo.com/api/igdb";

function createIgdbRequest() {
  return new Request(API_URL, {
    method: "POST",
    headers: { "Content-Type": "text/plain" },
    body: "fields name; limit 50;"
  });
}

async function readError(response) {
  return (await response.json()).error;
}

async function waitForCondition(condition, message) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (condition()) return;
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.fail(message);
}

async function withFakeCache(defaultCache, operation) {
  const originalDescriptor = Object.getOwnPropertyDescriptor(
    globalThis,
    "caches"
  );
  Object.defineProperty(globalThis, "caches", {
    configurable: true,
    writable: true,
    value: { default: defaultCache }
  });

  try {
    return await operation();
  } finally {
    if (originalDescriptor) {
      Object.defineProperty(globalThis, "caches", originalDescriptor);
    } else {
      delete globalThis.caches;
    }
  }
}

function createFreshCoordinatorResponse() {
  return new Response("[]", {
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "public, max-age=0, s-maxage=3600",
      "X-GameTracker-Cache": "MISS",
      "X-GameTracker-Fetched-At": "1787443200"
    }
  });
}

test("normalizes equivalent query whitespace", () => {
  assert.equal(
    normalizeQuery("\n fields name;\n  where id = 42; \n"),
    "fields name; where id = 42;"
  );
});

test("accepts the app's supported query statements", () => {
  const query = 'fields name, cover.url; search "Pokémon"; limit 50; offset 0;';
  assert.equal(validateQuery(query), null);
});

test("rejects unsupported statements and oversized result limits", () => {
  assert.match(validateQuery("fields *; exclude name;"), /unsupported statement/);
  assert.match(validateQuery("fields name; limit 500;"), /cannot exceed 50/);
  assert.match(
    validateQuery('fields name; search "Portal"; search "Halo"; limit 50;'),
    /search statement is invalid/
  );
});

test("rejects malformed or repeated pagination statements", () => {
  assert.match(
    validateQuery("fields name; limit 10; limit 50;"),
    /query limit is invalid/
  );
  assert.match(validateQuery("fields name; limit many;"), /query limit is invalid/);
  assert.match(validateQuery("fields name; offset -1;"), /query offset is invalid/);
  assert.match(
    validateQuery("fields name; offset 0; offset 50;"),
    /query offset is invalid/
  );
});

test("assigns longer TTLs to stable game details", () => {
  assert.equal(cacheTtlForQuery("fields name; where id = 42;"), 7 * 24 * 60 * 60);
  assert.equal(cacheTtlForQuery('fields name; search "Portal";'), 6 * 60 * 60);
  assert.equal(cacheTtlForQuery("fields name; sort rating_count desc;"), 6 * 60 * 60);
});

test("allows cache revalidation headers in cross-origin requests", async () => {
  const previewOrigin = "https://a1b2c3d4-gametracker.bifflo.workers.dev";
  const request = new Request(
    API_URL,
    {
      method: "OPTIONS",
      headers: {
        "Origin": previewOrigin,
        "Access-Control-Request-Headers": "content-type,cache-control"
      }
    }
  );

  const response = await worker.fetch(request, {
    PREVIEW_WORKER_HOST: "gametracker.bifflo.workers.dev"
  }, {});

  assert.equal(response.status, 204);
  assert.equal(response.headers.get("Access-Control-Allow-Origin"), previewOrigin);
  assert.match(response.headers.get("Access-Control-Allow-Headers"), /Cache-Control/);
  assert.match(
    response.headers.get("Access-Control-Expose-Headers"),
    /X-GameTracker-Fetched-At/
  );
});

test("routes the official API under gametracker.bifflo.com without workers.dev", () => {
  const workerConfig = JSON.parse(
    readFileSync(new URL("../worker/wrangler.jsonc", import.meta.url), "utf8")
  );
  const officialConfig = readFileSync(
    new URL("../cloudflare/config.official.js", import.meta.url),
    "utf8"
  );
  const headersConfig = readFileSync(
    new URL("../cloudflare/_headers", import.meta.url),
    "utf8"
  );

  assert.equal(workerConfig.workers_dev, false);
  assert.deepEqual(workerConfig.routes, [{
    pattern: "gametracker.bifflo.com/api/*",
    zone_name: "bifflo.com"
  }]);
  assert.match(officialConfig, /apiUrl:\s*'https:\/\/gametracker\.bifflo\.com\/api\/igdb'/);
  assert.match(headersConfig, /connect-src[^;\n]*https:\/\/gametracker\.bifflo\.com\b/);
  assert.doesNotMatch(headersConfig, /gametracker-api\.bifflo\.workers\.dev/);
});

test("allows only this frontend Worker's versioned preview origins", async () => {
  const env = {
    PREVIEW_WORKER_HOST: "gametracker.bifflo.workers.dev"
  };
  const allowedOrigins = [
    "https://a1b2c3d4-gametracker.bifflo.workers.dev",
    "https://feature-search-gametracker.bifflo.workers.dev"
  ];

  for (const origin of allowedOrigins) {
    const response = await worker.fetch(new Request(
      API_URL,
      { method: "OPTIONS", headers: { Origin: origin } }
    ), env, {});

    assert.equal(response.status, 204);
    assert.equal(response.headers.get("Access-Control-Allow-Origin"), origin);
  }

  const rejectedOrigins = [
    "https://gametracker.bifflo.workers.dev",
    "http://a1b2c3d4-gametracker.bifflo.workers.dev",
    "https://a1b2c3d4-gametracker.bifflo.workers.dev.example.com",
    "https://a1b2c3d4-other-worker.bifflo.workers.dev"
  ];

  for (const origin of rejectedOrigins) {
    const response = await worker.fetch(new Request(
      API_URL,
      { method: "OPTIONS", headers: { Origin: origin } }
    ), env, {});

    assert.equal(response.status, 403);
    assert.equal(response.headers.get("Access-Control-Allow-Origin"), null);
  }
});

test("keeps missing Worker credentials out of the public response", async () => {
  const originalConsoleError = console.error;
  const logs = [];
  console.error = value => logs.push(value);

  try {
    const response = await worker.fetch(createIgdbRequest(), {}, {});

    assert.equal(response.status, 503);
    assert.equal(
      await readError(response),
      "IGDB credentials are not configured."
    );
    assert.deepEqual(logs, [{
      event: "igdb_credentials_missing"
    }]);
  } finally {
    console.error = originalConsoleError;
  }
});

test("rejects oversized Worker request streams before an upstream attempt", async () => {
  let coordinatorCalls = 0;
  const origin = "https://gametracker.bifflo.com";
  const response = await worker.fetch(new Request(
    API_URL,
    {
      method: "POST",
      headers: {
        "Content-Type": "text/plain",
        "Origin": origin
      },
      body: "x".repeat(MAX_QUERY_BYTES + 1)
    }
  ), {
    ALLOWED_ORIGINS: origin,
    TWITCH_CLIENT_ID: "client",
    TWITCH_CLIENT_SECRET: "secret",
    CLIENT_RATE_LIMITER: { limit: async () => ({ success: true }) },
    IGDB_COORDINATOR: {
      getByName() {
        coordinatorCalls += 1;
        throw new Error("Oversized requests must not enter the coordinator.");
      }
    }
  }, {});

  assert.equal(response.status, 413);
  assert.equal(response.headers.get("Access-Control-Allow-Origin"), origin);
  assert.equal((await response.json()).code, "request_too_large");
  assert.equal(coordinatorCalls, 0);
});

test("returns the approved rate-limit and busy responses", async () => {
  const credentials = {
    TWITCH_CLIENT_ID: "client",
    TWITCH_CLIENT_SECRET: "secret"
  };
  const rateLimited = await worker.fetch(createIgdbRequest(), {
    ...credentials,
    CLIENT_RATE_LIMITER: { limit: async () => ({ success: false }) }
  }, {});

  assert.equal(rateLimited.status, 429);
  assert.equal(await readError(rateLimited), "Too many requests. Try again later.");

  let cacheMatches = 0;
  await withFakeCache({
    async match() {
      cacheMatches += 1;
      return null;
    }
  }, async () => {
    const busy = await worker.fetch(createIgdbRequest(), {
      ...credentials,
      CLIENT_RATE_LIMITER: { limit: async () => ({ success: true }) },
      IGDB_COORDINATOR: {
        getByName() {
          return {
            fetch: async () => new Response(JSON.stringify({
              code: "service_busy",
              error: "The data service is busy right now. Try again later."
            }), {
              status: 503,
              headers: { "Content-Type": "application/json" }
            })
          };
        }
      }
    }, {});

    assert.equal(busy.status, 503);
    assert.equal(
      await readError(busy),
      "The data service is busy right now. Try again later."
    );
  });

  assert.equal(cacheMatches, 1);
});

test("serves top-level cache hits without entering the coordinator", async () => {
  let coordinatorCalls = 0;
  const env = {
    TWITCH_CLIENT_ID: "client",
    TWITCH_CLIENT_SECRET: "secret",
    CLIENT_RATE_LIMITER: { limit: async () => ({ success: true }) },
    IGDB_COORDINATOR: {
      getByName() {
        coordinatorCalls += 1;
        throw new Error("Cache hits must not enter the coordinator.");
      }
    }
  };

  const response = await withFakeCache({
    async match() {
      return createFreshCoordinatorResponse();
    },
    async put() {
      throw new Error("Cache hits must not be written again.");
    }
  }, () => worker.fetch(createIgdbRequest(), env, {}));

  assert.equal(response.status, 200);
  assert.equal(response.headers.get("X-GameTracker-Cache"), "HIT");
  assert.equal(coordinatorCalls, 0);
});

test("keeps revalidation cache writes out of the Durable Object", async () => {
  const originalFetch = globalThis.fetch;
  let oauthCalls = 0;
  let igdbCalls = 0;
  globalThis.fetch = async (url) => {
    if (String(url).startsWith("https://id.twitch.tv/")) {
      oauthCalls += 1;
      return Response.json({ access_token: "token", expires_in: 3600 });
    }
    igdbCalls += 1;
    return Response.json([]);
  };

  try {
    await withFakeCache({
      async match() {
        throw new Error("Durable Objects cannot read the Cache API.");
      },
      async put() {
        throw new Error("Durable Objects cannot write the Cache API.");
      }
    }, async () => {
      const coordinator = new IgdbGatewayCoordinator({}, {
        TWITCH_CLIENT_ID: "client",
        TWITCH_CLIENT_SECRET: "secret"
      });
      const request = new Request(
        API_URL,
        {
          method: "POST",
          headers: {
            "Content-Type": "text/plain",
            "Cache-Control": "no-cache"
          },
          body: "fields name; limit 50;"
        }
      );

      const response = await coordinator.fetch(request);
      assert.equal(response.status, 200);
    });
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.equal(oauthCalls, 1);
  assert.equal(igdbCalls, 1);
});

test("routes concurrent cache misses separately through one shared coordinator", async () => {
  const coordinatorNames = [];
  let coordinatorCalls = 0;
  let cacheMatches = 0;
  let cachePuts = 0;
  const backgroundTasks = [];
  const coordinatorReleases = [];
  const env = {
    TWITCH_CLIENT_ID: "client",
    TWITCH_CLIENT_SECRET: "secret",
    CLIENT_RATE_LIMITER: { limit: async () => ({ success: true }) },
    IGDB_COORDINATOR: {
      getByName(name) {
        coordinatorNames.push(name);
        return {
          fetch() {
            coordinatorCalls += 1;
            return new Promise(resolve => {
              coordinatorReleases.push(() => {
                resolve(createFreshCoordinatorResponse());
              });
            });
          }
        };
      }
    }
  };
  const ctx = {
    waitUntil(promise) {
      backgroundTasks.push(promise);
    }
  };

  const [first, second] = await withFakeCache({
    async match() {
      cacheMatches += 1;
      return null;
    },
    async put() {
      cachePuts += 1;
    }
  }, async () => {
    const firstRequest = worker.fetch(createIgdbRequest(), env, ctx);
    const secondRequest = worker.fetch(createIgdbRequest(), env, ctx);
    await waitForCondition(
      () => coordinatorReleases.length === 2,
      "The outer Worker merged independent coordinator requests."
    );
    for (const release of coordinatorReleases) release();
    const [firstResponse, secondResponse] = await Promise.all([
      firstRequest,
      secondRequest
    ]);
    await Promise.all(backgroundTasks);
    return [firstResponse, secondResponse];
  });

  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.equal(coordinatorCalls, 2);
  assert.equal(cacheMatches, 2);
  assert.equal(cachePuts, 2);
  assert.deepEqual(coordinatorNames, [
    "shared-igdb-credentials",
    "shared-igdb-credentials"
  ]);
});

test("forwards client cancellation to the coordinator request", async () => {
  const controller = new AbortController();
  let coordinatorStarted = false;
  let coordinatorWasAborted = false;
  const request = new Request(
    API_URL,
    {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: "fields name; limit 50;",
      signal: controller.signal
    }
  );
  const env = {
    TWITCH_CLIENT_ID: "client",
    TWITCH_CLIENT_SECRET: "secret",
    CLIENT_RATE_LIMITER: { limit: async () => ({ success: true }) },
    IGDB_COORDINATOR: {
      getByName() {
        return {
          fetch(forwardedRequest) {
            coordinatorStarted = true;
            return new Promise((resolve, reject) => {
              forwardedRequest.signal.addEventListener("abort", () => {
                coordinatorWasAborted = true;
                reject(forwardedRequest.signal.reason);
              }, { once: true });
            });
          }
        };
      }
    }
  };

  const pendingResponse = withFakeCache({
    async match() {
      return null;
    },
    async put() {}
  }, () => worker.fetch(request, env, { waitUntil() {} }));
  await waitForCondition(
    () => coordinatorStarted,
    "The request did not reach the coordinator."
  );
  controller.abort();

  const response = await pendingResponse;
  assert.equal(response.status, 504);
  assert.equal(coordinatorWasAborted, true);
});

test("returns the approved unavailable response for unexpected Worker failures", async () => {
  const originalConsoleError = console.error;
  console.error = () => {};

  try {
    const response = await worker.fetch(createIgdbRequest(), {
      TWITCH_CLIENT_ID: "client",
      TWITCH_CLIENT_SECRET: "secret",
      CLIENT_RATE_LIMITER: {
        limit: async () => {
          throw new Error("Internal configuration detail");
        }
      }
    }, {});

    assert.equal(response.status, 502);
    assert.equal(
      await readError(response),
      "The data service is temporarily unavailable. Try again later."
    );
  } finally {
    console.error = originalConsoleError;
  }
});

for (const failure of ['upstream', 'body', 'aborted']) {
  test(`coordinator contains unexpected ${failure} errors`, async t => {
    const logs = [];
    t.mock.method(console, 'error', entry => logs.push(entry));
    const coordinator = new IgdbGatewayCoordinator({}, {});
    coordinator.fetchIgdbUpstream = async () => { throw new Error('upstream failed'); };
    const request = failure === 'body'
      ? { text: async () => { throw new Error('body failed'); }, signal: new AbortController().signal }
      : createIgdbRequest();
    if (failure === 'aborted') {
      const controller = new AbortController();
      controller.abort();
      Object.defineProperty(request, 'signal', { value: controller.signal });
    }
    const response = await coordinator.fetch(request);
    assert.equal(response.status, 502);
    assert.deepEqual(await response.json(), {
      code: 'service_unavailable',
      error: 'The data service is temporarily unavailable. Try again later.'
    });
    assert.deepEqual(logs, failure === 'aborted' ? [] : [{
      event: 'unhandled_error', message: `${failure} failed`
    }]);
    coordinator.fetchIgdbUpstream = async () => Response.json([{ id: 1 }]);
    const recovered = await coordinator.fetch(createIgdbRequest());
    assert.equal(recovered.status, 200);
    assert.deepEqual(await recovered.json(), [{ id: 1 }]);
  });
}
