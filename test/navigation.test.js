import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

globalThis.history = {
    state: null,
    scrollRestoration: "auto",
    go() {},
    pushState() {},
    replaceState() {}
};
globalThis.window = {
    location: { hostname: "localhost" },
    addEventListener() {},
    matchMedia() {
        return { matches: false };
    },
    getComputedStyle(element) {
        return element.computedStyle || { paddingLeft: "16px", paddingRight: "16px" };
    }
};
globalThis.requestAnimationFrame = callback => {
    callback();
    return 1;
};
globalThis.document = {
    getElementById() {
        return null;
    },
    querySelectorAll() {
        return [];
    },
    querySelector() {
        return null;
    }
};

const {
    DESKTOP_BREAKPOINT_PX,
    createNavigationQueue,
    getHeaderKeyboardScrollTarget,
    getHeaderWheelScrollDelta,
    getWishlistReleaseCacheMarker,
    resetBeatenFilterScroll,
    resetSectionTabState,
    revealAndFocusDiscoverSearch,
    setTabIndicatorPosition,
    setupHorizontalDragScrolling,
    setupSearchSuggestionTouchScrolling,
    setupScreenHeaderScrollForwarding,
    resolveNavigationTab,
    syncSectionTabSelection,
    syncSearchToggleFocusability,
    syncTopLevelNavigation,
    scrollActiveTabIntoView,
    updateTabCount
} = await import("../js/navigation.js");
const {
    appFeatures,
    prefersReducedMotion,
    scrollScreenContentToTop,
    state
} = await import("../js/core.js");
const { dbManager } = await import("../js/database.js");

test("reads the reduced-motion preference defensively", () => {
    const originalMatchMedia = window.matchMedia;

    window.matchMedia = query => ({
        matches: query === "(prefers-reduced-motion: reduce)"
    });
    assert.equal(prefersReducedMotion(), true);

    window.matchMedia = () => ({ matches: false });
    assert.equal(prefersReducedMotion(), false);

    window.matchMedia = undefined;
    assert.equal(prefersReducedMotion(), false);

    window.matchMedia = originalMatchMedia;
});

test("resets the active screen's inner scroll container", () => {
    const scrollContainer = {
        scrollTop: 184,
        dispatchEvent() {}
    };
    const originalQuerySelector = document.querySelector;
    let requestedSelector = null;
    document.querySelector = selector => {
        requestedSelector = selector;
        return scrollContainer;
    };

    try {
        scrollScreenContentToTop();
    } finally {
        document.querySelector = originalQuerySelector;
    }

    assert.equal(
        requestedSelector,
        '.screen-section.active [data-tab-swipe-viewport]'
    );
    assert.equal(scrollContainer.scrollTop, 0);
});

test("normalizes only vertically dominant header wheel input", () => {
    const scrollContainer = { clientHeight: 640 };

    assert.equal(getHeaderWheelScrollDelta({
        ctrlKey: false,
        shiftKey: false,
        deltaMode: 0,
        deltaX: 4,
        deltaY: 120
    }, scrollContainer), 120);
    assert.equal(getHeaderWheelScrollDelta({
        ctrlKey: false,
        shiftKey: false,
        deltaMode: 1,
        deltaX: 0,
        deltaY: 3
    }, scrollContainer), 48);
    assert.equal(getHeaderWheelScrollDelta({
        ctrlKey: false,
        shiftKey: false,
        deltaMode: 2,
        deltaX: 0,
        deltaY: 1
    }, scrollContainer), 640);
    assert.equal(getHeaderWheelScrollDelta({
        ctrlKey: false,
        shiftKey: false,
        deltaMode: 0,
        deltaX: 120,
        deltaY: 20
    }, scrollContainer), 0);
});

function createHorizontalDragHarness() {
    const handlers = {};
    let matchedSelector = null;
    const root = {
        addEventListener(type, handler) {
            handlers[type] = handler;
        }
    };
    const button = {};
    const row = {
        capturedPointerId: null,
        classList: createClassList(),
        clientWidth: 240,
        scrollLeft: 40,
        scrollWidth: 600,
        contains(target) {
            return target === button;
        },
        hasPointerCapture(pointerId) {
            return this.capturedPointerId === pointerId;
        },
        releasePointerCapture(pointerId) {
            if (this.capturedPointerId === pointerId) this.capturedPointerId = null;
        },
        setPointerCapture(pointerId) {
            this.capturedPointerId = pointerId;
        }
    };
    button.closest = selector => {
        matchedSelector = selector;
        return row;
    };
    setupHorizontalDragScrolling(root);
    return {
        button,
        handlers,
        row,
        getMatchedSelector: () => matchedSelector
    };
}

