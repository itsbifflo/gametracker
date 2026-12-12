import assert from "node:assert/strict";
import test from "node:test";

globalThis.window = {
    location: { hostname: "localhost" },
    addEventListener() {}
};
globalThis.document = {
    body: {},
    activeElement: null,
    getElementById() {
        return null;
    },
    querySelector() {
        return null;
    },
    querySelectorAll() {
        return [];
    }
};

const {
    focusManualGameTitle,
    getDiscoverCache,
    getDiscoverErrorMessage,
    isDiscoverCacheEntryFresh,
    loadDiscoverFeed,
    openManualGameDialog,
    renderDiscoverGrid,
    saveDiscoverCache,
    updateDiscoverCacheTimestamp
} = await import("../js/discover.js");
const { appFeatures, elements, state } = await import("../js/core.js");
const { dbManager } = await import("../js/database.js");
const {
    getGameServiceErrorMessage,
    queryIGDB,
    refreshCachedDlcDetails
} = await import("../js/igdb.js");

function createTestElement(initialClasses = []) {
    const classes = new Set(initialClasses);
    return {
        children: [],
        classList: {
            add(...names) {
                names.forEach(name => classes.add(name));
            },
            contains(name) {
                return classes.has(name);
            },
            remove(...names) {
                names.forEach(name => classes.delete(name));
            },
            toggle(name, force) {
                if (force === true) classes.add(name);
                else if (force === false) classes.delete(name);
                else if (classes.has(name)) classes.delete(name);
                else classes.add(name);
            }
        },
        innerHTML: "",
        appendChild(child) {
            this.children.push(child);
            return child;
        },
        replaceChildren(...children) {
            this.children = [...children];
            this.innerHTML = "";
        },
        querySelectorAll() {
            return [];
        }
    };
}

test("keeps the latest Discover cache when localStorage is full", () => {
    const originalLocalStorage = globalThis.localStorage;
    const originalPlatformLoader = appFeatures.loadDiscoverPlatformsSetting;
    const latestCache = {
        platforms: [],
        hits: { games: [{ id: 2 }], offset: 100, hasMore: true, lastFetched: 2 },
        anticipated: { games: [], offset: 0, hasMore: true, lastFetched: 0 },
        popular: { games: [], offset: 0, hasMore: true, lastFetched: 0 }
    };

    try {
        appFeatures.loadDiscoverPlatformsSetting = () => [];
        globalThis.localStorage = {
            getItem() {
                return null;
            },
            setItem() {
                throw new Error("Storage quota exceeded");
            },
            removeItem() {}
        };

        saveDiscoverCache(latestCache);
        assert.deepEqual(getDiscoverCache(), latestCache);
    } finally {
        globalThis.localStorage = {
            setItem() {},
            getItem() {
                return null;
            },
            removeItem() {}
        };
        saveDiscoverCache(latestCache);
        if (originalLocalStorage === undefined) delete globalThis.localStorage;
        else globalThis.localStorage = originalLocalStorage;
        if (originalPlatformLoader === undefined) {
            delete appFeatures.loadDiscoverPlatformsSetting;
        } else {
            appFeatures.loadDiscoverPlatformsSetting = originalPlatformLoader;
        }
    }
});

test("focuses a manual game title with the caret at the end", () => {
    for (const value of ["Outer Wilds", ""]) {
        const input = {
            value,
            focused: false,
            selectionStart: null,
            selectionEnd: null,
            focus() {
                this.focused = true;
            },
            setSelectionRange(start, end) {
                this.selectionStart = start;
                this.selectionEnd = end;
            }
        };

        focusManualGameTitle(input);

        assert.equal(input.focused, true);
        assert.equal(input.selectionStart, value.length);
        assert.equal(input.selectionEnd, value.length);
    }
});

