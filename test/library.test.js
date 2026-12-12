import assert from "node:assert/strict";
import test from "node:test";

globalThis.window = {
    location: { hostname: "localhost" },
    addEventListener() {}
};
const preloadedImageUrls = [];
globalThis.Image = class {
    set src(value) {
        preloadedImageUrls.push({ url: value, crossOrigin: this.crossOrigin });
    }
};
globalThis.document = {
    activeElement: null,
    getElementById() {
        return null;
    },
    querySelectorAll() {
        return [];
    },
    createTextNode(textContent) {
        return { textContent };
    },
    createElement(tagName) {
        const element = {
            tagName,
            className: "",
            dataset: {},
            attributes: {},
            children: [],
            listeners: {},
            listenerAddCounts: {},
            appendChild(child) {
                child.remove?.();
                child.parentElement = this;
                this.children.push(child);
                return child;
            },
            insertBefore(child, reference) {
                child.remove?.();
                child.parentElement = this;
                if (!reference) {
                    this.children.push(child);
                    return child;
                }
                const index = this.children.indexOf(reference);
                this.children.splice(index === -1 ? this.children.length : index, 0, child);
                return child;
            },
            replaceChildren(...children) {
                const containedFocus = document.activeElement !== this &&
                    this.contains(document.activeElement);
                this.children.forEach(child => {
                    child.parentElement = null;
                });
                this.children = [];
                children.forEach(child => this.appendChild(child));
                if (containedFocus) document.activeElement = null;
            },
            contains(target) {
                return target === this || this.children.some(child => child.contains?.(target));
            },
            closest(selector) {
                if (!selector.startsWith('.')) return null;
                const className = selector.slice(1);
                let current = this;
                while (current) {
                    if (current.className?.split(/\s+/).includes(className)) return current;
                    current = current.parentElement;
                }
                return null;
            },
            focus(options) {
                this.focusOptions = options;
                document.activeElement = this;
            },
            remove() {
                if (!this.parentElement) return;
                if (this.contains(document.activeElement)) document.activeElement = null;
                const index = this.parentElement.children.indexOf(this);
                if (index !== -1) this.parentElement.children.splice(index, 1);
                this.parentElement = null;
            },
            replaceWith(replacement) {
                if (!this.parentElement) return;
                const index = this.parentElement.children.indexOf(this);
                if (index === -1) return;
                replacement.parentElement = this.parentElement;
                this.parentElement.children[index] = replacement;
                this.parentElement = null;
            },
            setAttribute(name, value) {
                this.attributes[name] = String(value);
            },
            getAttribute(name) {
                return this.attributes[name] ?? null;
            },
            click() {
                this.listeners.click?.({});
            },
            addEventListener(name, callback) {
                this.listenerAddCounts[name] = (this.listenerAddCounts[name] || 0) + 1;
                const existing = this.listeners[name];
                this.listeners[name] = existing
                    ? (...args) => {
                        existing(...args);
                        callback(...args);
                    }
                    : callback;
            }
        };
        element.classList = {
            add(...tokens) {
                const classes = new Set(element.className.split(/\s+/).filter(Boolean));
                tokens.forEach(token => classes.add(token));
                element.className = Array.from(classes).join(" ");
            },
            contains(token) {
                return element.className.split(/\s+/).includes(token);
            },
            remove(...tokens) {
                const removed = new Set(tokens);
                element.className = element.className
                    .split(/\s+/)
                    .filter(token => token && !removed.has(token))
                    .join(" ");
            },
            toggle(token, force) {
                const shouldAdd = force === undefined
                    ? !this.contains(token)
                    : force;
                if (shouldAdd) {
                    this.add(token);
                } else {
                    this.remove(token);
                }
                return shouldAdd;
            }
        };
        Object.defineProperty(element, "innerHTML", {
            get() {
                return "";
            },
            set(value) {
                if (value === "") element.replaceChildren();
            }
        });
        if (tagName === "img") {
            element.decode = () => Promise.resolve();
        }
        return element;
    }
};

const {
    CONTINUOUS_OPEN_METADATA_FAILURE_RETRY_MS,
    CONTINUOUS_OPEN_METADATA_CHECK_INTERVAL_MS,
    NEWLY_TRACKED_GAME_CACHE_MAX_AGE_SECONDS,
    NO_DATE_FILTER_VALUE,
    collectTrackedMediaUrls,
    createContinuousOpenMetadataRefreshCheck,
    createGameCard,
    createTrackedGameMetadataRefreshCoordinator,
    filterAndSortBeatenGames,
    getBeatenFilterAvailability,
    getBeatenFilterModel,
    getBeatenPlatformOrder,
    getTrackedDetailsRefreshCandidates,
    getTrackedGamesDueForMetadataRefresh,
    getSwipeCoverReuseKey,
    getWishlistTabCounts,
    isGameMetadataPending,
    prepareBannerPreload,
    refreshAfterReconnect,
    refreshActiveDetailsAfterMetadataRefresh,
    refreshGameMetadataBatch,
    resetBeatenFilterChips,
    renderFilterChips,
    retryFailedGameCardCovers,
    setupContinuousOpenMetadataRefresh
} = await import("../js/tracked-games.js");
const { appFeatures, elements, saveTrackedGameToDb, state } = await import("../js/core.js");
const { dbManager } = await import("../js/database.js");
const { settleSwipe } = await import("../js/swipe.js");
const {
    canOpenDlcDetails,
    getGameReleaseText,
    getTrackedParentDlcFallback,
    refreshRenderedDlcAvailability,
    renderGameDlcs,
    renderGameStoreLinks,
    renderPlaythroughs,
    restartPlaythroughConfirmationAnimation,
    retryFailedDetailCovers
} = await import("../js/details.js");

appFeatures.prepareBannerPreload = prepareBannerPreload;

function createDeferred() {
    let resolve;
    let reject;
    const promise = new Promise((resolvePromise, rejectPromise) => {
        resolve = resolvePromise;
        reject = rejectPromise;
    });
    return { promise, resolve, reject };
}

test("retries covers, game metadata, and tracked media after reconnecting", () => {
    const calls = [];

    refreshAfterReconnect({
        retryCovers: () => calls.push("covers"),
        syncMedia: () => calls.push("media"),
        refreshGameMetadata: () => calls.push("games")
    });

    assert.deepEqual(calls, ["covers", "media", "games"]);
});

test("observes reconnect metadata-refresh failures and retries them", async () => {
    let scheduledRetry = null;
    const checkMetadataRefresh = createContinuousOpenMetadataRefreshCheck({
        isVisible: () => true,
        isOnline: () => true,
        refreshGameMetadata: async () => false,
        scheduleRetry(callback, delay) {
            scheduledRetry = { callback, delay };
            return 1;
        }
    });

    refreshAfterReconnect({
        syncMedia: () => {},
        checkMetadataRefresh
    });
    await Promise.resolve();

    assert.equal(scheduledRetry.delay, CONTINUOUS_OPEN_METADATA_FAILURE_RETRY_MS);
});

