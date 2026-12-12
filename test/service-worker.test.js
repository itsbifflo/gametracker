import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const serviceWorkerSource = readFileSync(
    new URL("../sw.js", import.meta.url),
    "utf8"
);
const versionSource = readFileSync(
    new URL("../js/version.js", import.meta.url),
    "utf8"
);
const versionContext = {};
vm.runInNewContext(versionSource, versionContext);
const currentAppVersion = versionContext.GAMETRACKER_VERSION;
const currentAppCacheName = `gametracker-${currentAppVersion}`;

assert.match(
    currentAppVersion,
    /^\d+\.\d+\.\d+$/,
    "js/version.js should declare a semantic GAMETRACKER_VERSION"
);

function createResponse(label, {
    status = 200,
    type = "basic",
    redirected = false,
    headers = {}
} = {}) {
    const responseHeaders = new Headers(headers);
    return {
        label,
        status,
        type,
        redirected,
        headers: responseHeaders,
        ok: status >= 200 && status < 300,
        clone() {
            return createResponse(`${label}-clone`, {
                status,
                type,
                redirected,
                headers: responseHeaders
            });
        }
    };
}

function loadServiceWorker({
    appVersion = currentAppVersion,
    cacheNames = [currentAppCacheName],
    globalCacheMatch = () => null,
    namedCacheMatch = () => null,
    namedCacheKeys = () => [],
    addAllImpl = async () => {},
    fetchImpl = async () => createResponse("network")
} = {}) {
    const listeners = {};
    const calls = {
        addAll: [],
        cacheDelete: [],
        cacheMatch: [],
        cachePut: [],
        claim: 0,
        fetch: [],
        importScripts: [],
        open: [],
        skipWaiting: 0
    };

    class FakeRequest {
        constructor(input, init = {}) {
            const source = typeof input === "string" ? { url: input } : input;
            this.url = source.url;
            this.method = init.method || source.method || "GET";
            this.mode = init.mode || source.mode || "cors";
            this.cache = init.cache || source.cache || "default";
            this.credentials = init.credentials || source.credentials || "same-origin";
        }
    }

    const cacheObjects = new Map();
    const getCache = (name) => {
        if (!cacheObjects.has(name)) {
            cacheObjects.set(name, {
                async addAll(requests) {
                    calls.addAll.push({ name, requests });
                    await addAllImpl(name, requests);
                },
                async delete(request) {
                    calls.cacheDelete.push({ name, request });
                    return true;
                },
                async keys() {
                    return namedCacheKeys(name);
                },
                async match(request) {
                    calls.cacheMatch.push({ name, request });
                    return namedCacheMatch(name, request);
                },
                async put(request, response) {
                    calls.cachePut.push({ name, request, response });
                }
            });
        }
        return cacheObjects.get(name);
    };

    const context = {
        URL,
        Request: FakeRequest,
        Response: {
            error() {
                return createResponse("error", { status: 0, type: "error" });
            }
        },
        caches: {
            async delete(name) {
                calls.cacheDelete.push({ name });
                return true;
            },
            async keys() {
                return cacheNames;
            },
            async match(request) {
                return globalCacheMatch(request);
            },
            async open(name) {
                calls.open.push(name);
                return getCache(name);
            }
        },
        async fetch(request) {
            calls.fetch.push(request);
            return fetchImpl(request);
        },
        importScripts(...scriptUrls) {
            calls.importScripts.push(...scriptUrls);
            for (const scriptUrl of scriptUrls) {
                if (scriptUrl !== "js/version.js") {
                    throw new Error(`Unexpected imported script: ${scriptUrl}`);
                }
                context.GAMETRACKER_VERSION = appVersion;
            }
        },
        self: {
            location: {
                href: "https://gametracker.bifflo.com/sw.js",
                origin: "https://gametracker.bifflo.com"
            },
            clients: {
                async claim() {
                    calls.claim += 1;
                }
            },
            async skipWaiting() {
                calls.skipWaiting += 1;
            },
            addEventListener(type, handler) {
                listeners[type] = handler;
            }
        }
    };

    vm.runInNewContext(serviceWorkerSource, context);
    return { calls, FakeRequest, listeners };
}

function dispatchExtendableEvent(handler, request) {
    const pending = [];
    let responsePromise = null;

    handler({
        request,
        respondWith(value) {
            responsePromise = Promise.resolve(value);
        },
        waitUntil(value) {
            pending.push(Promise.resolve(value));
        }
    });

    return {
        pending,
        response: () => responsePromise
    };
}