test("focuses the manual game title synchronously while opening the dialog", () => {
    const originalValues = new Map();
    const elementStubs = {
        btnAddManualGame: { disabled: true },
        manualGameDialogBackdrop: createTestElement(["hidden"]),
        manualGameTitle: {
            value: "",
            focusCount: 0,
            selectionStart: null,
            selectionEnd: null,
            focus() {
                this.focusCount++;
                document.activeElement = this;
            },
            setSelectionRange(start, end) {
                this.selectionStart = start;
                this.selectionEnd = end;
            }
        }
    };
    const originalDisplayedDiscoverSearchQuery = state.displayedDiscoverSearchQuery;
    const originalActiveDialog = state.activeDialog;
    const originalActiveElement = document.activeElement;

    try {
        Object.entries(elementStubs).forEach(([key, value]) => {
            originalValues.set(key, elements[key]);
            elements[key] = value;
        });
        state.displayedDiscoverSearchQuery = "Outer Wilds";
        state.activeDialog = false;
        document.activeElement = document.body;

        openManualGameDialog();

        assert.equal(elements.manualGameTitle.focusCount, 1);
        assert.equal(elements.manualGameTitle.value, "Outer Wilds");
        assert.equal(elements.manualGameTitle.selectionStart, 11);
        assert.equal(elements.manualGameTitle.selectionEnd, 11);
        assert.equal(
            elements.manualGameDialogBackdrop.classList.contains("hidden"),
            false
        );
    } finally {
        originalValues.forEach((value, key) => {
            elements[key] = value;
        });
        state.displayedDiscoverSearchQuery = originalDisplayedDiscoverSearchQuery;
        state.activeDialog = originalActiveDialog;
        document.activeElement = originalActiveElement;
    }
});

test("shows an offline message for browser network failures", () => {
    const networkError = new TypeError("Failed to fetch");

    assert.equal(getDiscoverErrorMessage(networkError, true), "You are offline.");
    assert.equal(getDiscoverErrorMessage(new Error("Any error"), false), "You are offline.");
});

test("maps game-service failures to stable interface messages", () => {
    const errorWithStatus = (status, message = "Raw upstream details") => {
        const error = new Error(message);
        error.status = status;
        return error;
    };

    assert.equal(
        getDiscoverErrorMessage(errorWithStatus(429), true),
        "Too many requests. Try again later."
    );
    const notConfigured = errorWithStatus(503);
    notConfigured.code = "service_not_configured";
    assert.equal(
        getDiscoverErrorMessage(notConfigured, true),
        "IGDB credentials are not configured."
    );
    assert.equal(
        getDiscoverErrorMessage(errorWithStatus(503), true),
        "The data service is busy right now. Try again later."
    );
    assert.equal(
        getDiscoverErrorMessage(errorWithStatus(502), true),
        "The data service is temporarily unavailable. Try again later."
    );
    assert.equal(
        getDiscoverErrorMessage(errorWithStatus(400), true),
        "Couldn't load games."
    );
    assert.equal(
        getGameServiceErrorMessage(errorWithStatus(400), "details", true),
        "Couldn't load game details. Check your internet connection and try again."
    );
});

test("aborts slow browser game-service requests and reports a timeout", async () => {
    let requestWasAborted = false;

    await assert.rejects(
        queryIGDB("fields name; limit 1;", {
            timeoutMs: 5,
            fetchImpl: async (_url, { signal }) => ({
                ok: true,
                json: async () => new Promise((resolve, reject) => {
                    signal.addEventListener('abort', () => {
                        requestWasAborted = true;
                        reject(signal.reason);
                    }, { once: true });
                })
            })
        }),
        error => {
            assert.equal(error.name, 'TimeoutError');
            assert.equal(error.code, 'request_timeout');
            assert.equal(error.status, 504);
            assert.equal(
                getGameServiceErrorMessage(error, 'discover', true),
                'The data service is temporarily unavailable. Try again later.'
            );
            return true;
        }
    );

    assert.equal(requestWasAborted, true);
});

test("sends the requested metadata cache policy", async () => {
    const requests = [];
    const fetchImpl = async (_url, options) => {
        requests.push(options);
        return Response.json([]);
    };

    await queryIGDB("fields name; limit 1;", { fetchImpl });
    await queryIGDB("fields name; where id = 1; limit 1;", {
        fetchImpl,
        revalidateCache: true
    });
    await queryIGDB("fields name; where id = 2; limit 1;", {
        fetchImpl,
        maxCacheAgeSeconds: 6 * 60 * 60
    });

    assert.equal(new Headers(requests[0].headers).has("Cache-Control"), false);
    assert.equal(
        new Headers(requests[1].headers).get("Cache-Control"),
        "no-cache"
    );
    assert.equal(
        new Headers(requests[2].headers).get("Cache-Control"),
        "max-age=21600"
    );
});

