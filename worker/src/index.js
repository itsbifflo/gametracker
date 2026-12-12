import {
  cacheTtlForQuery,
  createIgdbGateway,
  createIgdbUpstreamHandler,
  jsonResponse,
  normalizeQuery,
  validateQuery
} from "../../server/igdb/gateway.js";

const CACHE_ORIGIN = "https://cache.gametracker.invalid";
const COORDINATOR_NAME = "shared-igdb-credentials";

const cloudflareCache = {
  async get(key) {
    return caches.default.match(new Request(`${CACHE_ORIGIN}/igdb/${key}`));
  },

  async put(key, response) {
    return caches.default.put(
      new Request(`${CACHE_ORIGIN}/igdb/${key}`),
      response
    );
  }
};

const unavailableLimiter = {
  async limit() {
    throw new Error("The Worker rate-limiter binding is missing.");
  }
};

function cloudflareLimiter(binding) {
  if (!binding) return unavailableLimiter;
  return {
    async limit(key) {
      const result = await binding.limit({ key });
      return result.success;
    }
  };
}

const handleIgdb = createIgdbGateway({
  cache: cloudflareCache,
  clientRateLimiter: unavailableLimiter
});

function getConfiguredOrigins(env) {
  return new Set(String(env.ALLOWED_ORIGINS || "")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean));
}

function isAllowedPreviewOrigin(origin, env) {
  const workerHost = String(env.PREVIEW_WORKER_HOST || "")
    .trim()
    .toLowerCase();
  if (!workerHost) return false;

  try {
    const url = new URL(origin);
    const hostnameSuffix = `-${workerHost}`;
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.port ||
      url.pathname !== "/" ||
      url.search ||
      url.hash ||
      !url.hostname.endsWith(hostnameSuffix)
    ) {
      return false;
    }

    const previewPrefix = url.hostname.slice(0, -hostnameSuffix.length);
    return /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(previewPrefix);
  } catch {
    return false;
  }
}

function getAllowedOrigin(request, env) {
  const origin = request.headers.get("Origin");
  if (!origin) return null;

  const requestOrigin = new URL(request.url).origin;
  if (
    origin === requestOrigin ||
    getConfiguredOrigins(env).has(origin) ||
    isAllowedPreviewOrigin(origin, env)
  ) {
    return origin;
  }
  return false;
}

function addCors(response, origin) {
  if (!origin) return response;

  const headers = new Headers(response.headers);
  headers.set("Access-Control-Allow-Origin", origin);
  headers.set(
    "Access-Control-Expose-Headers",
    "X-GameTracker-Cache, X-GameTracker-Fetched-At"
  );
  headers.set("Vary", "Origin");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers
  });
}

function getCredentials(env) {
  return {
    clientId: env.TWITCH_CLIENT_ID,
    clientSecret: env.TWITCH_CLIENT_SECRET
  };
}

function getCoordinatorStub(env) {
  if (!env.IGDB_COORDINATOR?.getByName) {
    throw new Error("The IGDB coordinator binding is missing.");
  }
  return env.IGDB_COORDINATOR.getByName(COORDINATOR_NAME);
}

class IgdbGatewayCoordinator {
  constructor(state, env) {
    this.env = env;
    this.fetchIgdbUpstream = createIgdbUpstreamHandler();
  }

  async fetch(request) {
    try {
      return await this.fetchIgdbUpstream(await request.text(), {
        credentials: getCredentials(this.env),
        signal: request.signal
      });
    } catch (error) {
      if (!request.signal?.aborted) {
        console.error({ event: "unhandled_error", message: error?.message || String(error) });
      }
      return jsonResponse({
        code: "service_unavailable",
        error: "The data service is temporarily unavailable. Try again later."
      }, 502);
    }
  }
}

async function handleApiRequest(request, env, ctx) {
  const origin = getAllowedOrigin(request, env);
  if (origin === false) {
    return jsonResponse({ code: "origin_not_allowed", error: "Origin not allowed." }, 403);
  }

  if (request.method === "OPTIONS") {
    return addCors(new Response(null, {
      status: 204,
      headers: {
        "Access-Control-Allow-Methods": "POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, Cache-Control",
        "Access-Control-Max-Age": "86400"
      }
    }), origin);
  }

  if (request.method !== "POST") {
    return addCors(jsonResponse(
      { code: "method_not_allowed", error: "Method not allowed." },
      405,
      { "Allow": "POST, OPTIONS" }
    ), origin);
  }

  try {
    const response = await handleIgdb(request, {
      clientKey: request.headers.get("CF-Connecting-IP") || "unknown-client",
      credentials: getCredentials(env),
      clientLimiter: cloudflareLimiter(env.CLIENT_RATE_LIMITER),
      waitUntil: (promise) => ctx.waitUntil(promise),
      fetchFreshResponse: (query, { signal }) => getCoordinatorStub(env).fetch(new Request(
        request.url,
        {
          method: "POST",
          headers: { "Content-Type": "text/plain" },
          body: query,
          signal
        }
      ))
    });
    return addCors(response, origin);
  } catch (error) {
    console.error({ event: "unhandled_error", message: error?.message || String(error) });
    return addCors(jsonResponse({
      code: "service_unavailable",
      error: "The data service is temporarily unavailable. Try again later."
    }, 502), origin);
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname === "/api/igdb") {
      return handleApiRequest(request, env, ctx);
    }
    return jsonResponse({ code: "not_found", error: "Not found." }, 404);
  }
};

export {
  IgdbGatewayCoordinator,
  cacheTtlForQuery,
  normalizeQuery,
  validateQuery
};
