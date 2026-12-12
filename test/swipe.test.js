import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

globalThis.window = {
    location: { hostname: "localhost" },
    addEventListener() {},
    getComputedStyle() {
        return { overflowX: "visible" };
    }
};
globalThis.document = {
    getElementById() {
        return null;
    },
    querySelectorAll() {
        return [];
    }
};
globalThis.Element = class {};

const {
    getSwipeGameCardPresentation,
    getSwipeDisplayOffset,
    getSwipeEmptyHitAreaBounds,
    getSwipeStageBounds,
    isIOSDevice,
    isSwipeStageItemVisible,
    isSwipeStartBlocked,
    setupSwipeNavigation
} = await import("../js/swipe.js");

test("keeps static iOS swipe-stage pane sizing in CSS", () => {
    const stylesheet = readFileSync(new URL("../style.css", import.meta.url), "utf8");
    const swipeSource = readFileSync(new URL("../js/swipe.js", import.meta.url), "utf8");

    assert.match(
        stylesheet,
        /\.tab-swipe-ios-stage-pane\s*\{[^}]*?right:\s*auto;[^}]*?width:\s*100%;/
    );
    assert.doesNotMatch(swipeSource, /pane\.style\.(?:right|width)\s*=/);
});

test("renders restored games with pending metadata as shimmer-only swipe cards", () => {
    const pendingGame = {
        id: 42,
        title: "Loading...",
        first_release_date: null
    };
    const presentation = getSwipeGameCardPresentation(pendingGame, {
        getBadge: () => "TBD",
        isMetadataPending: () => true
    });

    assert.deepEqual(presentation, {
        badge: null,
        loading: true
    });
});

test("preserves badges on swipe cards whose metadata is available", () => {
    const presentation = getSwipeGameCardPresentation({ id: 42 }, {
        getBadge: () => "TBD",
        isMetadataPending: () => false
    });

    assert.deepEqual(presentation, {
        badge: "TBD",
        loading: false
    });
});

test("suppresses metadata badges on unavailable IGDB swipe cards", () => {
    const presentation = getSwipeGameCardPresentation({
        id: 42,
        igdb_unavailable: 1
    }, {
        getBadge: () => "TBD",
        isMetadataPending: () => false
    });

    assert.deepEqual(presentation, {
        badge: null,
        loading: false
    });
});

test("keeps an iOS edge drag stationary when no adjacent tab exists", () => {
    assert.equal(getSwipeDisplayOffset(96, 420, false, true), 0);
    assert.equal(getSwipeDisplayOffset(-96, 420, false, true), 0);
});

test("preserves valid swipes and non-iOS edge resistance", () => {
    assert.equal(getSwipeDisplayOffset(96, 420, true, true), 96);
    assert.equal(getSwipeDisplayOffset(96, 420, false, false), 17.28);
});

test("covers the visible space below short tab content", () => {
    assert.deepEqual(
        getSwipeEmptyHitAreaBounds(200, 500, 780),
        { top: 300, height: 280 }
    );
    assert.deepEqual(
        getSwipeEmptyHitAreaBounds(200, 820, 780),
        { top: 620, height: 0 }
    );
    assert.deepEqual(
        getSwipeEmptyHitAreaBounds(200, 500, 780, 240),
        { top: 540, height: 280 }
    );
});

test("bounds the iOS swipe stage to the visible content viewport", () => {
    const mainRect = { top: 0, right: 390, bottom: 760, left: 0 };
    const viewportRect = { top: -320, right: 390, bottom: 1200, left: 0 };
    const headerRect = { bottom: 128 };

    assert.deepEqual(
        getSwipeStageBounds(mainRect, viewportRect, headerRect, 844),
        {
            top: 128,
            right: 390,
            bottom: 760,
            left: 0,
            width: 390,
            height: 632
        }
    );
});

test("does not let the iOS swipe stage extend below an inner scroll viewport", () => {
    const mainRect = { top: 0, right: 390, bottom: 760, left: 0 };
    const viewportRect = { top: 128, right: 390, bottom: 700, left: 0 };
    const headerRect = { bottom: 112 };

    assert.deepEqual(
        getSwipeStageBounds(mainRect, viewportRect, headerRect, 844),
        {
            top: 128,
            right: 390,
            bottom: 700,
            left: 0,
            width: 390,
            height: 572
        }
    );
});

test("keeps only visible swipe-stage items plus a small vertical buffer", () => {
    const bounds = { top: 128, bottom: 760 };

    assert.equal(isSwipeStageItemVisible({
        top: 80,
        right: 190,
        bottom: 220,
        left: 16,
        width: 174,
        height: 140
    }, bounds), true);
    assert.equal(isSwipeStageItemVisible({
        top: 900,
        right: 190,
        bottom: 1100,
        left: 16,
        width: 174,
        height: 200
    }, bounds), false);
});

class LinkTarget extends Element {
    constructor(parentElement) {
        super();
        this.parentElement = parentElement;
        this.scrollWidth = 0;
        this.clientWidth = 0;
    }

    closest(selector) {
        const selectors = selector.split(",").map(part => part.trim());
        return selectors.includes("a") || selectors.includes(".settings-panel a")
            ? this
            : null;
    }
}

test("allows settings tab swipes to start on links", () => {
    const settingsSection = { id: "section-settings" };
    const link = new LinkTarget(settingsSection);

    assert.equal(isSwipeStartBlocked(link, settingsSection), false);
});

test("continues to block tab swipes from links outside settings", () => {
    const discoverSection = { id: "section-discover" };
    const link = new LinkTarget(discoverSection);

    assert.equal(isSwipeStartBlocked(link, discoverSection), true);
});

test("enables the Safari gesture contract on iPhones", () => {
    const iosNavigator = {
        userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)",
        platform: "iPhone",
        maxTouchPoints: 5
    };

    assert.equal(isIOSDevice(iosNavigator), true);
    assert.equal(setupSwipeNavigation(iosNavigator), true);
});

test("recognizes iPadOS when it identifies as a Mac", () => {
    assert.equal(isIOSDevice({
        userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15)",
        platform: "MacIntel",
        maxTouchPoints: 5
    }), true);
});

test("keeps tab swiping enabled on Android and real Macs", () => {
    assert.equal(isIOSDevice({
        userAgent: "Mozilla/5.0 (Linux; Android 16; Pixel 10)",
        platform: "Linux armv8l",
        maxTouchPoints: 5
    }), false);
    assert.equal(isIOSDevice({
        userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 15_0)",
        platform: "MacIntel",
        maxTouchPoints: 0
    }), false);
});
