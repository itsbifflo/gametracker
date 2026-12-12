const IGDB_GAMES_URL = "https://api.igdb.com/v4/games";
const TWITCH_TOKEN_URL = "https://id.twitch.tv/oauth2/token";
const MAX_QUERY_BYTES = 20_000;
const MAX_UPSTREAM_RESPONSE_BYTES = 10 * 1024 * 1024;
const GATEWAY_REQUEST_TIMEOUT_MS = 20_000;
const IGDB_REQUESTS_PER_SECOND = 4;
const IGDB_MAX_CONCURRENT_REQUESTS = 8;
const textEncoder = new TextEncoder();

function createUpstreamCapacityError() {
  const error = new Error("The upstream request capacity is full.");
  error.code = "upstream_capacity_full";
  return error;
}

class UpstreamRequestScheduler {
  constructor({
    requestsPerSecond = IGDB_REQUESTS_PER_SECOND,
    maxConcurrent = IGDB_MAX_CONCURRENT_REQUESTS,
    now = () => Date.now(),
    sleep = (delayMs) => new Promise((resolve) => setTimeout(resolve, delayMs))
  } = {}) {
    if (!Number.isFinite(requestsPerSecond) || requestsPerSecond <= 0) {
      throw new TypeError("requestsPerSecond must be a positive number.");
    }
    if (!Number.isSafeInteger(maxConcurrent) || maxConcurrent <= 0) {
      throw new TypeError("maxConcurrent must be a positive integer.");
    }

    this.minimumStartIntervalMs = 1_000 / requestsPerSecond;
    this.maxConcurrent = maxConcurrent;
    this.now = now;
    this.sleep = sleep;
    this.nextStartAt = 0;
    this.activeCount = 0;
  }

  async run(operation, { signal = null } = {}) {
    signal?.throwIfAborted();
    if (this.activeCount >= this.maxConcurrent) {
      throw createUpstreamCapacityError();
    }

    this.activeCount += 1;
    try {
      while (true) {
        signal?.throwIfAborted();
        const currentTime = this.now();
        const delayMs = Math.max(0, this.nextStartAt - currentTime);
        if (delayMs === 0) {
          this.nextStartAt = currentTime + this.minimumStartIntervalMs;
          return await withSignal(operation, signal);
        }

        // Recheck after waking: delayed timers must not start a burst together.
        await withSignal(() => this.sleep(delayMs), signal);
      }
    } finally {
      this.activeCount -= 1;
    }
  }
}

function createRequestTimeoutError() {
  const error = new Error("The upstream request timed out.");
  error.name = "TimeoutError";
  error.code = "request_timeout";
  return error;
}

function createRequestAbortedError(reason) {
  if (reason?.code === "request_timeout") return reason;

  const error = new Error("The request was canceled.");
  error.name = "AbortError";
  error.code = "request_aborted";
  if (reason !== undefined) error.cause = reason;
  return error;
}

function createSizeLimitError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function contentLengthExceeds(headers, maxBytes) {
  const value = headers.get("Content-Length");
  return /^\d+$/.test(value || "") && Number(value) > maxBytes;
}

async function cancelStreamQuietly(stream) {
  try {
    await stream?.cancel();
  } catch {}
}

async function readRequestText(request, maxBytes = MAX_QUERY_BYTES) {
  if (contentLengthExceeds(request.headers, maxBytes)) {
    await cancelStreamQuietly(request.body);
    throw createSizeLimitError("request_too_large", "Request body is too large.");
  }
  if (!request.body) return "";

  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let totalBytes = 0;
  let text = "";

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await cancelStreamQuietly(reader);
        throw createSizeLimitError("request_too_large", "Request body is too large.");
      }
      text += decoder.decode(value, { stream: true });
    }
    return text + decoder.decode();
  } finally {
    reader.releaseLock();
  }
}

async function readResponseBody(response, maxBytes = MAX_UPSTREAM_RESPONSE_BYTES) {
  if (contentLengthExceeds(response.headers, maxBytes)) {
    await cancelStreamQuietly(response.body);
    throw createSizeLimitError(
      "upstream_response_too_large",
      "The upstream response is too large."
    );
  }
  if (!response.body) {
    const body = await response.arrayBuffer();
    if (body.byteLength > maxBytes) {
      throw createSizeLimitError(
        "upstream_response_too_large",
        "The upstream response is too large."
      );
    }
    return body;
  }

  const reader = response.body.getReader();
  let body = new Uint8Array(0);
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await cancelStreamQuietly(reader);
        throw createSizeLimitError(
          "upstream_response_too_large",
          "The upstream response is too large."
        );
      }

      if (totalBytes > body.byteLength) {
        const nextCapacity = Math.min(
          maxBytes,
          Math.max(totalBytes, body.byteLength * 2, 64 * 1024)
        );
        const expandedBody = new Uint8Array(nextCapacity);
        expandedBody.set(body);
        body = expandedBody;
      }
      body.set(value, totalBytes - value.byteLength);
    }
  } finally {
    reader.releaseLock();
  }

  return body.buffer.slice(0, totalBytes);
}