test("drags overflowing chip rows with a primary mouse pointer", () => {
    const { button, handlers, row } = createHorizontalDragHarness();
    let movePrevented = false;
    let clickPrevented = false;
    let clickStopped = false;

    handlers.pointerdown({
        button: 0,
        clientX: 160,
        clientY: 40,
        isPrimary: true,
        pointerId: 7,
        pointerType: "mouse",
        target: button
    });
    handlers.pointermove({
        buttons: 1,
        cancelable: true,
        clientX: 110,
        clientY: 42,
        pointerId: 7,
        preventDefault() {
            movePrevented = true;
        }
    });

    assert.equal(row.scrollLeft, 90);
    assert.equal(row.capturedPointerId, 7);
    assert.equal(row.classList.contains("is-drag-scrolling"), true);
    assert.equal(movePrevented, true);

    handlers.pointerup({ pointerId: 7 });
    handlers.click({
        target: button,
        preventDefault() {
            clickPrevented = true;
        },
        stopImmediatePropagation() {
            clickStopped = true;
        }
    });

    assert.equal(row.capturedPointerId, null);
    assert.equal(row.classList.contains("is-drag-scrolling"), false);
    assert.equal(clickPrevented, true);
    assert.equal(clickStopped, true);
});

test("keeps normal chip clicks when the mouse does not cross the drag threshold", () => {
    const { button, handlers, row } = createHorizontalDragHarness();
    let clickPrevented = false;

    handlers.pointerdown({
        button: 0,
        clientX: 160,
        clientY: 40,
        isPrimary: true,
        pointerId: 8,
        pointerType: "mouse",
        target: button
    });
    handlers.pointermove({
        buttons: 1,
        cancelable: true,
        clientX: 157,
        clientY: 42,
        pointerId: 8,
        preventDefault() {}
    });
    handlers.pointerup({ pointerId: 8 });
    handlers.click({
        target: button,
        preventDefault() {
            clickPrevented = true;
        },
        stopImmediatePropagation() {}
    });

    assert.equal(row.scrollLeft, 40);
    assert.equal(clickPrevented, false);
});

test("includes DLC sliders in horizontal mouse drag scrolling", () => {
    const { button, getMatchedSelector, handlers } = createHorizontalDragHarness();

    handlers.pointerdown({
        button: 0,
        clientX: 160,
        clientY: 40,
        isPrimary: true,
        pointerId: 9,
        pointerType: "mouse",
        target: button
    });

    assert.match(getMatchedSelector(), /(?:^|,\s*)\.dlcs-slider(?:,|$)/);
});

function createHeaderScrollHarness() {
    const handlers = {};
    const captureHandlers = {};
    const scrollHandlers = {};
    const scrollListenerOptions = {};
    const scrollContainer = {
        clientHeight: 640,
        scrollHeight: 1600,
        scrollTop: 100,
        addEventListener(type, handler, options) {
            scrollHandlers[type] = handler;
            scrollListenerOptions[type] = options;
        },
        dispatchEvent(event) {
            scrollHandlers[event.type]?.(event);
        }
    };
    const section = {
        querySelector() {
            return scrollContainer;
        }
    };
    const header = {
        addEventListener(type, handler, options) {
            if (options?.capture) {
                captureHandlers[type] = handler;
            } else {
                handlers[type] = handler;
            }
        },
        closest() {
            return section;
        }
    };

    setupScreenHeaderScrollForwarding([header]);
    return {
        captureHandlers,
        handlers,
        scrollContainer,
        scrollHandlers,
        scrollListenerOptions
    };
}