function dispatchMessageEvent(handler, data) {
    const pending = [];
    handler({
        data,
        waitUntil(value) {
            pending.push(Promise.resolve(value));
        }
    });
    return { pending };
}

test("precaches every application module with reload semantics", async () => {
    const { calls, listeners } = loadServiceWorker();
    const event = dispatchExtendableEvent(listeners.install);

    await Promise.all(event.pending);

    assert.equal(calls.addAll.length, 1);
    assert.equal(calls.addAll[0].name, currentAppCacheName);
    assert.equal(calls.skipWaiting, 0);
    assert.deepEqual(calls.importScripts, ["js/version.js"]);
    assert.ok(calls.addAll[0].requests.every(request => request.cache === "reload"));

    const cachedPaths = new Set(
        calls.addAll[0].requests.map(request => new URL(request.url).pathname)
    );
    for (const path of [
        "/",
        "/index.html",
        "/config.js",
        "/style.css",
        "/js/version.js",
        "/js/startup.js",
        "/js/app.js",
        "/js/analytics.js",
        "/js/config.js",
        "/js/core.js",
        "/js/database.js",
        "/js/details.js",
        "/js/discover.js",
        "/js/igdb.js",
        "/js/tracked-games.js",
        "/js/navigation.js",
        "/js/search.js",
        "/js/settings.js",
        "/js/swipe.js"
    ]) {
        assert.ok(cachedPaths.has(path), `${path} should be precached`);
    }
});

test("activation removes old application caches while preserving current and unrelated caches", async () => {
    const { calls, listeners } = loadServiceWorker({
        cacheNames: [
            "gametracker-0.0.172",
            "gametracker-0.0.173",
            currentAppCacheName,
            "unrelated-app-cache",
            "game-covers-cache",
            "game-banners-cache",
            "tracked-game-covers-cache",
            "tracked-game-banners-cache"
        ]
    });
    const event = dispatchExtendableEvent(listeners.activate);

    await Promise.all(event.pending);

    assert.deepEqual(
        calls.cacheDelete.filter(call => typeof call.name === "string"),
        [
            { name: "gametracker-0.0.172" },
            { name: "gametracker-0.0.173" }
        ]
    );
    assert.equal(calls.claim, 0);
});

test("uses the cached app shell for an unseen navigation while offline", async () => {
    const appShell = createResponse("app-shell");
    const { calls, FakeRequest, listeners } = loadServiceWorker({
        namedCacheMatch(name, request) {
            if (
                name === currentAppCacheName &&
                request === "https://gametracker.bifflo.com/"
            ) {
                return appShell;
            }
            return null;
        },
        fetchImpl: async () => {
            throw new TypeError("Failed to fetch");
        }
    });
    const request = new FakeRequest(
        "https://gametracker.bifflo.com/?utm_source=homescreen",
        { mode: "navigate" }
    );
    const event = dispatchExtendableEvent(listeners.fetch, request);

    assert.equal(await event.response(), appShell);
    await Promise.all(event.pending);
    assert.ok(calls.open.includes(currentAppCacheName));
    assert.equal(calls.fetch.length, 0);
});

test("uses the active release's HTML for navigation even when the network has a new release", async () => {
    const appShell = createResponse("app-shell");
    const network = createResponse("network", {
        headers: { "Content-Type": "text/html; charset=utf-8" }
    });
    const { calls, FakeRequest, listeners } = loadServiceWorker({
        namedCacheMatch(name, request) {
            if (
                name === currentAppCacheName &&
                request === "https://gametracker.bifflo.com/"
            ) {
                return appShell;
            }
            return null;
        },
        fetchImpl: async () => network
    });
    const request = new FakeRequest(
        "https://gametracker.bifflo.com/new-route",
        { mode: "navigate" }
    );
    const event = dispatchExtendableEvent(listeners.fetch, request);

    assert.equal(await event.response(), appShell);
    assert.equal(calls.fetch.length, 0);
    assert.equal(calls.cachePut.length, 0);
});

