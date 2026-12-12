import assert from "node:assert/strict";
import test from "node:test";

import {
  IGDB_MAX_CONCURRENT_REQUESTS,
  IGDB_REQUESTS_PER_SECOND,
  MAX_QUERY_BYTES,
  UpstreamRequestScheduler,
  createIgdbGateway
} from "../server/igdb/gateway.js";
import { FixedWindowRateLimiter, MemoryResponseCache } from "../server/igdb/memory-adapters.js";

const allowAll = { limit: async () => true };

async function waitForCondition(condition, message) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (condition()) return;
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.fail(message);
}

function createManualClock(startTime = 1_000) {
  let currentTime = startTime;
  let sleepers = [];

  return {
    now: () => currentTime,
    pendingSleeps: () => sleepers.length,
    sleep(delayMs) {
      return new Promise(resolve => {
        sleepers.push({ resolve, wakeAt: currentTime + delayMs });
      });
    },
    async advanceTo(nextTime) {
      currentTime = nextTime;
      const due = sleepers.filter(sleeper => sleeper.wakeAt <= currentTime);
      sleepers = sleepers.filter(sleeper => sleeper.wakeAt > currentTime);
      for (const sleeper of due) sleeper.resolve();
      await new Promise(resolve => setImmediate(resolve));
    },
    async wakeNext() {
      const nextTime = Math.min(...sleepers.map(sleeper => sleeper.wakeAt));
      await this.advanceTo(nextTime);
    }
  };
}

function request(body = "fields name; limit 1;", {
  revalidate = false,
  maxAgeSeconds = null,
  signal = null
} = {}) {
  let headers;
  if (revalidate) {
    headers = { "Cache-Control": "no-cache" };
  } else if (Number.isSafeInteger(maxAgeSeconds)) {
    headers = { "Cache-Control": `max-age=${maxAgeSeconds}` };
  }
  return new Request("https://games.example.com/api/igdb", {
    method: "POST",
    headers,
    body,
    signal
  });
}

test("shares successful IGDB responses through the portable cache", async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(String(url));
    if (String(url).startsWith("https://id.twitch.tv/")) {
      return Response.json({ access_token: "token", expires_in: 3600 });
    }
    return Response.json([{ id: 1, name: "Portal" }]);
  };
  const pending = [];
  const gateway = createIgdbGateway({
    cache: new MemoryResponseCache(),
    clientRateLimiter: allowAll,
    fetchImpl,
    logger: { error() {} },
    now: () => 1_700_000_000_000
  });
  const options = {
    clientKey: "client",
    credentials: { clientId: "id", clientSecret: "secret" },
    waitUntil: promise => pending.push(promise)
  };

  const first = await gateway(request(), options);
  await Promise.all(pending);
  const second = await gateway(request(), options);

  assert.equal(first.headers.get("X-GameTracker-Cache"), "MISS");
  assert.equal(second.headers.get("X-GameTracker-Cache"), "HIT");
  assert.equal(first.headers.get("X-GameTracker-Fetched-At"), "1700000000");
  assert.equal(second.headers.get("X-GameTracker-Fetched-At"), "1700000000");
  assert.deepEqual(await second.json(), [{ id: 1, name: "Portal" }]);
  assert.equal(calls.length, 2);
});

test("revalidates cached game-ID responses when manual refresh requests fresh data", async () => {
  let igdbCalls = 0;
  const fetchImpl = async (url) => {
    if (String(url).startsWith("https://id.twitch.tv/")) {
      return Response.json({ access_token: "token", expires_in: 3600 });
    }
    igdbCalls += 1;
    return Response.json([{ id: 1, name: `Portal ${igdbCalls}` }]);
  };
  const pending = [];
  const gateway = createIgdbGateway({
    cache: new MemoryResponseCache(),
    clientRateLimiter: allowAll,
    fetchImpl,
    logger: { error() {} }
  });
  const options = {
    clientKey: "client",
    credentials: { clientId: "id", clientSecret: "secret" },
    waitUntil: promise => pending.push(promise)
  };
  const query = "fields name; where id = 1; limit 1;";

  const first = await gateway(request(query), options);
  await Promise.all(pending.splice(0));
  const cached = await gateway(request(query), options);
  const refreshed = await gateway(request(query, { revalidate: true }), options);
  await Promise.all(pending.splice(0));
  const updatedCache = await gateway(request(query), options);

  assert.equal(first.headers.get("X-GameTracker-Cache"), "MISS");
  assert.equal(cached.headers.get("X-GameTracker-Cache"), "HIT");
  assert.equal(refreshed.headers.get("X-GameTracker-Cache"), "MISS");
  assert.equal(updatedCache.headers.get("X-GameTracker-Cache"), "HIT");
  assert.deepEqual(await cached.json(), [{ id: 1, name: "Portal 1" }]);
  assert.deepEqual(await refreshed.json(), [{ id: 1, name: "Portal 2" }]);
  assert.deepEqual(await updatedCache.json(), [{ id: 1, name: "Portal 2" }]);
  assert.equal(igdbCalls, 2);
});

