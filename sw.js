importScripts('js/version.js');

const CACHE_NAME = `gametracker-${globalThis.GAMETRACKER_VERSION}`;
const COVER_CACHE_NAME = 'game-covers-cache';
const BANNER_CACHE_NAME = 'game-banners-cache';
const TRACKED_COVER_CACHE_NAME = 'tracked-game-covers-cache';
const TRACKED_BANNER_CACHE_NAME = 'tracked-game-banners-cache';
const COVER_CACHE_MAX_ITEMS = 300;
const BANNER_CACHE_MAX_ITEMS = 300;
const TRACKED_COVER_DOWNLOAD_CONCURRENCY = 4;
const TRACKED_BANNER_DOWNLOAD_CONCURRENCY = 4;
let pendingTrackedMedia = null;
let trackedMediaSyncPromise = null;
const ASSETS_TO_CACHE = [
    './',
    'index.html',
    'config.js',
    'style.css',
    'js/version.js',
    'js/startup.js',
    'js/app.js',
    'js/analytics.js',
    'js/config.js',
    'js/core.js',
    'js/navigation.js',
    'js/details.js',
    'js/settings.js',
    'js/tracked-games.js',
    'js/igdb.js',
    'js/discover.js',
    'js/swipe.js',
    'js/search.js',
    'js/database.js',
    'manifest.json',
    'assets/icon-192.png',
    'assets/icon-512.png',
    'assets/outfit.woff2',
    'assets/material-symbols-rounded.woff2'
];
// Hosting can redirect index.html to ./; navigation cannot replay that redirect history.
const APP_ROOT_URL = new URL('./', self.location.href).href;
const CACHEABLE_APP_PATHNAMES = new Set(
    ASSETS_TO_CACHE.map(assetUrl => new URL(assetUrl, self.location.href).pathname)
);

function createCanonicalAppRequest(request) {
    const url = new URL(request.url);
    url.search = '';
    url.hash = '';
    return new Request(url.href);
}

async function precacheAppShell() {
    const cache = await caches.open(CACHE_NAME);
    const requests = ASSETS_TO_CACHE.map((assetUrl) => {
        const resolvedUrl = new URL(assetUrl, self.location.href);
        return resolvedUrl.origin === self.location.origin
            ? new Request(resolvedUrl.href, { cache: 'reload' })
            : new Request(resolvedUrl.href);
    });
    await cache.addAll(requests);
    // Do not force activation or claim open tabs; each page must keep one release.
}

self.addEventListener('install', (event) => {
    event.waitUntil(precacheAppShell());
});

async function removeOldAppCaches() {
    const cacheNames = await caches.keys();
    await Promise.all(
        cacheNames
            .filter(name => name.startsWith('gametracker-') && name !== CACHE_NAME)
            .map(name => caches.delete(name))
    );
}

self.addEventListener('activate', (event) => {
    event.waitUntil(removeOldAppCaches());
});

function normalizeTrackedImageUrls(imageUrls, requiredPathSegment) {
    const normalizedUrls = new Set();

    for (const value of imageUrls || []) {
        try {
            const url = new URL(value);
            if (
                url.origin === 'https://images.igdb.com' &&
                url.pathname.includes('/igdb/image/upload/') &&
                url.pathname.includes(requiredPathSegment)
            ) {
                normalizedUrls.add(url.href);
            }
        } catch {}
    }

    return [...normalizedUrls];
}

function createIgdbCorsRequest(url) {
    return new Request(url, {
        mode: 'cors',
        credentials: 'omit'
    });
}

async function cacheTrackedImage(url, trackedCache, disposableCache) {
    try {
        const corsRequest = createIgdbCorsRequest(url);
        const disposableResponse = await disposableCache.match(corsRequest);
        if (disposableResponse) {
            await trackedCache.put(corsRequest, disposableResponse.clone());
            await disposableCache.delete(corsRequest);
            return;
        }

        const networkResponse = await fetch(corsRequest);
        if (networkResponse.ok && networkResponse.type !== 'opaque') {
            await trackedCache.put(corsRequest, networkResponse);
        }
    } catch {
        // A later online event or app start will retry missing tracked images.
    }
}

async function syncTrackedImageCache(imageUrls, {
    trackedCacheName,
    disposableCacheName,
    downloadConcurrency,
    requiredPathSegment,
    shouldContinue = () => true
}) {
    if (!shouldContinue()) return;

    const targetUrls = normalizeTrackedImageUrls(imageUrls, requiredPathSegment);
    const targetUrlSet = new Set(targetUrls);
    const trackedCache = await caches.open(trackedCacheName);
    const disposableCache = await caches.open(disposableCacheName);
    if (!shouldContinue()) return;

    const existingRequests = await trackedCache.keys();
    if (!shouldContinue()) return;

    const existingUrlSet = new Set(existingRequests.map(request => request.url));

    await Promise.all(existingRequests
        .filter(request => !targetUrlSet.has(request.url))
        .map(request => trackedCache.delete(request)));
    if (!shouldContinue()) return;

    const existingTargetUrls = targetUrls.filter(url => existingUrlSet.has(url));
    await Promise.all(existingTargetUrls.map(url => disposableCache.delete(url)));
    if (!shouldContinue()) return;

    const missingUrls = targetUrls.filter(url => !existingUrlSet.has(url));
    let nextIndex = 0;
    const downloadNext = async () => {
        while (nextIndex < missingUrls.length && shouldContinue()) {
            const url = missingUrls[nextIndex];
            nextIndex += 1;
            await cacheTrackedImage(url, trackedCache, disposableCache);
        }
    };

    const workerCount = Math.min(downloadConcurrency, missingUrls.length);
    await Promise.all(Array.from({ length: workerCount }, downloadNext));
}