test("starts the retry-aware refresh during continuous metadata-refresh setup", () => {
    const originalDocumentAddEventListener = document.addEventListener;
    const originalWindowAddEventListener = window.addEventListener;
    const originalWindowSetInterval = window.setInterval;
    const originalRefreshTrackedGameMetadata = appFeatures.refreshTrackedGameMetadata;
    const listeners = [];
    let intervalDelay = null;
    let refreshCount = 0;

    try {
        document.addEventListener = type => listeners.push(`document:${type}`);
        window.addEventListener = type => listeners.push(`window:${type}`);
        window.setInterval = (_callback, delay) => {
            intervalDelay = delay;
            return 1;
        };
        appFeatures.refreshTrackedGameMetadata = () => {
            refreshCount += 1;
            return true;
        };

        setupContinuousOpenMetadataRefresh();

        assert.equal(refreshCount, 1);
        assert.equal(intervalDelay, CONTINUOUS_OPEN_METADATA_CHECK_INTERVAL_MS);
        assert.deepEqual(listeners, [
            "document:visibilitychange",
            "window:pageshow"
        ]);
    } finally {
        if (originalDocumentAddEventListener === undefined) {
            delete document.addEventListener;
        } else {
            document.addEventListener = originalDocumentAddEventListener;
        }
        window.addEventListener = originalWindowAddEventListener;
        if (originalWindowSetInterval === undefined) {
            delete window.setInterval;
        } else {
            window.setInterval = originalWindowSetInterval;
        }
        if (originalRefreshTrackedGameMetadata === undefined) {
            delete appFeatures.refreshTrackedGameMetadata;
        } else {
            appFeatures.refreshTrackedGameMetadata = originalRefreshTrackedGameMetadata;
        }
    }
});

test("checks due metadata every three days while visible and after resuming", () => {
    let currentTime = 1_000;
    let isVisible = true;
    let isOnline = true;
    let refreshCount = 0;
    const check = createContinuousOpenMetadataRefreshCheck({
        now: () => currentTime,
        isVisible: () => isVisible,
        isOnline: () => isOnline,
        refreshGameMetadata: () => {
            refreshCount += 1;
        }
    });

    assert.equal(check(), false);

    currentTime += CONTINUOUS_OPEN_METADATA_CHECK_INTERVAL_MS - 1;
    assert.equal(check(), false);

    currentTime += 1;
    assert.equal(check(), true);
    assert.equal(refreshCount, 1);

    isVisible = false;
    currentTime += CONTINUOUS_OPEN_METADATA_CHECK_INTERVAL_MS;
    assert.equal(check(), false);

    isVisible = true;
    assert.equal(check(), true);
    assert.equal(refreshCount, 2);

    isOnline = false;
    currentTime += CONTINUOUS_OPEN_METADATA_CHECK_INTERVAL_MS;
    assert.equal(check(), false);

    isOnline = true;
    assert.equal(check(), true);
    assert.equal(refreshCount, 3);
});

test("retries a failed initial metadata refresh after twelve hours", async () => {
    let currentTime = 1_000;
    let refreshCount = 0;
    let scheduledRetry = null;
    const check = createContinuousOpenMetadataRefreshCheck({
        now: () => currentTime,
        isVisible: () => true,
        isOnline: () => true,
        refreshGameMetadata: async () => {
            refreshCount += 1;
            return refreshCount > 1;
        },
        scheduleRetry(callback, delay) {
            scheduledRetry = { callback, delay };
            return 1;
        },
        cancelRetry() {
            scheduledRetry = null;
        }
    });

    assert.equal(check({ immediate: true }), true);
    await Promise.resolve();

    assert.equal(refreshCount, 1);
    assert.equal(scheduledRetry.delay, CONTINUOUS_OPEN_METADATA_FAILURE_RETRY_MS);

    currentTime += CONTINUOUS_OPEN_METADATA_FAILURE_RETRY_MS;
    scheduledRetry.callback();
    await Promise.resolve();

    assert.equal(refreshCount, 2);
});

test("collects parent and DLC covers and banners for tracked games", () => {
    const parentCover = "https://images.igdb.com/igdb/image/upload/t_cover_big/parent.jpg";
    const parentBanner = "https://images.igdb.com/igdb/image/upload/t_screenshot_med/parent.jpg";
    const firstDlcCover = "https://images.igdb.com/igdb/image/upload/t_cover_big/dlc-one.jpg";
    const firstDlcBanner = "https://images.igdb.com/igdb/image/upload/t_screenshot_med/dlc-one.jpg";
    const secondDlcCover = "https://images.igdb.com/igdb/image/upload/t_cover_big/dlc-two.jpg";
    const secondDlcBanner = "https://images.igdb.com/igdb/image/upload/t_screenshot_med/dlc-two.jpg";

    assert.deepEqual(collectTrackedMediaUrls([
        {
            cover_url: parentCover,
            screenshot_url: parentBanner,
            dlcs: JSON.stringify([
                { cover_url: firstDlcCover, screenshot_url: firstDlcBanner },
                { cover_url: parentCover, screenshot_url: parentBanner },
                {
                    cover_url: "https://example.com/not-igdb.jpg",
                    screenshot_url: "https://example.com/not-igdb.jpg"
                }
            ])
        },
        {
            cover_url: null,
            screenshot_url: null,
            dlcs: [{
                cover_url: secondDlcCover,
                screenshot_url: secondDlcBanner
            }, { cover_url: null, screenshot_url: null }]
        },
        {
            cover_url: "https://example.com/not-igdb.jpg",
            screenshot_url: "https://example.com/not-igdb.jpg",
            dlcs: "invalid JSON"
        },
        {
            id: 42,
            igdb_unavailable: 1,
            cover_url: "https://images.igdb.com/igdb/image/upload/t_cover_big/removed.jpg",
            screenshot_url: "https://images.igdb.com/igdb/image/upload/t_screenshot_med/removed.jpg"
        }
    ]), {
        coverUrls: [firstDlcCover, secondDlcCover, parentCover].sort(),
        bannerUrls: [firstDlcBanner, secondDlcBanner, parentBanner].sort()
    });
});

test("filters Beaten games by playthrough finish year and platform", () => {
    const finishDate = (year, month, day) => Date.UTC(year, month - 1, day) / 1000;
    const playthroughs = [
        { game_id: 1, date_finished: finishDate(2024, 1, 2), platform: "PC / Mac" },
        { game_id: 1, date_finished: finishDate(2025, 2, 3), platform: "PlayStation" },
        { game_id: 2, date_finished: finishDate(2025, 4, 5), platform: "PC / Mac" }
    ];

    assert.deepEqual(getBeatenFilterAvailability(playthroughs), {
        hasMultipleDateOptions: true,
        hasMultiplePlatforms: true
    });
    assert.deepEqual(getBeatenPlatformOrder(playthroughs), ["PC / Mac", "PlayStation"]);

    const model = getBeatenFilterModel(
        playthroughs,
        "2025",
        "PC / Mac",
        getBeatenPlatformOrder(playthroughs)
    );
    const games = filterAndSortBeatenGames([
        { id: 1, title: "First" },
        { id: 2, title: "Second" }
    ], model);

    assert.deepEqual(games.map(game => game.id), [2]);
});