test("reuses game-ID metadata only within a requested maximum age", async () => {
  let currentTime = 1_700_000_000_000;
  let igdbCalls = 0;
  const fetchImpl = async (url) => {
    if (String(url).startsWith("https://id.twitch.tv/")) {
      return Response.json({ access_token: "token", expires_in: 3600 });
    }
    igdbCalls += 1;
    return Response.json([{ id: 1, name: `Portal ${igdbCalls}` }]);
  };
  const pending = [];
  const gateway = createIgdbGateway({
    cache: new MemoryResponseCache(),
    clientRateLimiter: allowAll,
    fetchImpl,
    logger: { error() {} },
    now: () => currentTime
  });
  const options = {
    clientKey: "client",
    credentials: { clientId: "id", clientSecret: "secret" },
    waitUntil: promise => pending.push(promise)
  };
  const query = "fields name; where id = 1; limit 1;";

  await gateway(request(query), options);
  await Promise.all(pending.splice(0));

  currentTime += 5 * 60 * 60 * 1000;
  const recent = await gateway(request(query, { maxAgeSeconds: 6 * 60 * 60 }), options);

  currentTime += 2 * 60 * 60 * 1000;
  const stale = await gateway(request(query, { maxAgeSeconds: 6 * 60 * 60 }), options);
  await Promise.all(pending.splice(0));
  const updatedCache = await gateway(request(query), options);

  assert.equal(recent.headers.get("X-GameTracker-Cache"), "HIT");
  assert.equal(stale.headers.get("X-GameTracker-Cache"), "MISS");
  assert.deepEqual(await recent.json(), [{ id: 1, name: "Portal 1" }]);
  assert.deepEqual(await stale.json(), [{ id: 1, name: "Portal 2" }]);
  assert.deepEqual(await updatedCache.json(), [{ id: 1, name: "Portal 2" }]);
  assert.equal(igdbCalls, 2);
});

test("does not bypass shared cache for non-ID queries", async () => {
  let igdbCalls = 0;
  const fetchImpl = async (url) => {
    if (String(url).startsWith("https://id.twitch.tv/")) {
      return Response.json({ access_token: "token", expires_in: 3600 });
    }
    igdbCalls += 1;
    return Response.json([{ id: 1, name: "Portal" }]);
  };
  const pending = [];
  const gateway = createIgdbGateway({
    cache: new MemoryResponseCache(),
    clientRateLimiter: allowAll,
    fetchImpl,
    logger: { error() {} }
  });
  const options = {
    clientKey: "client",
    credentials: { clientId: "id", clientSecret: "secret" },
    waitUntil: promise => pending.push(promise)
  };

  await gateway(request(), options);
  await Promise.all(pending.splice(0));
  const response = await gateway(request("fields name; limit 1;", {
    revalidate: true
  }), options);
  const maxAgeResponse = await gateway(request("fields name; limit 1;", {
    maxAgeSeconds: 0
  }), options);

  assert.equal(response.headers.get("X-GameTracker-Cache"), "HIT");
  assert.equal(maxAgeResponse.headers.get("X-GameTracker-Cache"), "HIT");
  assert.equal(igdbCalls, 1);
});

test("portable rate limiting uses bounded fixed windows", async () => {
  let now = 1_000;
  const limiter = new FixedWindowRateLimiter({
    limit: 2,
    periodSeconds: 10,
    now: () => now
  });

  assert.equal(await limiter.limit("client"), true);
  assert.equal(await limiter.limit("client"), true);
  assert.equal(await limiter.limit("client"), false);
  now += 10_000;
  assert.equal(await limiter.limit("client"), true);
});