test("serves navigation without redirect history when hosting redirects index.html to the root", async () => {
    const origin = "https://gametracker.bifflo.com";
    const appShell = createResponse("app-shell");
    // Cache.addAll follows the hosting redirect and retains its history.
    const redirectedShell = createResponse("app-shell", { redirected: true });
    const { calls, FakeRequest, listeners } = loadServiceWorker({
        namedCacheMatch(name, request) {
            if (name !== currentAppCacheName) return null;
            if (request === `${origin}/`) return appShell;
            if (request === `${origin}/index.html`) return redirectedShell;
            return null;
        },
        fetchImpl: async () => {
            throw new TypeError("Offline");
        }
    });

    for (const path of ["/", "/?utm_source=homescreen", "/index.html", "/new-route"]) {
        const request = new FakeRequest(`${origin}${path}`, { mode: "navigate" });
        const event = dispatchExtendableEvent(listeners.fetch, request);
        const response = await event.response();

        assert.equal(response.status, 200);
        assert.equal(
            response.redirected,
            false,
            `Navigation to ${path} must not replay a followed redirect`
        );
        assert.equal(response, appShell);
        await Promise.all(event.pending);
    }

    assert.equal(calls.fetch.length, 0);
    assert.equal(calls.cachePut.length, 0);
});

test("serves shell assets from their own release without background replacement", async () => {
    const cached = createResponse("cached");
    const network = createResponse("network");
    const { calls, FakeRequest, listeners } = loadServiceWorker({
        globalCacheMatch: () => createResponse("different-release"),
        namedCacheMatch: name => name === currentAppCacheName ? cached : null,
        fetchImpl: async () => network
    });
    const request = new FakeRequest("https://gametracker.bifflo.com/style.css");
    const event = dispatchExtendableEvent(listeners.fetch, request);

    assert.equal(await event.response(), cached);
    await Promise.all(event.pending);
    assert.equal(calls.cachePut.length, 0);
    assert.equal(calls.fetch.length, 0);
});

test("canonicalizes application asset query strings in the cache", async () => {
    const cached = createResponse("cached");
    const network = createResponse("network");
    const { calls, FakeRequest, listeners } = loadServiceWorker({
        namedCacheMatch(name, request) {
            return request.url === "https://gametracker.bifflo.com/style.css"
                ? cached
                : null;
        },
        fetchImpl: async () => network
    });
    const request = new FakeRequest(
        "https://gametracker.bifflo.com/style.css?cache-bust=one"
    );
    const event = dispatchExtendableEvent(listeners.fetch, request);

    assert.equal(await event.response(), cached);
    await Promise.all(event.pending);
    assert.equal(calls.cachePut.length, 0);
    assert.equal(
        calls.cacheMatch[0].request.url,
        "https://gametracker.bifflo.com/style.css"
    );
    assert.equal(calls.fetch.length, 0);
});

test("does not retain arbitrary same-origin GET requests", () => {
    const { calls, FakeRequest, listeners } = loadServiceWorker();
    const request = new FakeRequest(
        "https://gametracker.bifflo.com/unrelated-resource?cache-key=one"
    );
    const event = dispatchExtendableEvent(listeners.fetch, request);

    assert.equal(event.response(), null);
    assert.equal(calls.fetch.length, 0);
    assert.equal(calls.cachePut.length, 0);
});

test("does not store arbitrary navigation routes in the app-shell cache", async () => {
    const { calls, FakeRequest, listeners } = loadServiceWorker();
    const requests = [
        new FakeRequest("https://gametracker.bifflo.com/route-one?source=one", {
            mode: "navigate"
        }),
        new FakeRequest("https://gametracker.bifflo.com/route-two?source=two", {
            mode: "navigate"
        })
    ];

    for (const request of requests) {
        const event = dispatchExtendableEvent(listeners.fetch, request);
        await event.response();
        await Promise.all(event.pending);
    }

    assert.equal(calls.cachePut.length, 0);
});

test("does not repair a missing shell file from an incompatible release", async () => {
    const { calls, FakeRequest, listeners } = loadServiceWorker({
        globalCacheMatch: () => createResponse("different-release"),
        fetchImpl: async () => createResponse("new-release")
    });
    const requests = [
        new FakeRequest("https://gametracker.bifflo.com/", { mode: "navigate" }),
        new FakeRequest("https://gametracker.bifflo.com/index.html", {
            mode: "navigate"
        }),
        new FakeRequest("https://gametracker.bifflo.com/js/details.js")
    ];

    for (const request of requests) {
        const event = dispatchExtendableEvent(listeners.fetch, request);
        assert.equal((await event.response()).status, 0);
        await Promise.all(event.pending);
    }

    assert.equal(calls.fetch.length, 0);
    assert.equal(calls.cachePut.length, 0);
});