test("maps unmodified page keys to the inner content viewport", () => {
    const scrollContainer = {
        clientHeight: 640,
        scrollHeight: 1600,
        scrollTop: 700
    };

    assert.equal(getHeaderKeyboardScrollTarget({ key: 'PageDown' }, scrollContainer), 960);
    assert.equal(getHeaderKeyboardScrollTarget({ key: 'PageUp' }, scrollContainer), 60);
    assert.equal(getHeaderKeyboardScrollTarget({ key: 'ArrowDown' }, scrollContainer), null);
    assert.equal(getHeaderKeyboardScrollTarget({ key: 'PageDown', ctrlKey: true }, scrollContainer), null);
});

test("forwards page keys from fixed header controls to their content", () => {
    const { handlers, scrollContainer } = createHeaderScrollHarness();
    let prevented = false;

    handlers.keydown({
        cancelable: true,
        key: 'PageDown',
        preventDefault() {
            prevented = true;
        }
    });

    assert.equal(scrollContainer.scrollTop, 740);
    assert.equal(prevented, true);
});

test("leaves page keys inside search suggestions with the dropdown", () => {
    const { handlers, scrollContainer } = createHeaderScrollHarness();
    for (const key of ['PageDown', 'PageUp']) {
        let prevented = false;
        scrollContainer.scrollTop = 100;

        handlers.keydown({
            cancelable: true,
            key,
            target: {
                closest(selector) {
                    return selector === '.search-suggestions-dropdown:not(.hidden)'
                        ? {}
                        : null;
                }
            },
            preventDefault() {
                prevented = true;
            }
        });

        assert.equal(scrollContainer.scrollTop, 100, key);
        assert.equal(prevented, false, key);
    }
});

test("forwards vertical wheel input from a fixed header to its content", () => {
    const { handlers, scrollContainer } = createHeaderScrollHarness();
    let prevented = false;

    handlers.wheel({
        cancelable: true,
        ctrlKey: false,
        shiftKey: false,
        deltaMode: 0,
        deltaX: 0,
        deltaY: 120,
        preventDefault() {
            prevented = true;
        }
    });

    assert.equal(scrollContainer.scrollTop, 220);
    assert.equal(prevented, true);
});

test("leaves wheel input inside search suggestions with the dropdown", () => {
    const { handlers, scrollContainer } = createHeaderScrollHarness();
    let prevented = false;
    let stopped = false;

    handlers.wheel({
        target: {
            closest(selector) {
                return selector === '.search-suggestions-dropdown:not(.hidden)'
                    ? {}
                    : null;
            }
        },
        preventDefault() {
            prevented = true;
        },
        stopPropagation() {
            stopped = true;
        }
    });

    assert.equal(scrollContainer.scrollTop, 100);
    assert.equal(prevented, false);
    assert.equal(stopped, true);
});

test("forwards vertical header touch drags without moving the header", () => {
    const { handlers, scrollContainer } = createHeaderScrollHarness();
    let movePrevented = false;

    handlers.touchstart({
        timeStamp: 0,
        touches: [{ identifier: 7, clientX: 120, clientY: 240 }],
        stopPropagation() {}
    });
    handlers.touchmove({
        cancelable: true,
        timeStamp: 16,
        touches: [{ identifier: 7, clientX: 122, clientY: 200 }],
        preventDefault() {
            movePrevented = true;
        },
        stopPropagation() {}
    });

    assert.equal(scrollContainer.scrollTop, 140);
    assert.equal(movePrevented, true);
});

test("leaves horizontal header touch drags to tabs and filter rows", () => {
    const { handlers, scrollContainer } = createHeaderScrollHarness();
    let movePrevented = false;

    handlers.touchstart({
        timeStamp: 0,
        touches: [{ identifier: 8, clientX: 100, clientY: 200 }],
        stopPropagation() {}
    });
    handlers.touchmove({
        cancelable: true,
        timeStamp: 16,
        touches: [{ identifier: 8, clientX: 140, clientY: 198 }],
        preventDefault() {
            movePrevented = true;
        },
        stopPropagation() {}
    });

    assert.equal(scrollContainer.scrollTop, 100);
    assert.equal(movePrevented, false);
});

function performVerticalHeaderGesture(handlers, {
    endTime = 24,
    identifier = 13,
    startTime = 0
} = {}) {
    handlers.touchstart({
        timeStamp: startTime,
        touches: [{ identifier, clientX: 120, clientY: 240 }],
        stopPropagation() {}
    });
    handlers.touchmove({
        cancelable: true,
        timeStamp: startTime + 16,
        touches: [{ identifier, clientX: 120, clientY: 200 }],
        preventDefault() {},
        stopPropagation() {}
    });
    handlers.touchend({
        timeStamp: endTime,
        stopPropagation() {}
    });
}