test("preserves the gateway fetch time when caching game details in the browser", async () => {
    const fetchedAt = Math.floor(Date.now() / 1000) - (6 * 24 * 60 * 60);
    const result = await queryIGDB("fields name; where id = 1; limit 1;", {
        includeResponseMetadata: true,
        fetchImpl: async () => Response.json([], {
            headers: { "X-GameTracker-Fetched-At": String(fetchedAt) }
        })
    });

    assert.deepEqual(result, { games: [], fetchedAt });
});

test("live-refreshes only previously cached untracked DLC details", async () => {
    const originalHasTrackedGame = dbManager.hasTrackedGame;
    const originalGetMetadataEntry = dbManager.getMetadataEntry;
    const requests = [];

    try {
        dbManager.hasTrackedGame = id => id === 12;
        dbManager.getMetadataEntry = id => id === 11 ? { id } : null;

        await refreshCachedDlcDetails([{
            dlcs: [{ id: 11 }, { id: 12 }, { id: 13 }, { id: 11 }]
        }], {
            fetchDetails: async (ids, options) => {
                requests.push({ ids, options });
                return [];
            }
        });

        assert.deepEqual(requests, [{
            ids: [11],
            options: { revalidateCache: true }
        }]);
    } finally {
        dbManager.hasTrackedGame = originalHasTrackedGame;
        dbManager.getMetadataEntry = originalGetMetadataEntry;
    }
});

test("treats Discover results as fresh for one day", () => {
    const now = Date.now();
    const entry = {
        games: [{ id: 1 }],
        lastFetched: now - (23 * 60 * 60 * 1000)
    };

    assert.equal(isDiscoverCacheEntryFresh(entry, now), true);
    entry.lastFetched = now - (25 * 60 * 60 * 1000);
    assert.equal(isDiscoverCacheEntryFresh(entry, now), false);
    assert.equal(isDiscoverCacheEntryFresh({ games: [], lastFetched: now }, now), false);
});

test("keeps first-page Discover freshness unchanged when loading more", () => {
    const entry = { lastFetched: 100 };

    updateDiscoverCacheTimestamp(entry, true, 200);
    assert.equal(entry.lastFetched, 100);

    updateDiscoverCacheTimestamp(entry, false, 300);
    assert.equal(entry.lastFetched, 300);
});


test("keeps existing Discover cover nodes when the rendered games are unchanged", () => {
    let createdCards = 0;
    let trackedSection = null;
    const originalCreateDocumentFragment = document.createDocumentFragment;
    const originalCreateGameCard = appFeatures.createGameCard;
    const originalScheduleSwipePreviewWarmup = appFeatures.scheduleSwipePreviewWarmup;
    const originalGetTrackedGame = dbManager.getTrackedGame;
    const originalDisplayedDiscoverSearchQuery = state.displayedDiscoverSearchQuery;
    const originalElementValues = new Map();
    const elementStubs = {
        btnOpenManualGameDialog: null,
        discoverEmpty: createTestElement(["hidden"]),
        discoverError: createTestElement(["hidden"]),
        discoverGrid: createTestElement(["hidden"]),
        discoverLoading: createTestElement()
    };
    const game = {
        id: 42,
        title: "Stable cover",
        cover_url: "https://images.igdb.com/cover-a.jpg",
        screenshot_url: "https://images.igdb.com/banner-a.jpg"
    };

    try {
        Object.entries(elementStubs).forEach(([key, value]) => {
            originalElementValues.set(key, elements[key]);
            elements[key] = value;
        });
        document.createDocumentFragment = () => createTestElement();
        appFeatures.createGameCard = () => {
            createdCards += 1;
            return { addEventListener() {} };
        };
        appFeatures.scheduleSwipePreviewWarmup = () => {};
        dbManager.getTrackedGame = () => trackedSection ? { section: trackedSection } : null;
        state.displayedDiscoverSearchQuery = "";

        renderDiscoverGrid([game]);
        renderDiscoverGrid([{ ...game }]);
        assert.equal(createdCards, 1);

        renderDiscoverGrid([{ ...game, cover_url: "https://images.igdb.com/cover-b.jpg" }]);
        assert.equal(createdCards, 2);

        trackedSection = "library";
        renderDiscoverGrid([{ ...game, cover_url: "https://images.igdb.com/cover-b.jpg" }]);
        assert.equal(createdCards, 3);
    } finally {
        document.createDocumentFragment = originalCreateDocumentFragment;
        appFeatures.createGameCard = originalCreateGameCard;
        appFeatures.scheduleSwipePreviewWarmup = originalScheduleSwipePreviewWarmup;
        dbManager.getTrackedGame = originalGetTrackedGame;
        originalElementValues.forEach((value, key) => {
            elements[key] = value;
        });
        state.displayedDiscoverSearchQuery = originalDisplayedDiscoverSearchQuery;
    }
});