async function withSignal(operation, signal) {
  if (!signal) return operation();
  if (signal.aborted) throw createRequestAbortedError(signal.reason);

  let abortHandler;
  const canceled = new Promise((_, reject) => {
    abortHandler = () => reject(createRequestAbortedError(signal.reason));
    signal.addEventListener("abort", abortHandler, { once: true });
  });
  try {
    return await Promise.race([operation(), canceled]);
  } finally {
    signal.removeEventListener("abort", abortHandler);
  }
}

async function runWithTimeout(operation, timeoutMs, externalSignal = null) {
  const controller = new AbortController();
  const abort = () => controller.abort(createRequestAbortedError(externalSignal.reason));
  if (externalSignal?.aborted) abort();
  else externalSignal?.addEventListener("abort", abort, { once: true });
  const timeoutId = setTimeout(() => controller.abort(createRequestTimeoutError()), timeoutMs);
  try {
    return await withSignal(() => operation(controller.signal), controller.signal);
  } finally {
    clearTimeout(timeoutId);
    externalSignal?.removeEventListener("abort", abort);
  }
}

function jsonResponse(payload, status = 200, headers = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...headers
    }
  });
}

function normalizeQuery(query) {
  return query.trim().replace(/\s+/g, " ");
}

function validateQuery(query) {
  if (!query) return "The IGDB query is empty.";
  if (textEncoder.encode(query).byteLength > MAX_QUERY_BYTES) {
    return "The IGDB query is too large.";
  }
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/u.test(query)) {
    return "The IGDB query contains unsupported control characters.";
  }

  const statements = query.split(";").map((part) => part.trim()).filter(Boolean);
  const allowedStatements = /^(fields|where|sort|limit|offset|search)\b/i;
  if (statements.length === 0 || statements.some((part) => !allowedStatements.test(part))) {
    return "The IGDB query contains an unsupported statement.";
  }

  const searchStatements = statements.filter((part) => /^search\b/i.test(part));
  if (searchStatements.length > 1 || searchStatements.some((part) => !/^search\s+"[^"]*"$/i.test(part))) {
    return "The IGDB search statement is invalid.";
  }

  const limitStatements = statements.filter((part) => /^limit\b/i.test(part));
  if (
    limitStatements.length > 1 ||
    limitStatements.some((part) => !/^limit\s+\d+$/i.test(part))
  ) {
    return "The IGDB query limit is invalid.";
  }
  if (limitStatements.some((part) => Number(part.split(/\s+/)[1]) > 50)) {
    return "The IGDB query limit cannot exceed 50.";
  }

  const offsetStatements = statements.filter((part) => /^offset\b/i.test(part));
  if (
    offsetStatements.length > 1 ||
    offsetStatements.some((part) => !/^offset\s+\d+$/i.test(part))
  ) {
    return "The IGDB query offset is invalid.";
  }

  return null;
}