test("paces burst traffic to the documented IGDB request rate", async () => {
  const clock = createManualClock();
  const starts = [];
  let completed = 0;
  const scheduler = new UpstreamRequestScheduler({
    requestsPerSecond: IGDB_REQUESTS_PER_SECOND,
    maxConcurrent: IGDB_MAX_CONCURRENT_REQUESTS,
    now: clock.now,
    sleep: delayMs => clock.sleep(delayMs)
  });

  const requests = Promise.all(Array.from({
    length: IGDB_MAX_CONCURRENT_REQUESTS
  }, (_, index) => (
    scheduler.run(async () => {
      starts.push(clock.now());
      completed += 1;
      return index;
    })
  )));

  while (completed < IGDB_MAX_CONCURRENT_REQUESTS) {
    await waitForCondition(
      () => completed === IGDB_MAX_CONCURRENT_REQUESTS ||
        clock.pendingSleeps() > 0,
      "The pacing scheduler did not request its next wakeup."
    );
    if (clock.pendingSleeps() > 0) await clock.wakeNext();
  }
  await requests;

  assert.equal(starts.length, IGDB_MAX_CONCURRENT_REQUESTS);
  const orderedStarts = [...starts].sort((left, right) => left - right);
  for (let index = 1; index < orderedStarts.length; index += 1) {
    assert.ok(orderedStarts[index] - orderedStarts[index - 1] >= 250);
  }
  for (const windowStart of orderedStarts) {
    assert.ok(orderedStarts.filter(start => (
      start >= windowStart && start < windowStart + 1_000
    )).length <= IGDB_REQUESTS_PER_SECOND);
  }
});

test("re-establishes pacing when delayed timers wake together", async () => {
  const clock = createManualClock();
  const starts = [];
  const scheduler = new UpstreamRequestScheduler({
    requestsPerSecond: IGDB_REQUESTS_PER_SECOND,
    maxConcurrent: 3,
    now: clock.now,
    sleep: delayMs => clock.sleep(delayMs)
  });
  const requests = Promise.all(Array.from({ length: 3 }, () => (
    scheduler.run(async () => {
      starts.push(clock.now());
    })
  )));

  await waitForCondition(
    () => starts.length === 1 && clock.pendingSleeps() === 2,
    "The delayed requests did not enter the pacing wait."
  );
  await clock.advanceTo(5_000);

  assert.deepEqual(starts, [1_000, 5_000]);
  assert.equal(clock.pendingSleeps(), 1);

  await clock.wakeNext();
  await requests;
  assert.deepEqual(starts, [1_000, 5_000, 5_250]);
});

test("never opens more than the documented number of IGDB requests", async () => {
  const clock = createManualClock();
  let active = 0;
  let maximumActive = 0;
  const releases = [];
  const scheduler = new UpstreamRequestScheduler({
    requestsPerSecond: IGDB_REQUESTS_PER_SECOND,
    maxConcurrent: IGDB_MAX_CONCURRENT_REQUESTS,
    now: clock.now,
    sleep: delayMs => clock.sleep(delayMs)
  });

  const requests = Array.from({ length: IGDB_MAX_CONCURRENT_REQUESTS }, () => (
    scheduler.run(() => new Promise(resolve => {
      active += 1;
      maximumActive = Math.max(maximumActive, active);
      releases.push(() => {
        active -= 1;
        resolve();
      });
    }))
  ));

  while (releases.length < IGDB_MAX_CONCURRENT_REQUESTS) {
    await waitForCondition(
      () => releases.length === IGDB_MAX_CONCURRENT_REQUESTS ||
        clock.pendingSleeps() > 0,
      "The scheduler did not request its next concurrency-test wakeup."
    );
    if (clock.pendingSleeps() > 0) await clock.wakeNext();
  }
  assert.equal(active, IGDB_MAX_CONCURRENT_REQUESTS);
  assert.equal(releases.length, IGDB_MAX_CONCURRENT_REQUESTS);
  assert.equal(maximumActive, IGDB_MAX_CONCURRENT_REQUESTS);

  for (const release of releases) release();
  await Promise.all(requests);
});