test("an interrupted installation leaves the active release's modules intact", async () => {
    const origin = 'https://gametracker.bifflo.com';
    const oldCache = new Map([
        [`${origin}/js/app.js`, createResponse('imports-old-helper')],
        [`${origin}/js/details.js`, createResponse('exports-old-helper')]
    ]);
    const active = loadServiceWorker({
        appVersion: '1.0.0',
        namedCacheMatch: (name, request) => name === 'gametracker-1.0.0'
            ? oldCache.get(request.url)
            : null,
        fetchImpl: async request => {
            if (request.url.endsWith('/details.js')) throw new TypeError('Offline');
            return createResponse('imports-new-helper');
        }
    });
    const update = loadServiceWorker({
        appVersion: '1.0.1',
        addAllImpl: async () => { throw new TypeError('Incomplete download'); }
    });
    const installation = dispatchExtendableEvent(update.listeners.install);
    await assert.rejects(Promise.all(installation.pending), /Incomplete download/);
    assert.equal(update.calls.skipWaiting, 0);
    assert.equal(update.calls.cacheDelete.length, 0);

    for (let reload = 0; reload < 2; reload += 1) {
        for (const [url, response] of oldCache) {
            const event = dispatchExtendableEvent(active.listeners.fetch, new active.FakeRequest(url));
            assert.equal(await event.response(), response);
            await Promise.all(event.pending);
        }
    }
    assert.equal(active.calls.cachePut.length, 0);
    assert.equal(active.calls.fetch.length, 0);
});

test("loads runtime configuration from the network without browser caching", async () => {
    const network = createResponse("runtime-config");
    const { calls, FakeRequest, listeners } = loadServiceWorker({
        fetchImpl: async () => network
    });
    const request = new FakeRequest("https://gametracker.bifflo.com/config.js");
    const event = dispatchExtendableEvent(listeners.fetch, request);

    assert.equal(await event.response(), network);
    assert.equal(calls.fetch[0].cache, "no-store");
    assert.equal(calls.cachePut.length, 1);
    assert.equal(calls.cachePut[0].name, currentAppCacheName);
});

test("canonicalizes runtime configuration query strings in the cache", async () => {
    const network = createResponse("runtime-config");
    const { calls, FakeRequest, listeners } = loadServiceWorker({
        fetchImpl: async () => network
    });
    const request = new FakeRequest(
        "https://gametracker.bifflo.com/config.js?cache-bust=one"
    );
    const event = dispatchExtendableEvent(listeners.fetch, request);

    assert.equal(await event.response(), network);
    assert.equal(
        calls.cachePut[0].request.url,
        "https://gametracker.bifflo.com/config.js"
    );
});

test("falls back to the cached runtime configuration while offline", async () => {
    const cached = createResponse("cached-runtime-config");
    const { calls, FakeRequest, listeners } = loadServiceWorker({
        globalCacheMatch: () => createResponse("different-release"),
        namedCacheMatch: name => name === currentAppCacheName ? cached : null,
        fetchImpl: async () => {
            throw new TypeError("Failed to fetch");
        }
    });
    const request = new FakeRequest("https://gametracker.bifflo.com/config.js");
    const event = dispatchExtendableEvent(listeners.fetch, request);

    assert.equal(await event.response(), cached);
    assert.equal(calls.fetch[0].cache, "no-store");
    assert.equal(calls.cachePut.length, 0);
});

test("serves tracked IGDB covers without using the network", async () => {
    const trackedCover = createResponse("tracked-cover", { type: "cors" });
    const { calls, FakeRequest, listeners } = loadServiceWorker({
        namedCacheMatch(name) {
            return name === "tracked-game-covers-cache" ? trackedCover : null;
        }
    });
    const request = new FakeRequest(
        "https://images.igdb.com/igdb/image/upload/t_cover_big/cover.jpg"
    );
    const event = dispatchExtendableEvent(listeners.fetch, request);

    assert.equal(await event.response(), trackedCover);
    await Promise.all(event.pending);
    assert.equal(calls.fetch.length, 0);
});