async function syncTrackedMediaCaches({ coverUrls, bannerUrls }) {
    const shouldContinue = () => pendingTrackedMedia === null;

    await syncTrackedImageCache(coverUrls, {
        trackedCacheName: TRACKED_COVER_CACHE_NAME,
        disposableCacheName: COVER_CACHE_NAME,
        downloadConcurrency: TRACKED_COVER_DOWNLOAD_CONCURRENCY,
        requiredPathSegment: '/t_cover_',
        shouldContinue
    });

    if (!shouldContinue()) return;

    await syncTrackedImageCache(bannerUrls, {
        trackedCacheName: TRACKED_BANNER_CACHE_NAME,
        disposableCacheName: BANNER_CACHE_NAME,
        downloadConcurrency: TRACKED_BANNER_DOWNLOAD_CONCURRENCY,
        requiredPathSegment: '/t_screenshot_',
        shouldContinue
    });
}

function queueTrackedMediaCacheSync(coverUrls, bannerUrls) {
    pendingTrackedMedia = { coverUrls, bannerUrls };
    if (trackedMediaSyncPromise) return trackedMediaSyncPromise;

    trackedMediaSyncPromise = (async () => {
        while (pendingTrackedMedia !== null) {
            const nextTrackedMedia = pendingTrackedMedia;
            pendingTrackedMedia = null;
            await syncTrackedMediaCaches(nextTrackedMedia);
        }
    })().finally(() => {
        trackedMediaSyncPromise = null;
    });

    return trackedMediaSyncPromise;
}

self.addEventListener('message', (event) => {
    if (event.data?.type !== 'SYNC_TRACKED_MEDIA') return;
    const coverUrls = Array.isArray(event.data.coverUrls) ? event.data.coverUrls : [];
    const bannerUrls = Array.isArray(event.data.bannerUrls) ? event.data.bannerUrls : [];
    event.waitUntil(queueTrackedMediaCacheSync(coverUrls, bannerUrls));
});

function getIgdbImageCacheConfig(url) {
    const isBanner = url.pathname.includes('/t_screenshot_');
    return isBanner
        ? {
            cacheName: BANNER_CACHE_NAME,
            trackedCacheName: TRACKED_BANNER_CACHE_NAME,
            maxItems: BANNER_CACHE_MAX_ITEMS
        }
        : {
            cacheName: COVER_CACHE_NAME,
            trackedCacheName: TRACKED_COVER_CACHE_NAME,
            maxItems: COVER_CACHE_MAX_ITEMS
        };
}

async function getIgdbImage(request) {
    const corsRequest = createIgdbCorsRequest(request.url);
    const { cacheName, trackedCacheName, maxItems } = getIgdbImageCacheConfig(
        new URL(request.url)
    );
    const trackedCache = await caches.open(trackedCacheName);
    const trackedResponse = await trackedCache.match(corsRequest);
    if (trackedResponse) return { response: trackedResponse, cacheWrite: null };

    const cache = await caches.open(cacheName);
    const cachedResponse = await cache.match(corsRequest);
    if (cachedResponse) return { response: cachedResponse, cacheWrite: null };

    try {
        const networkResponse = await fetch(corsRequest);
        let cacheWrite = null;
        if (networkResponse.ok && networkResponse.type !== 'opaque') {
            cacheWrite = cache.put(corsRequest, networkResponse.clone())
                .then(() => limitCacheSize(cacheName, maxItems));
        }
        return { response: networkResponse, cacheWrite };
    } catch {
        return { response: Response.error(), cacheWrite: null };
    }
}

async function getAppShellResponse(request) {
    const cache = await caches.open(CACHE_NAME);
    const cacheRequest = request.mode === 'navigate'
        ? APP_ROOT_URL
        : createCanonicalAppRequest(request);
    // Never mix this release with files from the network or another cache.
    return (await cache.match(cacheRequest)) || Response.error();
}

self.addEventListener('fetch', (event) => {
    const { request } = event;
    const url = new URL(request.url);

    if (request.method !== 'GET') {
        event.respondWith(fetch(request));
        return;
    }

    if (url.hostname === 'images.igdb.com' && url.pathname.includes('/image/')) {
        const imageResult = getIgdbImage(request);
        event.respondWith(imageResult.then(result => result.response));
        event.waitUntil(
            imageResult
                .then(result => result.cacheWrite)
                .catch(() => null)
        );
        return;
    }

    if (url.origin !== self.location.origin) {
        return;
    }

    if (url.pathname === '/config.js') {
        const configCacheRequest = createCanonicalAppRequest(request);
        event.respondWith(
            fetch(new Request(request, { cache: 'no-store' }))
                .then(async response => {
                    if (response.ok) {
                        const cache = await caches.open(CACHE_NAME);
                        await cache.put(configCacheRequest, response.clone());
                    }
                    return response;
                })
                .catch(async () => {
                    const cache = await caches.open(CACHE_NAME);
                    return (await cache.match(configCacheRequest)) || Response.error();
                })
        );
        return;
    }

    if (request.mode === 'navigate') {
        event.respondWith(getAppShellResponse(request));
        return;
    }

    if (!CACHEABLE_APP_PATHNAMES.has(url.pathname)) {
        return;
    }

    event.respondWith(getAppShellResponse(request));
});

async function limitCacheSize(cacheName, maxItems) {
    const cache = await caches.open(cacheName);
    const keys = await cache.keys();
    const excessKeys = keys.slice(0, Math.max(0, keys.length - maxItems));
    await Promise.all(excessKeys.map(key => cache.delete(key)));
}