test("rejects excess work while all concurrency slots are occupied", async () => {
  const scheduler = new UpstreamRequestScheduler({
    requestsPerSecond: IGDB_REQUESTS_PER_SECOND,
    maxConcurrent: 1
  });
  let releaseActive;
  const active = scheduler.run(() => new Promise(resolve => {
    releaseActive = resolve;
  }));
  await waitForCondition(() => Boolean(releaseActive), "The active operation did not start.");

  await assert.rejects(
    scheduler.run(async () => {}),
    { code: "upstream_capacity_full" }
  );

  releaseActive();
  await active;
  await scheduler.run(async () => {});
});

test("releases a pacing slot on timeout without later contacting IGDB", async () => {
  const clock = createManualClock();
  const scheduler = new UpstreamRequestScheduler({ now: clock.now, sleep: clock.sleep });
  await scheduler.run(async () => {});
  let igdbCalls = 0;
  const gateway = createIgdbGateway({
    cache: null,
    clientRateLimiter: allowAll,
    upstreamScheduler: scheduler,
    gatewayTimeoutMs: 20,
    fetchImpl: async url => {
      if (String(url).startsWith("https://id.twitch.tv/")) {
        return Response.json({ access_token: "token", expires_in: 3600 });
      }
      igdbCalls += 1;
      return Response.json([]);
    },
    logger: { error() {} }
  });

  const response = await gateway(request(), {
    credentials: { clientId: "id", clientSecret: "secret" }
  });
  assert.equal(response.status, 504);
  assert.equal(scheduler.activeCount, 0);
  assert.equal(clock.pendingSleeps(), 1);
  await clock.wakeNext();
  assert.equal(igdbCalls, 0);
});

test("does not contact IGDB after upstream capacity is exhausted", async () => {
  const scheduler = new UpstreamRequestScheduler({
    requestsPerSecond: 1_000,
    maxConcurrent: 1
  });
  let releaseActive;
  const active = scheduler.run(() => new Promise(resolve => {
    releaseActive = resolve;
  }));
  await waitForCondition(() => Boolean(releaseActive), "The active operation did not start.");
  let oauthCalls = 0;
  let igdbCalls = 0;
  const gateway = createIgdbGateway({
    cache: { get: async () => null, put: async () => {} },
    clientRateLimiter: allowAll,
    upstreamScheduler: scheduler,
    fetchImpl: async (url) => {
      if (String(url).startsWith("https://id.twitch.tv/")) {
        oauthCalls += 1;
        return Response.json({ access_token: "token", expires_in: 3600 });
      }
      igdbCalls += 1;
      return Response.json([]);
    },
    logger: { error() {} }
  });
  const response = await gateway(request(), {
    clientKey: "client",
    credentials: { clientId: "id", clientSecret: "secret" }
  });

  assert.equal(response.status, 503);
  assert.equal(oauthCalls, 1);
  assert.equal(igdbCalls, 0);
  releaseActive();
  await active;
});

test("returns the stable busy response when upstream capacity is full", async () => {
  const gateway = createIgdbGateway({
    cache: { get: async () => null, put: async () => {} },
    clientRateLimiter: allowAll,
    upstreamScheduler: {
      async run() {
        const error = new Error("Internal capacity detail");
        error.code = "upstream_capacity_full";
        throw error;
      }
    },
    fetchImpl: async () => Response.json({
      access_token: "token",
      expires_in: 3600
    }),
    logger: { error() {} }
  });

  const response = await gateway(request(), {
    clientKey: "client",
    credentials: { clientId: "id", clientSecret: "secret" }
  });

  assert.equal(response.status, 503);
  assert.equal(response.headers.get("Retry-After"), "2");
  assert.deepEqual(await response.json(), {
    code: "service_busy",
    error: "The data service is busy right now. Try again later."
  });
});