test("treats undated playthroughs as a first-class Beaten date filter", () => {
    const finishDate = (year, month, day) => Date.UTC(year, month - 1, day) / 1000;
    const playthroughs = [
        { game_id: 1, date_finished: finishDate(2025, 2, 3), platform: "PC / Mac" },
        { game_id: 1, date_finished: null, platform: "PlayStation" },
        { game_id: 2, date_finished: null, platform: "PC / Mac" },
        { game_id: 3, date_finished: finishDate(2024, 4, 5), platform: "PC / Mac" }
    ];

    assert.deepEqual(getBeatenFilterAvailability([
        playthroughs[0],
        playthroughs[2]
    ]), {
        hasMultipleDateOptions: true,
        hasMultiplePlatforms: false
    });

    const undatedModel = getBeatenFilterModel(
        playthroughs,
        NO_DATE_FILTER_VALUE,
        "All",
        getBeatenPlatformOrder(playthroughs)
    );
    assert.deepEqual(
        undatedModel.dateOptions,
        [2025, 2024, NO_DATE_FILTER_VALUE]
    );
    assert.equal(undatedModel.dateCounts.get(NO_DATE_FILTER_VALUE), 2);
    assert.deepEqual(
        filterAndSortBeatenGames([
            { id: 1, title: "Zulu" },
            { id: 2, title: "Alpha" },
            { id: 3, title: "Middle" }
        ], undatedModel).map(game => game.id),
        [2, 1]
    );

    const pcModel = getBeatenFilterModel(
        playthroughs,
        "All",
        "PC / Mac",
        getBeatenPlatformOrder(playthroughs)
    );
    assert.deepEqual(
        filterAndSortBeatenGames([
            { id: 1, title: "Newest" },
            { id: 2, title: "Undated" },
            { id: 3, title: "Older" }
        ], pcModel).map(game => game.id),
        [1, 3, 2]
    );
});

test("uses unavailable-aware ordering when filtered Beaten dates tie", () => {
    const tiedDate = Date.UTC(2025, 0, 1) / 1000;
    const model = {
        activeDate: "2025",
        activePlatform: "PC / Mac",
        records: [
            { gameId: 100, year: 2025, platform: "PC / Mac", dateFinished: tiedDate },
            { gameId: 1, year: 2025, platform: "PC / Mac", dateFinished: tiedDate },
            { gameId: 20, year: 2025, platform: "PC / Mac", dateFinished: tiedDate },
            { gameId: 2, year: 2025, platform: "PC / Mac", dateFinished: tiedDate }
        ]
    };
    const games = [
        { id: 100, title: "Loading...", igdb_unavailable: 1 },
        { id: 1, title: "Zelda" },
        { id: 20, title: "Loading...", igdb_unavailable: 1 },
        { id: 2, title: "Alpha" }
    ];

    assert.deepEqual(
        filterAndSortBeatenGames(games, model).map(game => game.id),
        [2, 1, 20, 100]
    );
});

test("clicking an active Beaten filter chip resets that row to All", () => {
    const selections = [];
    const filteredRow = document.createElement("div");
    renderFilterChips(
        filteredRow,
        [2024, 2025],
        new Map([[2024, 1], [2025, 2]]),
        "2025",
        "Anytime",
        value => selections.push(value)
    );

    filteredRow.listeners.click({ target: filteredRow.children[2] });
    filteredRow.listeners.click({ target: filteredRow.children[1] });

    const defaultSelections = [];
    const defaultRow = document.createElement("div");
    renderFilterChips(
        defaultRow,
        [2024, 2025],
        new Map([[2024, 1], [2025, 2]]),
        "All",
        "Anytime",
        value => defaultSelections.push(value)
    );
    defaultRow.listeners.click({ target: defaultRow.children[0] });

    assert.equal(filteredRow.children[0].className, "filter-chip filter-chip-all");
    assert.equal(defaultRow.children[0].className, "filter-chip filter-chip-all active");
    assert.deepEqual(selections, ["All", 2024]);
    assert.deepEqual(defaultSelections, []);
});

test("resets reusable Beaten filter chips as soon as their rows are left", () => {
    const row = document.createElement("div");
    const selections = [];
    renderFilterChips(
        row,
        [2024, 2025],
        new Map([[2024, 1], [2025, 2]]),
        "2025",
        "Anytime",
        value => selections.push(value)
    );

    const allChip = row.children[0];
    const selectedChip = row.children[2];
    resetBeatenFilterChips([row]);

    assert.equal(allChip.className, "filter-chip filter-chip-all active");
    assert.equal(allChip.getAttribute("aria-pressed"), "true");
    assert.equal(selectedChip.className, "filter-chip");
    assert.equal(selectedChip.getAttribute("aria-pressed"), "false");

    row.listeners.click({ target: allChip });
    row.listeners.click({ target: selectedChip });
    assert.deepEqual(selections, [2025]);
});

test("reconciles surviving Beaten filter chips without replacing their buttons", () => {
    const row = document.createElement("div");
    const selections = [];
    renderFilterChips(
        row,
        [2024, 2025],
        new Map([[2024, 1], [2025, 2]]),
        "All",
        "Anytime",
        value => selections.push(`old:${value}`)
    );

    const survivingChip = row.children[2];
    survivingChip.focus();
    row.scrollLeft = 37;

    renderFilterChips(
        row,
        [2025, 2026],
        new Map([[2025, 4], [2026, 1]]),
        "2025",
        "Anytime",
        value => selections.push(`new:${value}`)
    );

    assert.equal(row.children[1], survivingChip);
    assert.equal(document.activeElement, survivingChip);
    assert.equal(row.scrollLeft, 37);
    assert.equal(survivingChip.className, "filter-chip active");
    assert.equal(survivingChip.getAttribute("aria-pressed"), "true");
    assert.equal(survivingChip.children[0].textContent, "2025 ");
    assert.equal(survivingChip.children[1].textContent, 4);
    assert.equal(row.listenerAddCounts.click, 1);
    assert.equal(survivingChip.focusOptions, undefined);

    row.listeners.click({ target: survivingChip });
    assert.deepEqual(selections, ["new:All"]);
});

test("moves focus to the all chip when cross-filtering removes the focused option", () => {
    const row = document.createElement("div");
    renderFilterChips(
        row,
        ["PC / Mac", "Nintendo Switch"],
        new Map([["PC / Mac", 2], ["Nintendo Switch", 1]]),
        "Nintendo Switch",
        "All Platforms",
        () => {}
    );
    row.children[2].focus();

    const survivingAllChip = row.children[0];
    renderFilterChips(
        row,
        ["PC / Mac"],
        new Map([["PC / Mac", 2]]),
        "All",
        "All Platforms",
        () => {}
    );

    assert.equal(row.children[0], survivingAllChip);
    assert.equal(document.activeElement, survivingAllChip);
    assert.equal(survivingAllChip.getAttribute("aria-pressed"), "true");
    assert.deepEqual(survivingAllChip.focusOptions, { preventScroll: true });
});

test("restores a focused surviving filter chip without scrolling after reordering", () => {
    const row = document.createElement("div");
    renderFilterChips(
        row,
        [2024, 2025],
        new Map([[2024, 1], [2025, 2]]),
        2025,
        "Anytime",
        () => {}
    );
    const focusedChip = row.children[2];
    focusedChip.focus();
    row.scrollLeft = 37;

    renderFilterChips(
        row,
        [2025, 2024],
        new Map([[2025, 2], [2024, 1]]),
        2025,
        "Anytime",
        () => {}
    );

    assert.equal(row.children[1], focusedChip);
    assert.equal(document.activeElement, focusedChip);
    assert.deepEqual(focusedChip.focusOptions, { preventScroll: true });
    assert.equal(row.scrollLeft, 37);
});