function cacheTtlForQuery(query) {
  if (/\bsearch\s+"/i.test(query)) return 6 * 60 * 60;
  if (/\bsort\s+hypes\s+desc/i.test(query)) return 6 * 60 * 60;
  if (/\bsort\s+rating_count\s+desc/i.test(query)) return 6 * 60 * 60;
  if (/\bwhere\s+id\s*=/i.test(query)) return 7 * 24 * 60 * 60;
  return 60 * 60;
}

function normalizeIgdbCacheControl(value) {
  const directives = String(value || "")
    .split(",")
    .map((directive) => directive.trim())
    .filter(Boolean);
  if (directives.some((directive) => directive.toLowerCase() === "no-cache")) {
    return "no-cache";
  }

  for (const directive of directives) {
    const match = directive.match(/^max-age\s*=\s*(\d+)$/i);
    if (!match) continue;

    const seconds = Number(match[1]);
    if (Number.isSafeInteger(seconds)) return `max-age=${seconds}`;
  }

  return null;
}

function getIdCacheRequestPolicy(request, query) {
  if (!/\bwhere\s+id\s*=/i.test(query)) {
    return { revalidate: false, maxAgeSeconds: null };
  }

  const cacheControl = normalizeIgdbCacheControl(
    request.headers.get("Cache-Control")
  );
  if (cacheControl === "no-cache") {
    return { revalidate: true, maxAgeSeconds: null };
  }
  if (cacheControl?.startsWith("max-age=")) {
    return {
      revalidate: false,
      maxAgeSeconds: Number(cacheControl.slice("max-age=".length))
    };
  }

  return { revalidate: false, maxAgeSeconds: null };
}

function cachedResponseMeetsMaxAge(response, maxAgeSeconds, nowMs) {
  if (maxAgeSeconds === null) return true;

  const fetchedAt = Number(response.headers.get("X-GameTracker-Fetched-At"));
  if (!Number.isFinite(fetchedAt) || fetchedAt <= 0) return false;

  const ageSeconds = Math.max(0, Math.floor(nowMs / 1000) - fetchedAt);
  return ageSeconds <= maxAgeSeconds;
}

async function sha256(value) {
  const digest = await crypto.subtle.digest("SHA-256", textEncoder.encode(value));
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

function hasCredentials(credentials) {
  return Boolean(credentials?.clientId && credentials?.clientSecret);
}

function requestTimeoutResponse() {
  return jsonResponse(
    { code: "request_timeout", error: "The data service is temporarily unavailable. Try again later." },
    504,
    { "Retry-After": "5" }
  );
}

function createIgdbUpstreamHandler({
  upstreamScheduler = null,
  fetchImpl = fetch,
  logger = console,
  now = () => Date.now(),
  gatewayTimeoutMs = GATEWAY_REQUEST_TIMEOUT_MS,
  maxUpstreamResponseBytes = MAX_UPSTREAM_RESPONSE_BYTES
} = {}) {
  let twitchToken = null;
  let twitchTokenExpiresAt = 0;
  let twitchTokenRequest = null;
  const requestScheduler = upstreamScheduler || new UpstreamRequestScheduler({ now });

  async function refreshTwitchToken(credentials) {
    return runWithTimeout(async (operationSignal) => {
      const url = new URL(TWITCH_TOKEN_URL);
      url.searchParams.set("client_id", credentials.clientId);
      url.searchParams.set("client_secret", credentials.clientSecret);
      url.searchParams.set("grant_type", "client_credentials");

      const response = await fetchImpl(url, {
        method: "POST",
        signal: operationSignal
      });
      if (!response.ok) {
        logger.error({ event: "twitch_oauth_failed", status: response.status });
        throw new Error("Failed to authenticate with Twitch OAuth.");
      }

      const data = await response.json();
      if (!data.access_token) {
        throw new Error("Failed to authenticate: Twitch returned an invalid OAuth response.");
      }

      twitchToken = data.access_token;
      twitchTokenExpiresAt = now() + Math.max(60, Number(data.expires_in) || 3600) * 1000;
      return twitchToken;
    }, gatewayTimeoutMs);
  }

  async function getTwitchToken(credentials, rejectedToken) {
    if (rejectedToken && twitchToken === rejectedToken) {
      twitchToken = null;
      twitchTokenExpiresAt = 0;
    }

    const currentTime = now();
    if (twitchToken && twitchTokenExpiresAt > currentTime + 60_000) {
      return twitchToken;
    }

    if (!twitchTokenRequest) {
      // The refresh has its own timeout; one caller leaving must not cancel it.
      twitchTokenRequest = refreshTwitchToken(credentials).finally(() => {
        twitchTokenRequest = null;
      });
    }

    return twitchTokenRequest;
  }

  async function requestIgdb(query, credentials, signal, rejectedToken = null) {
    const token = await withSignal(
      () => getTwitchToken(credentials, rejectedToken), signal
    );
    return requestScheduler.run(async () => {
      const response = await fetchImpl(IGDB_GAMES_URL, {
        method: "POST",
        headers: {
          "Accept": "application/json",
          "Authorization": `Bearer ${token}`,
          "Client-ID": credentials.clientId,
          "Content-Type": "text/plain"
        },
        body: query,
        signal
      });
      return {
        response,
        body: await readResponseBody(response, maxUpstreamResponseBytes),
        token
      };
    }, { signal });
  }

  return async function fetchIgdbUpstream(query, {
    credentials,
    signal = null
  } = {}) {
    if (!hasCredentials(credentials)) {
      logger.error({ event: "igdb_credentials_missing" });
      return jsonResponse({
        code: "service_not_configured",
        error: "IGDB credentials are not configured."
      }, 503);
    }

    let upstreamResult;
    try {
      // One timeout covers token acquisition, pacing, body reads and the 401 retry.
      upstreamResult = await runWithTimeout(async operationSignal => {
        const result = await requestIgdb(query, credentials, operationSignal);
        return result.response.status === 401
          ? requestIgdb(query, credentials, operationSignal, result.token)
          : result;
      }, gatewayTimeoutMs, signal);
    } catch (error) {
      if (error?.code === "upstream_capacity_full") {
        return jsonResponse(
          { code: "service_busy", error: "The data service is busy right now. Try again later." },
          503,
          { "Retry-After": "2" }
        );
      }
      if (["request_aborted", "request_timeout"].includes(error?.code)) {
        if (error.code === "request_timeout") {
          logger.error({ event: "upstream_request_timed_out" });
        }
        return requestTimeoutResponse();
      }
      if (error?.code === "upstream_response_too_large") {
        logger.error({ event: "igdb_response_too_large" });
        return jsonResponse({
          code: "service_unavailable",
          error: "The data service is temporarily unavailable. Try again later."
        }, 502);
      }
      throw error;
    }

    const { response: upstream, body } = upstreamResult;
    const headers = new Headers();
    headers.set("Content-Type", upstream.headers.get("Content-Type") || "application/json; charset=utf-8");
    headers.set("X-GameTracker-Cache", "MISS");

    if (!upstream.ok) {
      logger.error({ event: "igdb_request_failed", status: upstream.status });
      return new Response(body, { status: upstream.status, headers });
    }

    const ttl = cacheTtlForQuery(query);
    headers.set("X-GameTracker-Fetched-At", String(Math.floor(now() / 1000)));
    headers.set("Cache-Control", `public, max-age=0, s-maxage=${ttl}`);
    return new Response(body, { status: upstream.status, headers });
  };
}

function createIgdbGateway({
  cache,
  clientRateLimiter,
  fetchFreshResponse = null,
  fetchImpl = fetch,
  logger = console,
  now = () => Date.now(),
  upstreamScheduler = null,
  gatewayTimeoutMs = GATEWAY_REQUEST_TIMEOUT_MS,
  maxUpstreamResponseBytes = MAX_UPSTREAM_RESPONSE_BYTES
}) {
  const fetchIgdbUpstream = createIgdbUpstreamHandler({
    fetchImpl,
    logger,
    now,
    upstreamScheduler,
    gatewayTimeoutMs,
    maxUpstreamResponseBytes
  });

  return async function handleIgdb(request, {
    clientKey = "unknown-client",
    credentials,
    clientLimiter = clientRateLimiter,
    waitUntil = () => {},
    fetchFreshResponse: requestFetchFreshResponse = fetchFreshResponse
  } = {}) {
    const signal = request.signal;

    if (!hasCredentials(credentials)) {
      logger.error({ event: "igdb_credentials_missing" });
      return jsonResponse({
        code: "service_not_configured",
        error: "IGDB credentials are not configured."
      }, 503);
    }

    if (!await clientLimiter.limit(clientKey)) {
      return jsonResponse(
        { code: "rate_limited", error: "Too many requests. Try again later." },
        429,
        { "Retry-After": "60" }
      );
    }

    let rawQuery;
    try {
      rawQuery = await readRequestText(request);
    } catch (error) {
      if (error?.code !== "request_too_large") throw error;
      return jsonResponse({
        code: "request_too_large",
        error: "The IGDB query is too large."
      }, 413);
    }
    const queryError = validateQuery(rawQuery);
    if (queryError) return jsonResponse({ code: "invalid_query", error: queryError }, 400);

    const query = normalizeQuery(rawQuery);
    const cacheKey = await sha256(query);
    const cachePolicy = getIdCacheRequestPolicy(request, query);
    const cached = !cache || cachePolicy.revalidate
      ? null
      : await cache.get(cacheKey);
    if (
      cached &&
      cachedResponseMeetsMaxAge(cached, cachePolicy.maxAgeSeconds, now())
    ) {
      const headers = new Headers(cached.headers);
      headers.set("X-GameTracker-Cache", "HIT");
      return new Response(cached.body, { status: cached.status, headers });
    }

    let response;
    if (requestFetchFreshResponse) {
      try {
        response = await runWithTimeout(
          operationSignal => requestFetchFreshResponse(query, {
            credentials,
            signal: operationSignal
          }),
          gatewayTimeoutMs,
          signal
        );
      } catch (error) {
        if (["request_aborted", "request_timeout"].includes(error?.code)) {
          return requestTimeoutResponse();
        }
        throw error;
      }
    } else {
      response = await fetchIgdbUpstream(query, { credentials, signal });
    }

    if (!(response instanceof Response)) {
      throw new TypeError("The fresh-response handler must return a Response.");
    }
    if (response.ok && cache) {
      waitUntil(cache.put(cacheKey, response.clone(), cacheTtlForQuery(query)));
    }
    return response;
  };
}

export {
  GATEWAY_REQUEST_TIMEOUT_MS,
  MAX_QUERY_BYTES,
  MAX_UPSTREAM_RESPONSE_BYTES,
  IGDB_MAX_CONCURRENT_REQUESTS,
  IGDB_REQUESTS_PER_SECOND,
  UpstreamRequestScheduler,
  cacheTtlForQuery,
  createIgdbGateway,
  createIgdbUpstreamHandler,
  jsonResponse,
  normalizeIgdbCacheControl,
  normalizeQuery,
  validateQuery
};