test("serves tracked IGDB banners without using the network", async () => {
    const trackedBanner = createResponse("tracked-banner", { type: "cors" });
    const { calls, FakeRequest, listeners } = loadServiceWorker({
        namedCacheMatch(name) {
            return name === "tracked-game-banners-cache" ? trackedBanner : null;
        }
    });
    const request = new FakeRequest(
        "https://images.igdb.com/igdb/image/upload/t_screenshot_med/banner.jpg"
    );
    const event = dispatchExtendableEvent(listeners.fetch, request);

    assert.equal(await event.response(), trackedBanner);
    await Promise.all(event.pending);
    assert.equal(calls.fetch.length, 0);
});

test("finishes tracked covers before downloading tracked banners", async () => {
    const coverUrl = "https://images.igdb.com/igdb/image/upload/t_cover_big/cover.jpg";
    const bannerUrl = "https://images.igdb.com/igdb/image/upload/t_screenshot_med/banner.jpg";
    const { calls, listeners } = loadServiceWorker({
        fetchImpl: async () => createResponse("network", { type: "cors" })
    });
    const event = dispatchMessageEvent(listeners.message, {
        type: "SYNC_TRACKED_MEDIA",
        coverUrls: [coverUrl],
        bannerUrls: [bannerUrl]
    });

    await Promise.all(event.pending);

    assert.deepEqual(calls.fetch.map(request => request.url), [coverUrl, bannerUrl]);
    assert.deepEqual(calls.cachePut.map(call => ({
        name: call.name,
        url: call.request.url
    })), [
        { name: "tracked-game-covers-cache", url: coverUrl },
        { name: "tracked-game-banners-cache", url: bannerUrl }
    ]);
});

test("promotes an existing disposable banner without downloading it again", async () => {
    const bannerUrl = "https://images.igdb.com/igdb/image/upload/t_screenshot_med/cached.jpg";
    const disposableBanner = createResponse("disposable-banner", { type: "cors" });
    const { calls, listeners } = loadServiceWorker({
        namedCacheMatch(name) {
            return name === "game-banners-cache" ? disposableBanner : null;
        }
    });
    const event = dispatchMessageEvent(listeners.message, {
        type: "SYNC_TRACKED_MEDIA",
        coverUrls: [],
        bannerUrls: [bannerUrl]
    });

    await Promise.all(event.pending);

    assert.equal(calls.fetch.length, 0);
    assert.equal(calls.cachePut.length, 1);
    assert.equal(calls.cachePut[0].name, "tracked-game-banners-cache");
    assert.equal(calls.cachePut[0].request.url, bannerUrl);
    assert.ok(calls.cacheDelete.some(call => (
        call.name === "game-banners-cache" && call.request.url === bannerUrl
    )));
});

test("removes covers and banners that are no longer pinned by tracked games", async () => {
    const coverUrl = "https://images.igdb.com/igdb/image/upload/t_cover_big/removed.jpg";
    const bannerUrl = "https://images.igdb.com/igdb/image/upload/t_screenshot_med/removed.jpg";
    const { calls, listeners } = loadServiceWorker({
        namedCacheKeys(name) {
            if (name === "tracked-game-covers-cache") return [{ url: coverUrl }];
            if (name === "tracked-game-banners-cache") return [{ url: bannerUrl }];
            return [];
        }
    });
    const event = dispatchMessageEvent(listeners.message, {
        type: "SYNC_TRACKED_MEDIA",
        coverUrls: [],
        bannerUrls: []
    });

    await Promise.all(event.pending);

    assert.ok(calls.cacheDelete.some(call => (
        call.name === "tracked-game-covers-cache" && call.request.url === coverUrl
    )));
    assert.ok(calls.cacheDelete.some(call => (
        call.name === "tracked-game-banners-cache" && call.request.url === bannerUrl
    )));
});

test("sends non-GET requests directly to the network", async () => {
    const network = createResponse("network");
    const { calls, FakeRequest, listeners } = loadServiceWorker({
        fetchImpl: async () => network
    });
    const request = new FakeRequest(
        "https://gametracker.bifflo.com/api/example",
        { method: "POST" }
    );
    const event = dispatchExtendableEvent(listeners.fetch, request);

    assert.equal(await event.response(), network);
    assert.equal(calls.fetch[0], request);
});

test("lets the browser handle unrelated third-party requests", () => {
    const { FakeRequest, listeners } = loadServiceWorker();
    const request = new FakeRequest("https://i.ytimg.com/vi/video-id/mqdefault.jpg");
    const event = dispatchExtendableEvent(listeners.fetch, request);

    assert.equal(event.response(), null);
});