test("reuses store links by URL across detail refreshes", () => {
    const originalLinksSection = elements.detailLinksSection;
    const originalStoreLinks = elements.detailStoreLinks;
    const linksSection = document.createElement("section");
    const storeLinks = document.createElement("div");
    elements.detailLinksSection = linksSection;
    elements.detailStoreLinks = storeLinks;

    try {
        renderGameStoreLinks({
            id: 42,
            title: "Example Game",
            store_links: [{ url: "https://store.example/game", label: "Store" }]
        });
        const survivingLink = storeLinks.children[0];
        survivingLink.focus();

        renderGameStoreLinks({
            id: 42,
            title: "Example Game",
            store_links: [{ url: "https://store.example/game", label: "Example Store" }]
        });

        assert.equal(storeLinks.children[0], survivingLink);
        assert.equal(document.activeElement, survivingLink);
        assert.equal(survivingLink.textContent, "Example Store");
        assert.equal(survivingLink.target, "_blank");
        assert.equal(survivingLink.rel, "noopener");
        assert.equal(storeLinks.listenerAddCounts.click, 1);
        assert.equal(linksSection.classList.contains("hidden"), false);
    } finally {
        elements.detailLinksSection = originalLinksSection;
        elements.detailStoreLinks = originalStoreLinks;
    }
});

test("normalizes HLTB search punctuation without changing other links or titles", () => {
    const originalLinksSection = elements.detailLinksSection;
    const originalStoreLinks = elements.detailStoreLinks;
    const storeLinks = document.createElement("div");
    elements.detailLinksSection = document.createElement("section");
    elements.detailStoreLinks = storeLinks;

    const cases = [
        ["Overcooked! 2: Surf 'n' Turf", "Overcooked! 2 Surf 'n' Turf"],
        ["Game:DLC:Part 2", "Game DLC Part 2"],
        ["  Game :  DLC\t: Part 2  ", "Game DLC Part 2"],
        ["Pokémon: Mystery & Magic + 100% #1?", "Pokémon Mystery & Magic + 100% #1?"],
        ["The Witcher 3 - Wild Hunt", "The Witcher 3 Wild Hunt"],
        ["Game – DLC", "Game DLC"],
        ["Game — DLC", "Game DLC"],
        ["  Game\t-\tDLC – Part 2 — Bonus  ", "Game DLC Part 2 Bonus"],
        ["Game - - DLC", "Game DLC"],
        ["Half-Life", "Half Life"],
        ["Spider-Man", "Spider Man"],
        ["VA-11 HALL-A", "VA 11 HALL A"],
        ["Half-Life - Opposing Force", "Half Life Opposing Force"],
        ["Spider-Man: Miles Morales – Ultimate Edition", "Spider Man Miles Morales Ultimate Edition"],
        ["Game-DLC", "Game DLC"],
        ["Game -DLC", "Game DLC"],
        ["Game- DLC", "Game DLC"],
        ["Game–DLC", "Game DLC"],
        ["Game—DLC", "Game DLC"],
        ["Game (Remastered)", "Game Remastered"],
        ["Game [Complete Edition]", "Game Complete Edition"],
        ["Game(DLC)[Part 2]", "Game DLC Part 2"],
        ["  Game: [(DLC)] - [Part-2] ()[]  ", "Game DLC Part 2"]
    ];

    try {
        for (const [title, expectedQuery] of cases) {
            const game = { id: 42, title };
            renderGameStoreLinks(game);
            const hltbLink = storeLinks.children.find(link => link.textContent === "HowLongToBeat");
            const hltbUrl = new URL(hltbLink.href);
            assert.equal(hltbUrl.origin, "https://howlongtobeat.com");
            assert.equal(hltbUrl.pathname, "/");
            assert.equal(hltbUrl.hash, "");
            assert.deepEqual([...hltbUrl.searchParams], [["q", expectedQuery]], title);

            const dekuLink = storeLinks.children.find(link => link.textContent === "Deku Deals");
            assert.equal(new URL(dekuLink.href).searchParams.get("q"), title);
            assert.equal(game.title, title);
        }
    } finally {
        elements.detailLinksSection = originalLinksSection;
        elements.detailStoreLinks = originalStoreLinks;
    }
});

test("reuses playthrough items and delete buttons across detail refreshes", () => {
    const originalPlaythroughs = dbManager.playthroughs;
    const originalList = elements.playthroughsList;
    const originalAddButton = elements.btnAddPlaythrough;
    const list = document.createElement("ul");
    const addButton = document.createElement("button");
    elements.playthroughsList = list;
    elements.btnAddPlaythrough = addButton;
    dbManager.playthroughs = new Map([
        [7, { id: 7, game_id: 42, platform: "PC / Mac", date_finished: null }]
    ]);

    try {
        renderPlaythroughs(42);
        const survivingItem = list.children[0];
        const survivingDeleteButton = survivingItem.children[1];
        survivingDeleteButton.focus();

        dbManager.playthroughs = new Map([
            [7, {
                id: 7,
                game_id: 42,
                platform: "Nintendo Switch",
                date_finished: Date.UTC(2025, 3, 1) / 1000
            }]
        ]);
        renderPlaythroughs(42);

        assert.equal(list.children[0], survivingItem);
        assert.equal(list.children[0].children[1], survivingDeleteButton);
        assert.equal(document.activeElement, survivingDeleteButton);
        assert.equal(survivingItem.children[0].children[0].textContent, "Nintendo Switch");
        assert.equal(list.listenerAddCounts.click, 1);

        dbManager.playthroughs = new Map();
        renderPlaythroughs(42);
        assert.equal(document.activeElement, addButton);
        assert.equal(list.classList.contains("hidden"), true);
    } finally {
        dbManager.playthroughs = originalPlaythroughs;
        elements.playthroughsList = originalList;
        elements.btnAddPlaythrough = originalAddButton;
    }
});

test("restarts confirmation feedback on the same playthrough row", () => {
    const item = document.createElement("li");
    let layoutReads = 0;
    Object.defineProperty(item, "offsetWidth", {
        get() {
            layoutReads++;
            return 320;
        }
    });

    restartPlaythroughConfirmationAnimation(item, false);
    restartPlaythroughConfirmationAnimation(item, false);

    assert.equal(item.classList.contains("playthrough-item-confirmed"), true);
    assert.equal(layoutReads, 2);
});

test("recognizes only unresolved imported IGDB games as metadata pending", () => {
    assert.equal(isGameMetadataPending({
        id: 42,
        title: "Loading...",
        last_metadata_refresh: 0,
        cover_url: null,
        screenshot_url: null
    }), true);
    assert.equal(isGameMetadataPending({
        id: 42,
        title: "Known coverless game",
        last_metadata_refresh: 0,
        cover_url: null,
        screenshot_url: null
    }), false);
    assert.equal(isGameMetadataPending({
        id: -1,
        title: "Loading...",
        last_metadata_refresh: 0,
        cover_url: null,
        screenshot_url: null
    }), false);
    assert.equal(isGameMetadataPending({
        id: 42,
        title: "Loading...",
        last_metadata_refresh: 0,
        cover_url: null,
        screenshot_url: null,
        igdb_unavailable: 1
    }), false);
});

test("renders unavailable IGDB games as regular ID-only cards", () => {
    const card = createGameCard({
        id: 42,
        title: "Old title",
        cover_url: "https://images.igdb.com/old-cover.jpg",
        igdb_unavailable: 1
    }, "TBD");

    assert.equal(card.className, "game-card");
    assert.equal(card.attributes["aria-label"], "ID: 42");
    assert.equal(card.children[0].children.length, 1);
    const placeholder = card.children[0].children[0];
    const icon = placeholder.children[0].children[0];
    assert.equal(placeholder.className, "card-img-placeholder");
    assert.equal(icon.className, "material-symbols-rounded notranslate placeholder-icon");
    assert.equal(icon.textContent, "sports_esports");
    assert.equal(placeholder.children[1].textContent, "ID: 42");
    assert.equal(getGameReleaseText({ id: 42, igdb_unavailable: 1 }), "Not available on IGDB");
});