test("keeps identical concurrent request lifecycles independent", async () => {
  let igdbCalls = 0;
  let holdFirstRequest = false;
  const gateway = createIgdbGateway({
    cache: null,
    clientRateLimiter: allowAll,
    upstreamScheduler: new UpstreamRequestScheduler({
      requestsPerSecond: 1_000
    }),
    fetchImpl: async (url, { signal } = {}) => {
      if (String(url).startsWith("https://id.twitch.tv/")) {
        return Response.json({ access_token: "token", expires_in: 3600 });
      }
      igdbCalls += 1;
      if (holdFirstRequest && igdbCalls === 1) {
        return new Promise((resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), {
            once: true
          });
        });
      }
      return Response.json([{ id: 1, name: "Portal" }]);
    },
    logger: { error() {} }
  });
  const options = {
    clientKey: "client",
    credentials: { clientId: "id", clientSecret: "secret" }
  };

  await gateway(request("fields name; offset 1; limit 1;"), options);
  igdbCalls = 0;
  holdFirstRequest = true;

  const controller = new AbortController();
  const first = gateway(request(undefined, { signal: controller.signal }), options);
  await waitForCondition(
    () => igdbCalls === 1,
    "The first identical request did not reach IGDB."
  );
  const second = gateway(request(), options);
  const secondResponse = await second;
  controller.abort();
  const firstResponse = await first;

  assert.equal(firstResponse.status, 504);
  assert.equal(secondResponse.status, 200);
  assert.deepEqual(await secondResponse.json(), [{ id: 1, name: "Portal" }]);
  assert.equal(igdbCalls, 2);
});

test("coalesces concurrent OAuth refreshes without coupling caller cancellation", async () => {
  let oauthCalls = 0;
  let igdbCalls = 0;
  let releaseOauth;
  const oauthResponse = new Promise(resolve => {
    releaseOauth = () => resolve(Response.json({ access_token: "token", expires_in: 3600 }));
  });
  const gateway = createIgdbGateway({
    cache: null,
    clientRateLimiter: allowAll,
    upstreamScheduler: new UpstreamRequestScheduler({
      requestsPerSecond: 1_000
    }),
    fetchImpl: async (url, { signal } = {}) => {
      if (String(url).startsWith("https://id.twitch.tv/")) {
        oauthCalls += 1;
        return oauthResponse;
      }
      igdbCalls += 1;
      return Response.json([]);
    },
    logger: { error() {} }
  });
  const options = {
    clientKey: "client",
    credentials: { clientId: "id", clientSecret: "secret" }
  };

  const controller = new AbortController();
  const first = gateway(request("fields name; offset 1; limit 1;", {
    signal: controller.signal
  }), options);
  await waitForCondition(
    () => oauthCalls === 1,
    "The first OAuth request did not start."
  );
  const second = gateway(
    request("fields name; offset 2; limit 1;"),
    options
  );
  controller.abort();
  releaseOauth();
  const secondResponse = await second;
  const firstResponse = await first;

  assert.equal(firstResponse.status, 504);
  assert.equal(secondResponse.status, 200);
  assert.equal(oauthCalls, 1);
  assert.equal(igdbCalls, 1);
});

test("rejects oversized request streams before contacting Twitch or IGDB", async () => {
  let fetchCalls = 0;
  const gateway = createIgdbGateway({
    cache: new MemoryResponseCache(),
    clientRateLimiter: allowAll,
    fetchImpl: async () => {
      fetchCalls += 1;
      return Response.json([]);
    },
    logger: { error() {} }
  });

  const response = await gateway(request("x".repeat(MAX_QUERY_BYTES + 1)), {
    clientKey: "client",
    credentials: { clientId: "id", clientSecret: "secret" }
  });

  assert.equal(response.status, 413);
  assert.deepEqual(await response.json(), {
    code: "request_too_large",
    error: "The IGDB query is too large."
  });
  assert.equal(fetchCalls, 0);
});

test("rejects oversized IGDB responses before caching them", async () => {
  let cachePuts = 0;
  const logs = [];
  const gateway = createIgdbGateway({
    cache: {
      get: async () => null,
      put: async () => {
        cachePuts += 1;
      }
    },
    clientRateLimiter: allowAll,
    maxUpstreamResponseBytes: 5,
    fetchImpl: async (url) => {
      if (String(url).startsWith("https://id.twitch.tv/")) {
        return Response.json({ access_token: "token", expires_in: 3600 });
      }
      return new Response("123456");
    },
    logger: { error: value => logs.push(value) }
  });

  const response = await gateway(request(), {
    clientKey: "client",
    credentials: { clientId: "id", clientSecret: "secret" }
  });

  assert.equal(response.status, 502);
  assert.equal((await response.json()).code, "service_unavailable");
  assert.equal(cachePuts, 0);
  assert.deepEqual(logs, [{ event: "igdb_response_too_large" }]);
});

