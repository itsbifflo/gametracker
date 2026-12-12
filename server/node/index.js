import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { dirname, extname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { loadServerConfig, hasGameDataCredentials, serializePublicConfig } from "./config.js";
import {
  MAX_QUERY_BYTES,
  createIgdbGateway,
  jsonResponse,
  normalizeIgdbCacheControl
} from "../igdb/gateway.js";
import { FixedWindowRateLimiter, MemoryResponseCache } from "../igdb/memory-adapters.js";

const ENTRY_PATH = fileURLToPath(import.meta.url);
const SERVER_DIRECTORY = dirname(ENTRY_PATH);
const PROJECT_ROOT = resolve(SERVER_DIRECTORY, "../..");
const config = loadServerConfig();
const pendingTasks = new Set();

const CONTENT_TYPES = new Map([
  [".css", "text/css; charset=utf-8"],
  [".html", "text/html; charset=utf-8"],
  [".js", "text/javascript; charset=utf-8"],
  [".json", "application/json; charset=utf-8"],
  [".png", "image/png"],
  [".txt", "text/plain; charset=utf-8"],
  [".woff2", "font/woff2"]
]);

const handleIgdb = createIgdbGateway({
  cache: new MemoryResponseCache({ maxItems: 500 }),
  clientRateLimiter: new FixedWindowRateLimiter({ limit: 60, periodSeconds: 60 })
});

function queueTask(promise) {
  const task = Promise.resolve(promise)
    .catch((error) => console.error({ event: "background_task_failed", message: error.message }))
    .finally(() => pendingTasks.delete(task));
  pendingTasks.add(task);
}

function securityHeaders() {
  return {
    "Content-Security-Policy": "default-src 'self'; base-uri 'self'; object-src 'none'; frame-ancestors 'none'; form-action 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data: blob: https://images.igdb.com https://i.ytimg.com; connect-src 'self' https://images.igdb.com https://www.youtube-nocookie.com; frame-src https://www.youtube-nocookie.com; worker-src 'self'; manifest-src 'self'",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY"
  };
}

function setHeaders(response, status, headers = {}) {
  response.writeHead(status, { ...securityHeaders(), ...headers });
}

function sendBuffer(response, status, body, headers = {}, method = "GET") {
  setHeaders(response, status, {
    "Content-Length": Buffer.byteLength(body),
    ...headers
  });
  response.end(method === "HEAD" ? undefined : body);
}

function sendJson(response, status, payload, headers = {}) {
  sendBuffer(response, status, JSON.stringify(payload), {
    "Cache-Control": "no-store",
    "Content-Type": "application/json; charset=utf-8",
    ...headers
  });
}

function requestOrigin(request) {
  if (config.publicUrl) return new URL(config.publicUrl).origin;
  const forwardedProto = config.trustProxy
    ? request.headers["x-forwarded-proto"]?.split(",")[0]?.trim()
    : null;
  const protocol = ["http", "https"].includes(forwardedProto) ? forwardedProto : "http";
  const host = request.headers.host || `localhost:${config.port}`;
  try {
    return new URL(`${protocol}://${host}`).origin;
  } catch {
    return `http://localhost:${config.port}`;
  }
}

function clientKey(request) {
  if (config.trustProxy) {
    const forwarded = request.headers["x-forwarded-for"]?.split(",")[0]?.trim();
    if (forwarded) return forwarded.slice(0, 200);
  }
  return request.socket.remoteAddress || "unknown-client";
}

async function readBody(request) {
  const chunks = [];
  let totalBytes = 0;
  for await (const chunk of request) {
    totalBytes += chunk.length;
    if (totalBytes > MAX_QUERY_BYTES) {
      const error = new Error("Request body is too large.");
      error.status = 413;
      throw error;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function writeWebResponse(nodeResponse, webResponse) {
  const body = Buffer.from(await webResponse.arrayBuffer());
  setHeaders(nodeResponse, webResponse.status, Object.fromEntries(webResponse.headers));
  nodeResponse.end(body);
}

function isAllowedStaticPath(pathname) {
  return pathname === "/" ||
    ["/index.html", "/style.css", "/sw.js", "/manifest.json", "/robots.txt"].includes(pathname) ||
    pathname.startsWith("/js/") ||
    pathname.startsWith("/assets/");
}

function resolveStaticPath(pathname) {
  const requestedPath = pathname === "/" ? "/index.html" : pathname;
  let decoded;
  try {
    decoded = decodeURIComponent(requestedPath);
  } catch {
    return null;
  }
  if (decoded.includes("\0")) return null;

  const filePath = resolve(PROJECT_ROOT, `.${decoded}`);
  const relativePath = relative(PROJECT_ROOT, filePath);
  if (
    relativePath === ".." ||
    relativePath.startsWith(`..${sep}`) ||
    isAbsolute(relativePath)
  ) {
    return null;
  }

  const canonicalPathname = `/${relativePath.split(sep).join("/")}`;
  if (!isAllowedStaticPath(canonicalPathname)) return null;
  return filePath;
}

function renderIndex(source, origin) {
  return source.replaceAll("https://gametracker.bifflo.com", origin);
}

async function serveStatic(request, response, url) {
  const filePath = resolveStaticPath(url.pathname);
  if (!filePath) return false;

  try {
    let body = await readFile(filePath);
    if (url.pathname === "/" || url.pathname === "/index.html") {
      body = Buffer.from(renderIndex(body.toString("utf8"), requestOrigin(request)));
    }

    const extension = extname(filePath);
    const cacheControl = url.pathname === "/sw.js"
      ? "no-store, no-cache, must-revalidate, max-age=0"
      : [".html", ".css", ".js", ".json"].includes(extension)
        ? "public, no-cache, must-revalidate"
        : "public, max-age=2592000";
    const headers = {
      "Cache-Control": cacheControl,
      "Content-Type": CONTENT_TYPES.get(extension) || "application/octet-stream"
    };
    if (url.pathname === "/sw.js") headers["Service-Worker-Allowed"] = "/";
    sendBuffer(response, 200, body, headers, request.method);
    return true;
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "EISDIR") return false;
    throw error;
  }
}

async function handleRequest(request, response) {
  const url = new URL(request.url || "/", requestOrigin(request));

  if (url.pathname === "/healthz") {
    const configured = hasGameDataCredentials(config);
    sendJson(response, 200, {
      status: configured ? "ok" : "degraded",
      gameData: configured ? "configured" : "not_configured"
    });
    return;
  }

  if (url.pathname === "/config.js") {
    sendBuffer(response, 200, serializePublicConfig(), {
      "Cache-Control": "no-store",
      "Content-Type": "text/javascript; charset=utf-8"
    }, request.method);
    return;
  }

  if (url.pathname === "/api/igdb") {
    if (request.method !== "POST") {
      sendJson(response, 405, { code: "method_not_allowed", error: "Method not allowed." }, {
        "Allow": "POST"
      });
      return;
    }

    const origin = request.headers.origin;
    if (origin && origin !== requestOrigin(request)) {
      sendJson(response, 403, { code: "origin_not_allowed", error: "Origin not allowed." });
      return;
    }

    const body = await readBody(request);
    const headers = { "Content-Type": "text/plain" };
    const cacheControl = normalizeIgdbCacheControl(request.headers["cache-control"]);
    if (cacheControl) headers["Cache-Control"] = cacheControl;
    const requestController = new AbortController();
    const abortRequest = () => requestController.abort();
    const abortOnClose = () => {
      if (!response.writableEnded) abortRequest();
    };
    request.once("aborted", abortRequest);
    response.once?.("close", abortOnClose);
    if (request.aborted) abortRequest();

    try {
      const webRequest = new Request(`${requestOrigin(request)}/api/igdb`, {
        method: "POST",
        headers,
        body,
        signal: requestController.signal
      });
      const webResponse = await handleIgdb(webRequest, {
        clientKey: clientKey(request),
        credentials: config.credentials,
        waitUntil: queueTask
      });
      if (!requestController.signal.aborted) {
        await writeWebResponse(response, webResponse);
      }
    } finally {
      request.off("aborted", abortRequest);
      response.off?.("close", abortOnClose);
    }
    return;
  }

  if (!["GET", "HEAD"].includes(request.method)) {
    sendJson(response, 405, { code: "method_not_allowed", error: "Method not allowed." });
    return;
  }

  if (await serveStatic(request, response, url)) return;
  setHeaders(response, 302, { "Cache-Control": "no-store", "Location": "/" });
  response.end();
}

const server = createServer((request, response) => {
  handleRequest(request, response).catch((error) => {
    console.error({ event: "request_failed", message: error.message });
    if (!response.headersSent) {
      sendJson(response, error.status || 500, {
        code: error.status === 413 ? "request_too_large" : "internal_error",
        error: error.status === 413
          ? "The IGDB query is too large."
          : "The data service is temporarily unavailable. Try again later."
      });
    } else {
      response.end();
    }
  });
});

async function shutdown(signal) {
  console.log(`Received ${signal}; shutting down.`);
  server.close(async () => {
    await Promise.allSettled([...pendingTasks]);
    process.exit(0);
  });
}

const isMainModule = process.argv[1] && resolve(process.argv[1]) === ENTRY_PATH;
if (isMainModule) {
  server.listen(config.port, config.host, () => {
    const address = `http://${config.host}:${config.port}`;
    const igdbStatus = hasGameDataCredentials(config)
      ? ""
      : " IGDB credentials are not configured.";
    console.log(`GameTracker is running at ${address}.${igdbStatus}`);
  });

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

export { handleRequest, server };