test("derives Wishlist counters from the same tab queries as the grids", () => {
    const calls = [];
    const gamesByTab = {
        upcoming: [{ id: 1 }],
        released: [{ id: 2 }, { id: 42, igdb_unavailable: 1 }]
    };

    const counts = getWishlistTabCounts("matching", 1_000, {
        getGames(tab) {
            calls.push(tab);
            return gamesByTab[tab];
        },
        filterGames: games => games
    });

    assert.deepEqual(calls, ["upcoming", "released"]);
    assert.deepEqual(counts, { upcoming: 1, released: 2 });
});

test("renders Loading... as a normal game title", () => {
    const card = createGameCard({
        id: -1,
        title: "Loading...",
        cover_url: null
    });

    assert.equal(card.className, "game-card");
    assert.equal(card.dataset.gameId, "-1");
    assert.equal(card.attributes["aria-label"], "Loading...");
    assert.equal(card.children[0].children[0].children[1].textContent, "Loading...");
});

test("renders a skeleton only when explicitly requested", () => {
    const card = createGameCard({}, null, { loading: true });

    assert.equal(card.className, "game-card skeleton-card");
    assert.equal(card.children[0].className, "card-img-wrapper skeleton-shimmer");
});

test("eagerly loads and decodes covers prepared for swipe previews", async () => {
    const card = createGameCard({
        id: 42,
        title: "Swipe Ready",
        cover_url: "https://images.igdb.com/igdb/image/upload/t_cover_big/example.jpg"
    }, null, {
        interactive: false,
        coverLoading: "eager",
        prepareCoverForSwipe: true
    });

    const image = card.children[0].children[0];
    assert.equal(image.loading, "eager");
    assert.equal(image.decoding, "async");
    assert.equal(image.crossOrigin, "anonymous");
    assert.equal(image.classList.contains("swipe-cover-image"), true);

    await Promise.resolve();
    assert.equal(image.classList.contains("swipe-cover-ready"), true);
});

function createCoverSwipeFixture(t) {
    const game = {
        id: 42,
        title: "Playing Cover",
        cover_url: "https://images.igdb.com/igdb/image/upload/t_cover_big/example.jpg"
    };
    const previewCard = createGameCard(game, null, {
        interactive: false,
        coverLoading: "eager",
        prepareCoverForSwipe: true
    });
    const cover = previewCard.children[0].children[0];
    cover.setAttribute("src", game.cover_url);
    cover.complete = true;
    cover.naturalWidth = 264;
    previewCard.querySelector = () => cover;

    const previewPane = document.createElement("div");
    previewPane.style = { setProperty() {} };
    previewPane.querySelectorAll = selector => (
        selector === ".game-card[data-game-id]" ? [previewCard] : []
    );
    previewPane.appendChild(previewCard);
    const track = document.createElement("div");
    track.style = { transform: "translate3d(420px, 0, 0)" };
    track.appendChild(previewPane);

    const section = document.createElement("section");
    section.className = "tab-swipe-press-guard tab-swipe-dragging";
    section.querySelector = () => null;
    section.querySelectorAll = () => [];
    const gesture = {
        section,
        sectionName: "library",
        sourceTab: "backlog",
        targetTab: "playing",
        previewPane,
        track,
        frameId: null,
        direction: -1,
        travel: 420,
        renderedX: 420,
        scrollContainer: null,
        scrollSyncFrameId: null,
        indicator: null,
        iosStage: null
    };
    const navigation = createDeferred();
    const frames = [];
    const fixture = { gesture, cover, previewCard, previewPane, track, navigation };
    const features = {
        getSwipeCoverReuseKey,
        navigateTo(sectionName, tab, pushHistory) {
            assert.equal(sectionName, "library");
            assert.equal(tab, "playing");
            assert.equal(pushHistory, true);
            state.currentTab.library = tab;
            fixture.liveCard = createGameCard(game);
            return navigation.promise;
        },
        refreshTabIndicators() {}
    };
    const previousFeatures = Object.fromEntries(
        Object.keys(features).map(key => [key, appFeatures[key]])
    );
    const previousSection = state.currentSection;
    const previousTab = state.currentTab.library;
    const previousPool = state.swipeCoverReusePool;
    const previousAnimationFrame = globalThis.requestAnimationFrame;
    Object.assign(appFeatures, features);
    state.currentSection = "library";
    state.currentTab.library = "backlog";
    globalThis.requestAnimationFrame = callback => {
        frames.push(callback);
        return frames.length;
    };
    fixture.start = commit => {
        fixture.settlement = settleSwipe(gesture, commit);
        frames.shift()();
        return fixture.settlement;
    };
    t.after(async () => {
        navigation.resolve();
        await fixture.settlement?.catch(() => {});
        Object.assign(appFeatures, previousFeatures);
        state.currentSection = previousSection;
        state.currentTab.library = previousTab;
        state.swipeCoverReusePool = previousPool;
        globalThis.requestAnimationFrame = previousAnimationFrame;
    });
    return fixture;
}

test("reveals reused Playing covers while browser history is still pending", async t => {
    const fixture = createCoverSwipeFixture(t);
    let settled = false;
    const settlement = fixture.start(true).then(() => { settled = true; });
    await Promise.resolve();

    assert.equal(state.currentTab.library, "playing");
    assert.equal(fixture.liveCard.children[0].children[0], fixture.cover);
    assert.equal(fixture.cover.classList.contains("swipe-cover-ready"), true);
    assert.equal(fixture.previewCard.children[0].children.includes(fixture.cover), false);
    assert.equal(fixture.track.style.transform, "");
    assert.equal(fixture.previewPane.parentElement, null);
    assert.equal(state.swipeCoverReusePool, null);
    assert.equal(fixture.gesture.section.classList.contains("tab-swipe-settling"), false);
    assert.equal(settled, false);

    fixture.navigation.resolve();
    await settlement;
});

test("cleans up a cover swipe before delayed navigation fails", async t => {
    const fixture = createCoverSwipeFixture(t);
    const settlement = fixture.start(true);
    await Promise.resolve();

    assert.equal(fixture.track.style.transform, "");
    assert.equal(state.swipeCoverReusePool, null);
    const failure = new Error("Navigation failed");
    const rejection = assert.rejects(settlement, error => error === failure);
    fixture.navigation.reject(failure);
    await rejection;
    assert.equal(fixture.previewPane.parentElement, null);
});

test("cleans up cover swipe visuals when navigation throws synchronously", async t => {
    const fixture = createCoverSwipeFixture(t);
    const failure = new Error("Navigation failed");
    appFeatures.navigateTo = () => { throw failure; };

    await assert.rejects(fixture.start(true), error => error === failure);
    assert.equal(fixture.track.style.transform, "");
    assert.equal(fixture.previewPane.parentElement, null);
    assert.equal(state.swipeCoverReusePool, null);
    assert.equal(fixture.gesture.section.classList.contains("tab-swipe-press-guard"), false);
});

test("cancelled cover swipes keep the source tab and detach their preview", async t => {
    const fixture = createCoverSwipeFixture(t);
    fixture.gesture.renderedX = 0;
    await fixture.start(false);

    assert.equal(state.currentTab.library, "backlog");
    assert.equal(fixture.liveCard, undefined);
    assert.equal(fixture.previewCard.children[0].children[0], fixture.cover);
    assert.equal(fixture.track.style.transform, "");
    assert.equal(fixture.previewPane.parentElement, null);
    assert.equal(state.swipeCoverReusePool, null);
});