test("bounds the portable response cache by total body bytes", async () => {
  const cache = new MemoryResponseCache({ maxItems: 10, maxBytes: 5 });

  await cache.put("first", new Response("1234"), 60);
  await cache.put("second", new Response("56"), 60);

  assert.equal(await cache.get("first"), null);
  assert.equal(await (await cache.get("second")).text(), "56");
  assert.equal(cache.entries.size, 1);
  assert.equal(cache.totalBytes, 2);
});

test("retries a 401 through the same paced upstream scheduler", async () => {
  let igdbCalls = 0;
  let oauthCalls = 0;
  const gateway = createIgdbGateway({
    cache: { get: async () => null, put: async () => {} },
    clientRateLimiter: allowAll,
    fetchImpl: async (url) => {
      if (String(url).startsWith("https://id.twitch.tv/")) {
        oauthCalls += 1;
        return Response.json({ access_token: `token-${oauthCalls}`, expires_in: 3600 });
      }
      igdbCalls += 1;
      return igdbCalls === 1
        ? new Response("unauthorized", { status: 401 })
        : Response.json([]);
    },
    logger: { error() {} }
  });

  const response = await gateway(request(), {
    clientKey: "client",
    credentials: { clientId: "id", clientSecret: "secret" }
  });

  assert.equal(response.status, 200);
  assert.equal(igdbCalls, 2);
  assert.equal(oauthCalls, 2);
});

test("reuses a refreshed token for delayed concurrent 401 responses", async () => {
  let oauthCalls = 0;
  let releaseDelayed401;
  const delayed401 = new Promise(resolve => {
    releaseDelayed401 = () => resolve(new Response("unauthorized", { status: 401 }));
  });
  const gateway = createIgdbGateway({
    cache: { get: async () => null, put: async () => {} },
    clientRateLimiter: allowAll,
    fetchImpl: async (url, options = {}) => {
      if (String(url).startsWith("https://id.twitch.tv/")) {
        oauthCalls += 1;
        return Response.json({ access_token: `token-${oauthCalls}`, expires_in: 3600 });
      }

      const authorization = new Headers(options.headers).get("Authorization");
      if (authorization === "Bearer token-1") {
        if (options.body.includes("offset 1")) {
          return new Response("unauthorized", { status: 401 });
        }
        if (options.body.includes("offset 2")) return delayed401;
      }
      return Response.json([]);
    },
    logger: { error() {} }
  });
  const options = {
    clientKey: "client",
    credentials: { clientId: "id", clientSecret: "secret" }
  };

  await gateway(request("fields name; limit 1;"), options);
  const firstRequest = gateway(request("fields name; offset 1; limit 1;"), options);
  const secondRequest = gateway(request("fields name; offset 2; limit 1;"), options);

  assert.equal((await firstRequest).status, 200);
  releaseDelayed401();
  assert.equal((await secondRequest).status, 200);
  assert.equal(oauthCalls, 2);
});

test("aborts slow upstream requests and returns a stable timeout response", async () => {
  let requestWasAborted = false;
  const gateway = createIgdbGateway({
    cache: new MemoryResponseCache(),
    clientRateLimiter: allowAll,
    gatewayTimeoutMs: 5,
    fetchImpl: async (url, { signal }) => {
      if (String(url).startsWith("https://id.twitch.tv/")) {
        return Response.json({ access_token: "token", expires_in: 3600 });
      }
      return {
        status: 200,
        headers: new Headers({ "Content-Type": "application/json" }),
        arrayBuffer: async () => new Promise((resolve, reject) => {
          signal.addEventListener("abort", () => {
            requestWasAborted = true;
            reject(signal.reason);
          }, { once: true });
        })
      };
    },
    logger: { error() {} }
  });

  const response = await gateway(request(), {
    clientKey: "client",
    credentials: { clientId: "id", clientSecret: "secret" }
  });

  assert.equal(response.status, 504);
  assert.equal(response.headers.get("Retry-After"), "5");
  assert.deepEqual(await response.json(), {
    code: "request_timeout",
    error: "The data service is temporarily unavailable. Try again later."
  });
  assert.equal(requestWasAborted, true);
});