test("cancels header momentum when content receives a gesture or wheel input", () => {
    const originalRequestAnimationFrame = window.requestAnimationFrame;
    const originalCancelAnimationFrame = window.cancelAnimationFrame;
    const cancelledFrames = [];
    let nextFrameId = 0;
    window.requestAnimationFrame = () => ++nextFrameId;
    window.cancelAnimationFrame = frameId => cancelledFrames.push(frameId);

    try {
        const {
            handlers,
            scrollHandlers,
            scrollListenerOptions
        } = createHeaderScrollHarness();

        performVerticalHeaderGesture(handlers);
        assert.equal(nextFrameId, 1);
        scrollHandlers.touchstart({});
        assert.deepEqual(cancelledFrames, [1]);

        performVerticalHeaderGesture(handlers, {
            endTime: 56,
            identifier: 14,
            startTime: 32
        });
        assert.equal(nextFrameId, 2);
        scrollHandlers.wheel({});
        assert.deepEqual(cancelledFrames, [1, 2]);
        assert.deepEqual(scrollListenerOptions.touchstart, { passive: true });
        assert.deepEqual(scrollListenerOptions.wheel, { passive: true });
    } finally {
        window.requestAnimationFrame = originalRequestAnimationFrame;
        window.cancelAnimationFrame = originalCancelAnimationFrame;
    }
});

test("cancels header momentum before a programmatic content scroll reset", () => {
    const originalQuerySelector = document.querySelector;
    const originalRequestAnimationFrame = window.requestAnimationFrame;
    const originalCancelAnimationFrame = window.cancelAnimationFrame;
    const cancelledFrames = [];
    let nextFrameId = 0;
    window.requestAnimationFrame = () => ++nextFrameId;
    window.cancelAnimationFrame = frameId => cancelledFrames.push(frameId);

    try {
        const { handlers, scrollContainer } = createHeaderScrollHarness();
        document.querySelector = () => scrollContainer;

        performVerticalHeaderGesture(handlers);
        assert.equal(nextFrameId, 1);

        scrollScreenContentToTop();

        assert.deepEqual(cancelledFrames, [1]);
        assert.equal(scrollContainer.scrollTop, 0);
    } finally {
        document.querySelector = originalQuerySelector;
        window.requestAnimationFrame = originalRequestAnimationFrame;
        window.cancelAnimationFrame = originalCancelAnimationFrame;
    }
});

test("cancels header momentum before suggestion touches stop propagating", () => {
    const originalRequestAnimationFrame = window.requestAnimationFrame;
    const originalCancelAnimationFrame = window.cancelAnimationFrame;
    const cancelledFrames = [];
    let nextFrameId = 0;
    window.requestAnimationFrame = () => ++nextFrameId;
    window.cancelAnimationFrame = frameId => cancelledFrames.push(frameId);

    try {
        const { captureHandlers, handlers } = createHeaderScrollHarness();
        const { handlers: suggestionHandlers } = createSuggestionTouchHarness();
        const suggestionTarget = {
            closest(selector) {
                return selector === '.search-suggestions-dropdown:not(.hidden)'
                    ? {}
                    : null;
            }
        };

        performVerticalHeaderGesture(handlers);
        assert.equal(nextFrameId, 1);

        captureHandlers.touchstart({ target: suggestionTarget });
        suggestionHandlers.touchstart({
            touches: [{ identifier: 15, clientX: 120, clientY: 240 }],
            stopPropagation() {}
        });

        assert.deepEqual(cancelledFrames, [1]);
    } finally {
        window.requestAnimationFrame = originalRequestAnimationFrame;
        window.cancelAnimationFrame = originalCancelAnimationFrame;
    }
});

test("does not start header momentum from a stale touch sample", () => {
    const originalRequestAnimationFrame = window.requestAnimationFrame;
    let requestedFrames = 0;
    window.requestAnimationFrame = () => ++requestedFrames;

    try {
        const { handlers } = createHeaderScrollHarness();
        performVerticalHeaderGesture(handlers, { endTime: 250 });
        assert.equal(requestedFrames, 0);
    } finally {
        window.requestAnimationFrame = originalRequestAnimationFrame;
    }
});