test("keeps the card shimmer visible until its cover loads", () => {
    const card = createGameCard({
        id: 44,
        title: "Loading Cover",
        cover_url: "https://images.igdb.com/igdb/image/upload/t_cover_big/loading.jpg"
    });
    const wrapper = card.children[0];
    const image = wrapper.children[0];

    assert.equal(wrapper.classList.contains("skeleton-shimmer"), true);
    image.listeners.load();
    assert.equal(wrapper.className, "card-img-wrapper");
});

test("replaces failed game covers with the standard cover placeholder", () => {
    const card = createGameCard({
        id: 45,
        title: "Offline Cover",
        cover_url: "https://images.igdb.com/igdb/image/upload/t_cover_big/offline.jpg"
    });
    const wrapper = card.children[0];
    const image = wrapper.children[0];

    assert.equal(image.alt, "");
    assert.equal(wrapper.classList.contains("skeleton-shimmer"), true);
    image.listeners.error();

    assert.equal(wrapper.className, "card-img-wrapper");
    const placeholder = wrapper.children[0];
    assert.equal(placeholder.className, "card-img-placeholder");
    assert.equal(placeholder.dataset.gameCoverLoadFailed, "true");
    assert.equal(
        placeholder.children[0].children[0].className,
        "material-symbols-rounded notranslate placeholder-icon"
    );
    assert.equal(placeholder.children[0].children[0].textContent, "sports_esports");
    assert.equal(placeholder.children[0].children[0].attributes["aria-hidden"], "true");
    assert.equal(placeholder.children[1].textContent, "Offline Cover");

    retryFailedGameCardCovers({
        querySelectorAll(selector) {
            assert.equal(selector, '[data-game-cover-load-failed="true"]');
            return [placeholder];
        }
    });
    assert.equal(image.loading, "eager");
    image.listeners.load();
    assert.equal(wrapper.children[0], image);
});

test("preloads a banner after an interactive card cover loads", () => {
    const bannerUrl = "https://images.igdb.com/igdb/image/upload/t_screenshot_med/banner.jpg";
    const card = createGameCard({
        id: 43,
        title: "Banner Ready",
        cover_url: "https://images.igdb.com/igdb/image/upload/t_cover_big/cover.jpg",
        screenshot_url: bannerUrl
    });

    const cover = card.children[0].children[0];
    cover.listeners.load();

    assert.deepEqual(preloadedImageUrls, [{
        url: bannerUrl,
        crossOrigin: "anonymous"
    }]);
});

test("preloads a DLC banner only after intent to open its detail card", () => {
    const bannerUrl = "https://images.igdb.com/igdb/image/upload/t_screenshot_med/dlc-banner.jpg";
    elements.detailDlcsSection = document.createElement("section");
    elements.detailDlcsSection.className = "hidden";
    elements.detailDlcsSlider = document.createElement("div");

    renderGameDlcs({
        dlcs: [{
            id: 44,
            title: "Banner DLC",
            cover_url: "https://images.igdb.com/igdb/image/upload/t_cover_big/dlc-cover.jpg",
            screenshot_url: bannerUrl,
            first_release_date: null
        }]
    });

    const card = elements.detailDlcsSlider.children[0];
    const cover = card.children[0].children[0];
    const preloadCountBeforeIntent = preloadedImageUrls.length;

    assert.equal(cover.listeners.load, undefined);
    assert.equal(preloadedImageUrls.length, preloadCountBeforeIntent);

    card.listeners.pointerenter();

    assert.deepEqual(preloadedImageUrls.at(-1), {
        url: bannerUrl,
        crossOrigin: "anonymous"
    });
});

test("restores DLC focus and horizontal scroll after slider replacement", () => {
    elements.detailDlcsSection = document.createElement("section");
    elements.detailDlcsSlider = document.createElement("div");
    const game = {
        dlcs: [{
            id: 45,
            title: "Stable DLC",
            cover_url: null,
            screenshot_url: null,
            first_release_date: null
        }]
    };

    renderGameDlcs(game);
    const originalCard = elements.detailDlcsSlider.children[0];
    originalCard.focus();
    elements.detailDlcsSlider.scrollLeft = 38;

    renderGameDlcs(game, { preserveState: true });
    const replacementCard = elements.detailDlcsSlider.children[0];

    assert.notEqual(replacementCard, originalCard);
    assert.equal(document.activeElement, replacementCard);
    assert.deepEqual(replacementCard.focusOptions, { preventScroll: true });
    assert.equal(elements.detailDlcsSlider.scrollLeft, 38);
});

test("resets DLC focus and horizontal scroll when switching games", () => {
    elements.detailDlcsSection = document.createElement("section");
    elements.detailDlcsSlider = document.createElement("div");
    const firstGame = {
        dlcs: [{
            id: 47,
            title: "Shared DLC",
            cover_url: null,
            screenshot_url: null,
            first_release_date: null
        }]
    };
    const nextGame = {
        dlcs: [{
            id: 47,
            title: "Shared DLC in another game",
            cover_url: null,
            screenshot_url: null,
            first_release_date: null
        }]
    };

    renderGameDlcs(firstGame);
    const previousCard = elements.detailDlcsSlider.children[0];
    previousCard.focus();
    elements.detailDlcsSlider.scrollLeft = 38;

    renderGameDlcs(nextGame);
    const replacementCard = elements.detailDlcsSlider.children[0];

    assert.notEqual(replacementCard, previousCard);
    assert.notEqual(document.activeElement, replacementCard);
    assert.equal(elements.detailDlcsSlider.scrollLeft, 0);
});

test("rechecks unavailable DLC on keyboard activation and after reconnecting", () => {
    const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    const originalGetAllTrackedGames = dbManager.getAllTrackedGames;
    const originalGetTrackedGame = dbManager.getTrackedGame;
    const originalGetMetadataEntry = dbManager.getMetadataEntry;
    const originalGetDiscoverCache = appFeatures.getDiscoverCache;
    const originalExecuteNavAction = appFeatures.executeNavAction;
    const originalDiscoverSearchResults = state.discoverSearchResults;
    let navigationCount = 0;

    try {
        Object.defineProperty(globalThis, "navigator", {
            configurable: true,
            value: { onLine: false }
        });
        dbManager.getAllTrackedGames = () => [];
        dbManager.getTrackedGame = () => null;
        dbManager.getMetadataEntry = () => null;
        appFeatures.getDiscoverCache = () => null;
        appFeatures.executeNavAction = () => {
            navigationCount += 1;
        };
        state.discoverSearchResults = [];
        elements.detailDlcsSection = document.createElement("section");
        elements.detailDlcsSlider = document.createElement("div");

        renderGameDlcs({ dlcs: [{ id: 44, title: "Uncached DLC" }] });
        const card = elements.detailDlcsSlider.children[0];

        assert.equal(card.attributes["aria-disabled"], "true");
        assert.equal(card.attributes.tabindex, "0");

        card.listeners.click();
        assert.equal(navigationCount, 0);

        let preventedKeyboardActivation = false;
        card.listeners.keydown({
            key: "Enter",
            preventDefault() {
                preventedKeyboardActivation = true;
            }
        });
        assert.equal(preventedKeyboardActivation, true);
        assert.equal(navigationCount, 0);

        dbManager.getMetadataEntry = id => id === 44
            ? {
                fetched_at: Math.floor(Date.now() / 1000),
                metadata: JSON.stringify({ id: 44, title: "Cached DLC" })
            }
            : null;
        card.listeners.keydown({ key: "Enter", preventDefault() {} });
        assert.equal(card.attributes["aria-disabled"], "false");
        assert.equal(navigationCount, 1);

        dbManager.getMetadataEntry = () => null;
        navigator.onLine = false;
        refreshRenderedDlcAvailability([card]);
        assert.equal(card.attributes["aria-disabled"], "true");

        navigator.onLine = true;
        refreshRenderedDlcAvailability([card]);
        assert.equal(card.attributes["aria-disabled"], "false");

        card.listeners.keydown({ key: "Enter", preventDefault() {} });
        assert.equal(navigationCount, 2);
    } finally {
        if (originalNavigator) {
            Object.defineProperty(globalThis, "navigator", originalNavigator);
        } else {
            delete globalThis.navigator;
        }
        dbManager.getAllTrackedGames = originalGetAllTrackedGames;
        dbManager.getTrackedGame = originalGetTrackedGame;
        dbManager.getMetadataEntry = originalGetMetadataEntry;
        if (originalGetDiscoverCache === undefined) {
            delete appFeatures.getDiscoverCache;
        } else {
            appFeatures.getDiscoverCache = originalGetDiscoverCache;
        }
        if (originalExecuteNavAction === undefined) {
            delete appFeatures.executeNavAction;
        } else {
            appFeatures.executeNavAction = originalExecuteNavAction;
        }
        state.discoverSearchResults = originalDiscoverSearchResults;
    }
});