test("keeps expired Discover results when an offline refresh fails", async () => {
    const staleGame = { id: 42, title: "Saved offline game" };
    const staleCache = {
        platforms: [],
        hits: {
            games: [staleGame],
            offset: 50,
            hasMore: true,
            lastFetched: Date.now() - (2 * 24 * 60 * 60 * 1000)
        },
        anticipated: { games: [], offset: 0, hasMore: true, lastFetched: 0 },
        popular: { games: [], offset: 0, hasMore: true, lastFetched: 0 }
    };
    const storage = new Map([["discover_cache", JSON.stringify(staleCache)]]);
    let requestedBody = "";
    const renderedGames = [];
    const originalFetch = globalThis.fetch;
    const originalConsoleError = console.error;
    const originalCreateDocumentFragment = document.createDocumentFragment;
    const originalLocalStorage = globalThis.localStorage;
    const originalState = {
        currentDiscoverTab: state.currentTab.discover,
        isLoadingMoreDiscover: state.isLoadingMoreDiscover,
        discoverSearchQuery: state.discoverSearchQuery
    };
    const originalFeatureValues = new Map();
    const featureStubs = {
        createGameCard(game) {
            renderedGames.push(game);
            return { addEventListener() {} };
        },
        getPlatformFilterQuery() {
            return "";
        },
        loadDiscoverPlatformsSetting() {
            return [];
        },
        openGameDetails() {},
        scheduleSwipePreviewWarmup() {}
    };
    const elementStubs = {
        btnOpenManualGameDialog: null,
        btnRetryDiscover: null,
        discoverEmpty: createTestElement(["hidden"]),
        discoverError: createTestElement(["hidden"]),
        discoverErrorMsg: createTestElement(),
        discoverGrid: createTestElement(["hidden"]),
        discoverLoadMoreContainer: createTestElement(),
        discoverLoading: createTestElement(["hidden"])
    };
    const originalElementValues = new Map();

    try {
        Object.entries(featureStubs).forEach(([key, value]) => {
            originalFeatureValues.set(key, appFeatures[key]);
            appFeatures[key] = value;
        });
        Object.entries(elementStubs).forEach(([key, value]) => {
            originalElementValues.set(key, elements[key]);
            elements[key] = value;
        });
        document.createDocumentFragment = () => createTestElement();
        globalThis.localStorage = {
            getItem(key) {
                return storage.get(key) ?? null;
            },
            removeItem(key) {
                storage.delete(key);
            },
            setItem(key, value) {
                storage.set(key, String(value));
            }
        };
        globalThis.fetch = async (_url, options) => {
            requestedBody = options.body;
            throw new TypeError("Failed to fetch");
        };
        console.error = () => {};
        state.discoverSearchQuery = "";
        state.currentTab.discover = "hits";

        await loadDiscoverFeed();

        const persistedCache = JSON.parse(storage.get("discover_cache"));
        assert.deepEqual(persistedCache.hits.games, [staleGame]);
        assert.equal(persistedCache.hits.offset, 50);
        assert.deepEqual(renderedGames, [staleGame]);
        assert.equal(elements.discoverErrorMsg.textContent, "You are offline.");
        assert.equal(elements.discoverGrid.classList.contains("hidden"), false);
        assert.match(requestedBody, /offset 0;/);
    } finally {
        globalThis.fetch = originalFetch;
        console.error = originalConsoleError;
        document.createDocumentFragment = originalCreateDocumentFragment;
        if (originalLocalStorage === undefined) delete globalThis.localStorage;
        else globalThis.localStorage = originalLocalStorage;
        originalFeatureValues.forEach((value, key) => {
            if (value === undefined) delete appFeatures[key];
            else appFeatures[key] = value;
        });
        originalElementValues.forEach((value, key) => {
            elements[key] = value;
        });
        state.currentTab.discover = originalState.currentDiscoverTab;
        state.isLoadingMoreDiscover = originalState.isLoadingMoreDiscover;
        state.discoverSearchQuery = originalState.discoverSearchQuery;
    }
});