test("does not start header momentum when reduced motion is requested", () => {
    const originalMatchMedia = window.matchMedia;
    const originalRequestAnimationFrame = window.requestAnimationFrame;
    let requestedFrames = 0;
    window.matchMedia = query => ({
        matches: query === '(prefers-reduced-motion: reduce)'
    });
    window.requestAnimationFrame = () => ++requestedFrames;

    try {
        const { handlers } = createHeaderScrollHarness();
        performVerticalHeaderGesture(handlers);
        assert.equal(requestedFrames, 0);
    } finally {
        window.matchMedia = originalMatchMedia;
        window.requestAnimationFrame = originalRequestAnimationFrame;
    }
});

function createSuggestionTouchHarness() {
    const handlers = {};
    const listenerOptions = {};
    const dropdown = {
        clientHeight: 200,
        scrollHeight: 1000,
        scrollTop: 40,
        addEventListener(type, handler, options) {
            handlers[type] = handler;
            listenerOptions[type] = options;
        }
    };

    setupSearchSuggestionTouchScrolling([dropdown]);
    return { dropdown, handlers, listenerOptions };
}

test("falls back on the first suggestion drag without cancelling native scrolling", () => {
    const { dropdown, handlers, listenerOptions } = createSuggestionTouchHarness();
    let startStopped = false;
    let movePrevented = false;

    handlers.touchstart({
        timeStamp: 0,
        touches: [{ identifier: 9, clientX: 120, clientY: 240 }],
        stopPropagation() {
            startStopped = true;
        }
    });
    handlers.touchmove({
        cancelable: true,
        timeStamp: 16,
        touches: [{ identifier: 9, clientX: 120, clientY: 180 }],
        preventDefault() {
            movePrevented = true;
        },
        stopPropagation() {}
    });

    assert.equal(dropdown.scrollTop, 100);
    assert.equal(startStopped, true);
    assert.equal(movePrevented, false);
    assert.deepEqual(listenerOptions.touchmove, { passive: true });
});

test("does not duplicate a suggestion movement handled natively", () => {
    const originalRequestAnimationFrame = window.requestAnimationFrame;
    let frameCallback = null;
    window.requestAnimationFrame = callback => {
        frameCallback = callback;
        return 17;
    };
    const { dropdown, handlers } = createSuggestionTouchHarness();

    try {
        handlers.touchstart({
            timeStamp: 0,
            touches: [{ identifier: 10, clientX: 120, clientY: 240 }],
            stopPropagation() {}
        });
        handlers.touchmove({
            cancelable: true,
            timeStamp: 16,
            touches: [{ identifier: 10, clientX: 120, clientY: 180 }],
            preventDefault() {},
            stopPropagation() {}
        });

        dropdown.scrollTop = 100;
        frameCallback();

        assert.equal(dropdown.scrollTop, 100);
    } finally {
        window.requestAnimationFrame = originalRequestAnimationFrame;
    }
});

test("does not disturb native suggestion overscroll at either edge", () => {
    const { dropdown, handlers } = createSuggestionTouchHarness();
    dropdown.scrollTop = 0;

    handlers.touchstart({
        timeStamp: 0,
        touches: [{ identifier: 11, clientX: 120, clientY: 180 }],
        stopPropagation() {}
    });
    handlers.touchmove({
        cancelable: true,
        timeStamp: 16,
        touches: [{ identifier: 11, clientX: 120, clientY: 240 }],
        preventDefault() {},
        stopPropagation() {}
    });
    assert.equal(dropdown.scrollTop, 0);

    dropdown.scrollTop = 800;
    handlers.touchstart({
        timeStamp: 32,
        touches: [{ identifier: 12, clientX: 120, clientY: 240 }],
        stopPropagation() {}
    });
    handlers.touchmove({
        cancelable: true,
        timeStamp: 48,
        touches: [{ identifier: 12, clientX: 120, clientY: 180 }],
        preventDefault() {},
        stopPropagation() {}
    });
    assert.equal(dropdown.scrollTop, 800);
});