test("allows locally available DLC details while offline", () => {
    assert.equal(canOpenDlcDetails(44, {
        isOnline: false,
        getTrackedGame: () => null,
        getCachedDetails: () => ({ id: 44 }),
        getPartialDetails: () => null,
        discoverSearchResults: [],
        discoverCache: null
    }), true);
});

test("allows partial DLC details from a tracked parent while offline", () => {
    assert.equal(canOpenDlcDetails(44, {
        isOnline: false,
        getTrackedGame: () => null,
        getCachedDetails: () => null,
        getPartialDetails: () => ({ id: 44, title: "Partial DLC" }),
        discoverSearchResults: [],
        discoverCache: null
    }), true);
});

test("builds offline DLC details from a tracked parent", () => {
    const fallback = getTrackedParentDlcFallback(44, [
        {
            id: 12,
            dlcs: JSON.stringify([
                {
                    id: 44,
                    title: "Offline DLC",
                    cover_url: "https://images.igdb.com/igdb/image/upload/t_cover_big/offline.jpg",
                    screenshot_url: "https://images.igdb.com/igdb/image/upload/t_screenshot_med/offline.jpg",
                    first_release_date: 1785542400
                }
            ])
        }
    ]);

    assert.equal(fallback.id, 44);
    assert.equal(fallback.title, "Offline DLC");
    assert.equal(fallback.parent_game_id, 12);
    assert.equal(fallback.first_release_date, 1785542400);
    assert.deepEqual(fallback.genres, []);
    assert.deepEqual(fallback.dlcs, []);
});

test("ignores invalid or unrelated tracked-parent DLC metadata", () => {
    assert.equal(getTrackedParentDlcFallback(44, [
        { id: 12, dlcs: "not-json" },
        { id: 13, dlcs: [{ id: 45, title: "Different DLC" }] }
    ]), null);
});

test("does not automatically preload a tracked banner before background covers finish", () => {
    const bannerUrl = "https://images.igdb.com/igdb/image/upload/t_screenshot_med/tracked.jpg";
    const card = createGameCard({
        id: 43,
        title: "Cover Priority",
        cover_url: "https://images.igdb.com/igdb/image/upload/t_cover_big/tracked.jpg",
        screenshot_url: bannerUrl
    }, null, {
        preloadBannerAfterCover: false
    });

    const cover = card.children[0].children[0];
    const preloadCountBeforeCover = preloadedImageUrls.length;
    cover.listeners.load();
    assert.equal(preloadedImageUrls.length, preloadCountBeforeCover);

    card.listeners.pointerenter();
    assert.deepEqual(preloadedImageUrls.at(-1), {
        url: bannerUrl,
        crossOrigin: "anonymous"
    });
});

test("replaces failed DLC covers with the standard cover placeholder", () => {
    elements.detailDlcsSection = document.createElement("section");
    elements.detailDlcsSection.className = "hidden";
    elements.detailDlcsSlider = document.createElement("div");

    renderGameDlcs({
        dlcs: [{
            id: 46,
            title: "Offline DLC",
            cover_url: "https://images.igdb.com/igdb/image/upload/t_cover_big/offline-dlc.jpg"
        }]
    });

    const card = elements.detailDlcsSlider.children[0];
    const frame = card.children[0];
    const image = frame.children[0];
    assert.equal(frame.className, "dlc-cover-frame");
    assert.equal(image.alt, "");

    image.listeners.error();

    assert.equal(frame.children[0].className, "dlc-cover dlc-cover-placeholder");
    const placeholder = frame.children[0];
    assert.equal(placeholder.dataset.detailCoverLoadFailed, "true");
    assert.equal(
        frame.children[0].children[0].className,
        "material-symbols-rounded notranslate placeholder-icon"
    );
    assert.equal(frame.children[0].children[0].textContent, "sports_esports");
    assert.equal(frame.children[0].children[0].attributes["aria-hidden"], "true");

    retryFailedDetailCovers({
        querySelectorAll(selector) {
            assert.equal(selector, '[data-detail-cover-load-failed="true"]');
            return [placeholder];
        }
    });
    assert.equal(image.loading, "eager");
    image.listeners.load();
    assert.equal(frame.children[0], image);
});

test("coalesces automatic tracked-game metadata refreshes while one is active", async () => {
    const activeRun = createDeferred();
    const calls = [];
    const refresh = createTrackedGameMetadataRefreshCoordinator(force => {
        calls.push(force);
        return activeRun.promise;
    });

    const firstRequest = refresh(false);
    const secondRequest = refresh(false);

    assert.equal(secondRequest, firstRequest);
    assert.deepEqual(calls, [false]);

    activeRun.resolve(true);
    assert.equal(await firstRequest, true);
});

test("queues only one forced tracked-game metadata refresh behind an active refresh", async () => {
    const activeRun = createDeferred();
    const calls = [];
    const refresh = createTrackedGameMetadataRefreshCoordinator(force => {
        calls.push(force);
        return calls.length === 1 ? activeRun.promise : true;
    });

    const activeRequest = refresh(false);
    const firstForcedRequest = refresh(true);
    const secondForcedRequest = refresh(true);

    assert.equal(secondForcedRequest, firstForcedRequest);
    assert.deepEqual(calls, [false]);

    activeRun.resolve(true);
    assert.equal(await activeRequest, true);
    assert.equal(await firstForcedRequest, true);
    assert.deepEqual(calls, [false, true]);
});

test("queues one due metadata refresh after an active pre-restore refresh", async () => {
    const activeRun = createDeferred();
    const calls = [];
    const refresh = createTrackedGameMetadataRefreshCoordinator(force => {
        calls.push(force);
        return calls.length === 1 ? activeRun.promise : true;
    });

    const activeRequest = refresh(false);
    const firstPostRestoreRequest = refresh(false, { queueAfterActive: true });
    const secondPostRestoreRequest = refresh(false, { queueAfterActive: true });

    assert.equal(secondPostRestoreRequest, firstPostRestoreRequest);
    assert.deepEqual(calls, [false]);

    activeRun.resolve(true);
    assert.equal(await activeRequest, true);
    assert.equal(await firstPostRestoreRequest, true);
    assert.deepEqual(calls, [false, false]);
});

test("revalidates every due game metadata batch", async () => {
    let requestedBody = "";
    let requestedOptions = null;

    await refreshGameMetadataBatch([{ id: 42 }], 1_000, {
        markUnavailable: () => {},
        queryGames: async (body, options) => {
            requestedBody = body;
            requestedOptions = options;
            return [];
        }
    });

    assert.match(requestedBody, /where id = \(42\)/);
    assert.deepEqual(requestedOptions, { revalidateCache: true });
});

test("accepts metadata up to six hours old for a newly tracked game", async () => {
    let requestedOptions = null;

    await refreshGameMetadataBatch([{ id: 42 }], 1_000, {
        maxCacheAgeSeconds: NEWLY_TRACKED_GAME_CACHE_MAX_AGE_SECONDS,
        markUnavailable: () => {},
        queryGames: async (_body, options) => {
            requestedOptions = options;
            return [];
        }
    });

    assert.deepEqual(requestedOptions, { maxCacheAgeSeconds: 6 * 60 * 60 });
});

test("marks only IDs omitted by a successful IGDB refresh unavailable", async () => {
    const originalMarkUnavailable = dbManager.markTrackedGameIgdbUnavailable;
    const originalUpdateMetadata = dbManager.updateTrackedGameMetadata;
    const unavailableCalls = [];
    const metadataCalls = [];

    try {
        dbManager.markTrackedGameIgdbUnavailable = (...args) => unavailableCalls.push(args);
        dbManager.updateTrackedGameMetadata = (...args) => metadataCalls.push(args);

        const returnedGame = { id: 42, title: "Still available" };
        await refreshGameMetadataBatch([{ id: 42 }, { id: 43 }], 1_000, {
            queryGames: async () => [returnedGame]
        });

        assert.deepEqual(unavailableCalls, [[43, 1_000]]);
        assert.deepEqual(metadataCalls, [[returnedGame, 1_000]]);
    } finally {
        dbManager.markTrackedGameIgdbUnavailable = originalMarkUnavailable;
        dbManager.updateTrackedGameMetadata = originalUpdateMetadata;
    }
});

test("does not mark games unavailable when the IGDB request fails", async () => {
    const originalMarkUnavailable = dbManager.markTrackedGameIgdbUnavailable;
    let unavailableCallCount = 0;

    try {
        dbManager.markTrackedGameIgdbUnavailable = () => {
            unavailableCallCount += 1;
        };

        await assert.rejects(
            refreshGameMetadataBatch([{ id: 42 }], 1_000, {
                queryGames: async () => {
                    throw new Error("IGDB unavailable");
                }
            }),
            /IGDB unavailable/
        );
        assert.equal(unavailableCallCount, 0);
    } finally {
        dbManager.markTrackedGameIgdbUnavailable = originalMarkUnavailable;
    }
});

test("includes newly unavailable tracked games in detail refresh candidates", () => {
    const returnedGame = { id: 42, title: "Still available" };
    const unavailableGame = { id: 43, igdb_unavailable: 1 };
    const candidates = getTrackedDetailsRefreshCandidates(
        [{ id: 42 }, { id: 43 }, { id: 44 }],
        [returnedGame],
        {
            getTrackedGame: id => id === 43 ? unavailableGame : null
        }
    );

    assert.deepEqual(candidates, [returnedGame, unavailableGame]);
});

test("refreshes marker-less partial details after reconnect metadata refresh", async () => {
    const calls = [];
    const partialActiveGame = {
        id: 42,
        title: "Offline DLC",
        summary: null
    };

    assert.equal(await refreshActiveDetailsAfterMetadataRefresh(
        [{ id: 41, title: "Different Game" }],
        {
            activeGame: partialActiveGame,
            openDetails: (...args) => calls.push(args)
        }
    ), false);
    assert.deepEqual(calls, []);

    assert.equal(await refreshActiveDetailsAfterMetadataRefresh(
        [{ id: 42, title: "Complete DLC" }],
        {
            activeGame: partialActiveGame,
            openDetails: (...args) => calls.push(args)
        }
    ), true);
    assert.deepEqual(calls, [[42]]);
});

test("queues a six-hour-fresh refresh without marking newly tracked data current", async () => {
    const originalGetTrackedGame = dbManager.getTrackedGame;
    const originalSaveTrackedGame = dbManager.saveTrackedGame;
    const originalFeatureValues = new Map();
    const featureStubs = {
        refreshNewlyTrackedGameMetadata() {},
        syncTrackedMediaCache() {},
        trackBackupChange() {}
    };
    const savedMetadataRefreshValues = [];
    const refreshedGameIds = [];
    let existingGame = null;

    try {
        Object.entries(featureStubs).forEach(([key, value]) => {
            originalFeatureValues.set(key, appFeatures[key]);
            appFeatures[key] = key === "refreshNewlyTrackedGameMetadata"
                ? gameId => refreshedGameIds.push(gameId)
                : value;
        });
        dbManager.getTrackedGame = () => existingGame;
        dbManager.saveTrackedGame = (_game, _section, metadataRefreshedAt) => {
            savedMetadataRefreshValues.push(metadataRefreshedAt);
            return Promise.resolve();
        };

        await saveTrackedGameToDb({ id: 42, title: "Portal" }, "library");
        existingGame = { id: 42, section: "wishlist", last_metadata_refresh: 123 };
        await saveTrackedGameToDb({ id: 42, title: "Portal" }, "library");

        assert.deepEqual(savedMetadataRefreshValues, [0, 123]);
        assert.deepEqual(refreshedGameIds, [42]);
    } finally {
        dbManager.getTrackedGame = originalGetTrackedGame;
        dbManager.saveTrackedGame = originalSaveTrackedGame;
        originalFeatureValues.forEach((value, key) => {
            if (value === undefined) delete appFeatures[key];
            else appFeatures[key] = value;
        });
    }
});

test("excludes manual games from automatic and forced IGDB refreshes", () => {
    const nowSeconds = 10_000;
    const games = [
        { id: -10, last_metadata_refresh: 0 },
        { id: 0, last_metadata_refresh: 0 },
        { id: 1, last_metadata_refresh: 0 },
        { id: 2, last_metadata_refresh: nowSeconds }
    ];

    assert.deepEqual(
        getTrackedGamesDueForMetadataRefresh(games, false, nowSeconds).map(game => game.id),
        [1]
    );
    assert.deepEqual(
        getTrackedGamesDueForMetadataRefresh(games, true, nowSeconds).map(game => game.id),
        [1, 2]
    );
});

test("refreshes games with unknown release dates every three days", () => {
    const nowSeconds = 10 * 24 * 60 * 60;
    const threeDays = 3 * 24 * 60 * 60;
    const games = [
        {
            id: 1,
            first_release_date: null,
            last_metadata_refresh: nowSeconds - threeDays - 1
        },
        {
            id: 2,
            first_release_date: null,
            last_metadata_refresh: nowSeconds - threeDays + 1
        },
        {
            id: 3,
            first_release_date: null,
            last_metadata_refresh: nowSeconds - threeDays
        }
    ];

    assert.deepEqual(
        getTrackedGamesDueForMetadataRefresh(games, false, nowSeconds).map(game => game.id),
        [1, 3]
    );
});