test("keeps the JavaScript desktop breakpoint synchronized with CSS", () => {
    const stylesheet = readFileSync(new URL("../style.css", import.meta.url), "utf8");
    const minWidths = [...stylesheet.matchAll(/@media[^\n]*\(min-width:\s*(\d+)px\)/g)]
        .map(match => Number(match[1]))
        .filter(value => value < 1024);
    const maxWidths = [...stylesheet.matchAll(/@media[^\n]*\(max-width:\s*(\d+)px\)/g)]
        .map(match => Number(match[1]));
    const desktopMinWidths = minWidths.filter(value => value !== 480);

    assert.deepEqual([...new Set(desktopMinWidths)], [DESKTOP_BREAKPOINT_PX]);
    assert.deepEqual([...new Set(maxWidths)], [DESKTOP_BREAKPOINT_PX - 1]);
});

test("removes desktop-only hidden search toggles from the tab order", () => {
    const buttons = [{ tabIndex: 0 }, { tabIndex: 0 }, { tabIndex: 0 }];

    syncSearchToggleFocusability(true, buttons);
    assert.deepEqual(buttons.map(button => button.tabIndex), [-1, -1, -1]);

    syncSearchToggleFocusability(false, buttons);
    assert.deepEqual(buttons.map(button => button.tabIndex), [0, 0, 0]);
});

test("advances the Wishlist cache marker when a release boundary passes", () => {
    const games = [
        { id: -1, first_release_date: 1_100 },
        { id: 1, first_release_date: null },
        { id: 2, first_release_date: 900 },
        { id: 3, first_release_date: 1_100 },
        { id: 4, first_release_date: 1_500 }
    ];

    assert.equal(getWishlistReleaseCacheMarker(games, 1_000), 1_100);
    assert.equal(getWishlistReleaseCacheMarker(games, 1_100), 1_500);
    assert.equal(getWishlistReleaseCacheMarker(games, 1_500), null);
});

function createTabRow(activeTab, tabs, overrides = {}) {
    return {
        clientWidth: 400,
        scrollLeft: 0,
        scrollCalls: [],
        querySelector() {
            return activeTab;
        },
        querySelectorAll() {
            return tabs;
        },
        scrollTo(options) {
            this.scrollCalls.push(options);
            this.scrollLeft = options.left;
        },
        ...overrides
    };
}

function createSection(tabRow) {
    return {
        querySelector() {
            return tabRow;
        }
    };
}

test("smoothly restores the true left edge when the first visible tab is active", () => {
    const firstTab = { offsetLeft: 16, offsetWidth: 84 };
    const secondTab = { offsetLeft: 132, offsetWidth: 128 };
    const tabRow = createTabRow(firstTab, [firstTab, secondTab], { scrollLeft: 14 });

    scrollActiveTabIntoView(createSection(tabRow));

    assert.equal(tabRow.scrollLeft, 0);
    assert.deepEqual(tabRow.scrollCalls, [{ left: 0, behavior: "smooth" }]);
});

test("scrolls only the tab row when a later active tab is clipped", () => {
    const firstTab = { offsetLeft: 16, offsetWidth: 84 };
    const activeTab = { offsetLeft: 350, offsetWidth: 120 };
    const tabRow = createTabRow(activeTab, [firstTab, activeTab]);

    scrollActiveTabIntoView(createSection(tabRow));

    assert.deepEqual(tabRow.scrollCalls, [{ left: 86, behavior: "smooth" }]);
});

function createClassList(initialClasses = []) {
    const classes = new Set(initialClasses);
    return {
        add(token) {
            classes.add(token);
        },
        contains(token) {
            return classes.has(token);
        },
        remove(token) {
            classes.delete(token);
        },
        toggle(token, force) {
            if (force) {
                classes.add(token);
            } else {
                classes.delete(token);
            }
        }
    };
}

function createStyleDeclaration() {
    const properties = new Map();
    return {
        getPropertyValue(name) {
            return properties.get(name) || '';
        },
        setProperty(name, value) {
            properties.set(name, value);
        }
    };
}

test("positions tab indicators with compositor-friendly transforms", () => {
    const indicator = {
        classList: createClassList(),
        style: createStyleDeclaration()
    };

    setTabIndicatorPosition(indicator, 116, 72);

    assert.equal(indicator.style.getPropertyValue('--tab-indicator-x'), '116px');
    assert.equal(indicator.style.getPropertyValue('--tab-indicator-width'), '72px');
    assert.equal(indicator.classList.contains('is-positioned'), true);
});

test("keeps existing tab count nodes when only their value may change", () => {
    let countText = '12';
    let countWrites = 0;
    let replacements = 0;
    const countElement = {};
    Object.defineProperty(countElement, 'textContent', {
        get() {
            return countText;
        },
        set(value) {
            countText = value;
            countWrites++;
        }
    });
    const button = {
        firstChild: { nodeType: 3, textContent: 'Backlog' },
        querySelector() {
            return countElement;
        },
        replaceChildren() {
            replacements++;
        }
    };
    const originalQuerySelector = document.querySelector;
    document.querySelector = () => button;

    try {
        updateTabCount('#section-library', 'backlog', 'Backlog', 12);
        updateTabCount('#section-library', 'backlog', 'Backlog', 13);
    } finally {
        document.querySelector = originalQuerySelector;
    }

    assert.equal(countText, '13');
    assert.equal(countWrites, 1);
    assert.equal(replacements, 0);
});

test("resets a departing section's tab indicator before it is hidden", () => {
    const backlogTab = {
        classList: createClassList(),
        computedStyle: { paddingLeft: "0px", paddingRight: "0px" },
        dataset: { tab: "backlog" },
        offsetLeft: 116,
        offsetWidth: 72,
        getAttribute() {
            return null;
        }
    };
    const beatenTab = {
        classList: createClassList(["active"]),
        dataset: { tab: "beaten" },
        getAttribute() {
            return null;
        }
    };
    const indicator = {
        classList: createClassList(),
        style: createStyleDeclaration()
    };
    const tabRow = { scrollLeft: 84 };
    const section = {
        querySelector(selector) {
            if (selector === '.tab-indicator') return indicator;
            if (selector === '.tab-row:not(.hidden)') return tabRow;
            return null;
        },
        querySelectorAll() {
            return [backlogTab, beatenTab];
        }
    };

    syncSectionTabSelection(section, 'backlog', { repositionIndicator: true });

    assert.equal(backlogTab.classList.contains('active'), true);
    assert.equal(beatenTab.classList.contains('active'), false);
    assert.equal(indicator.style.getPropertyValue('--tab-indicator-x'), '116px');
    assert.equal(indicator.style.getPropertyValue('--tab-indicator-width'), '72px');
    assert.equal(indicator.classList.contains('instant-position'), false);
    assert.equal(tabRow.scrollLeft, 0);
});

test("synchronizes tab accessibility state and the live panel label", () => {
    const attributes = new Map([['role', 'tab']]);
    const backlogTab = {
        id: 'library-backlog-tab',
        classList: createClassList(['active']),
        dataset: { tab: 'backlog' },
        getAttribute(name) {
            return attributes.get(name) ?? null;
        },
        setAttribute(name, value) {
            attributes.set(name, value);
        },
        tabIndex: 0
    };
    const beatenAttributes = new Map([['role', 'tab']]);
    const beatenTab = {
        id: 'library-beaten-tab',
        classList: createClassList(),
        dataset: { tab: 'beaten' },
        getAttribute(name) {
            return beatenAttributes.get(name) ?? null;
        },
        setAttribute(name, value) {
            beatenAttributes.set(name, value);
        },
        tabIndex: -1
    };
    const panelAttributes = new Map();
    const panel = {
        setAttribute(name, value) {
            panelAttributes.set(name, value);
        }
    };
    const section = {
        querySelector(selector) {
            return selector === '[data-tab-swipe-current][role="tabpanel"]'
                ? panel
                : null;
        },
        querySelectorAll() {
            return [backlogTab, beatenTab];
        }
    };

    syncSectionTabSelection(section, 'beaten');

    assert.equal(attributes.get('aria-selected'), 'false');
    assert.equal(backlogTab.tabIndex, -1);
    assert.equal(beatenAttributes.get('aria-selected'), 'true');
    assert.equal(beatenTab.tabIndex, 0);
    assert.equal(panelAttributes.get('aria-labelledby'), 'library-beaten-tab');
});

test("exposes the active top-level destination with aria-current", () => {
    const createNavButton = (section) => {
        const attributes = new Map();
        return {
            attributes,
            classList: createClassList(),
            dataset: { section },
            removeAttribute(name) {
                attributes.delete(name);
            },
            setAttribute(name, value) {
                attributes.set(name, value);
            }
        };
    };
    const libraryButton = createNavButton('library');
    const wishlistButton = createNavButton('wishlist');

    syncTopLevelNavigation('wishlist', [libraryButton, wishlistButton]);

    assert.equal(libraryButton.attributes.has('aria-current'), false);
    assert.equal(libraryButton.classList.contains('active'), false);
    assert.equal(wishlistButton.attributes.get('aria-current'), 'page');
    assert.equal(wishlistButton.classList.contains('active'), true);
});

test("renders a departing section's default content before it is hidden", () => {
    const upcomingTab = {
        classList: createClassList(),
        computedStyle: { paddingLeft: "0px", paddingRight: "0px" },
        dataset: { tab: "upcoming" },
        offsetLeft: 16,
        offsetWidth: 88,
        getAttribute() {
            return null;
        }
    };
    const releasedTab = {
        classList: createClassList(["active"]),
        dataset: { tab: "released" },
        getAttribute() {
            return null;
        }
    };
    const indicator = {
        classList: createClassList(),
        style: createStyleDeclaration()
    };
    const section = {
        classList: createClassList(["active"]),
        querySelector(selector) {
            if (selector === '.tab-indicator') return indicator;
            if (selector === '.tab-row:not(.hidden)') return { scrollLeft: 0 };
            return null;
        },
        querySelectorAll() {
            return [upcomingTab, releasedTab];
        }
    };
    const renderedSections = [];
    state.currentTab.wishlist = 'released';

    resetSectionTabState('wishlist', {
        section,
        renderContent(sectionName) {
            renderedSections.push(sectionName);
        }
    });

    assert.equal(state.currentTab.wishlist, 'upcoming');
    assert.deepEqual(renderedSections, ['wishlist']);
});

test("entering a section selects its current first tab instead of a remembered tab", () => {
    const originalHasPlayingGames = dbManager.hasPlayingGames;
    const originalLibraryTab = state.currentTab.library;
    const originalWishlistTab = state.currentTab.wishlist;

    try {
        dbManager.hasPlayingGames = () => true;
        state.currentTab.library = 'backlog';
        state.currentTab.wishlist = 'released';

        assert.equal(resolveNavigationTab('library', null, 'discover'), 'playing');
        assert.equal(resolveNavigationTab('wishlist', null, 'discover'), 'upcoming');
        assert.equal(resolveNavigationTab('library', null, 'library'), 'backlog');
        assert.equal(resolveNavigationTab('library', 'beaten', 'discover'), 'beaten');
    } finally {
        dbManager.hasPlayingGames = originalHasPlayingGames;
        state.currentTab.library = originalLibraryTab;
        state.currentTab.wishlist = originalWishlistTab;
    }
});

test("starts an idle navigation action synchronously", async () => {
    const queue = createNavigationQueue();
    let started = false;

    const queuedAction = queue.enqueue(() => {
        started = true;
    });

    assert.equal(started, true);
    await queuedAction;
});

test("reveals and focuses Discover search without delaying the user gesture", () => {
    const classes = new Set();
    const icon = { textContent: "search" };
    let focusOptions = null;
    let toggleLabel = null;

    revealAndFocusDiscoverSearch({
        container: {
            classList: {
                add(token) {
                    classes.add(token);
                }
            }
        },
        toggleButton: {
            querySelector() {
                return icon;
            },
            setAttribute(name, value) {
                if (name === 'aria-label') toggleLabel = value;
            }
        },
        input: {
            focus(options) {
                focusOptions = options;
            }
        }
    });

    assert.equal(classes.has("mobile-visible"), true);
    assert.equal(icon.textContent, "search_off");
    assert.equal(toggleLabel, "Hide game search");
    assert.deepEqual(focusOptions, { preventScroll: true });
});

test("resets both playthrough filter rows after navigation", () => {
    const yearFilters = { scrollLeft: 140 };
    const platformFilters = { scrollLeft: 92 };

    resetBeatenFilterScroll([yearFilters, platformFilters]);

    assert.equal(yearFilters.scrollLeft, 0);
    assert.equal(platformFilters.scrollLeft, 0);
});
