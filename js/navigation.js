import { dbManager } from './database.js';
import {
    appFeatures,
    elements,
    prefersReducedMotion,
    resetSearchUI,
    SCREEN_CONTENT_SCROLL_RESET_EVENT,
    SEARCH_SUGGESTIONS_RESET_EVENT,
    scrollScreenContentToTop,
    state
} from './core.js';

const BASE_ROUTE_LEVEL = 0;
const NON_BASE_ROUTE_LEVEL = 1;
const DESKTOP_BREAKPOINT_PX = 768;
const DESKTOP_MEDIA_QUERY = `(min-width: ${DESKTOP_BREAKPOINT_PX}px)`;
const DEFAULT_TABS = Object.freeze({
    discover: 'hits',
    wishlist: 'upcoming',
    settings: 'general'
});
const VALID_TABS = Object.freeze({
    library: new Set(['playing', 'backlog', 'beaten', 'hidden']),
    discover: new Set(['hits', 'anticipated', 'popular']),
    wishlist: new Set(['upcoming', 'released']),
    settings: new Set(['general', 'about'])
});
const renderedSectionKeys = new Map();
let scheduledSectionRenderFrameId = null;
let scheduledTabIndicatorFrameId = null;

const HEADER_TOUCH_DIRECTION_THRESHOLD_PX = 8;
const HEADER_SCROLL_LINE_PX = 16;
const HEADER_SCROLL_MOMENTUM_MIN_PX_PER_MS = 0.02;
const HEADER_SCROLL_MOMENTUM_DECAY_PER_FRAME = 0.92;
const HEADER_SCROLL_MOMENTUM_MAX_SAMPLE_AGE_MS = 100;
const HORIZONTAL_DRAG_SCROLL_SELECTOR = '.tab-row, .filter-row, .dlcs-slider';
const HORIZONTAL_DRAG_SCROLL_THRESHOLD_PX = 6;

function getHeaderScrollContainer(header) {
    return header
        .closest('.screen-section')
        ?.querySelector('[data-tab-swipe-viewport]') ?? null;
}

function getHeaderWheelScrollDelta(event, scrollContainer) {
    if (event.ctrlKey || event.shiftKey) return 0;
    if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return 0;

    if (event.deltaMode === 1) return event.deltaY * HEADER_SCROLL_LINE_PX;
    if (event.deltaMode === 2) return event.deltaY * scrollContainer.clientHeight;
    return event.deltaY;
}

function getHeaderKeyboardScrollTarget(event, scrollContainer) {
    if (
        event.defaultPrevented ||
        event.isComposing ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey
    ) return null;

    const maxScrollTop = Math.max(
        0,
        scrollContainer.scrollHeight - scrollContainer.clientHeight
    );
    if (event.key === 'PageDown') {
        return Math.min(
            maxScrollTop,
            scrollContainer.scrollTop + scrollContainer.clientHeight
        );
    }
    if (event.key === 'PageUp') {
        return Math.max(0, scrollContainer.scrollTop - scrollContainer.clientHeight);
    }
    return null;
}

function getTouchByIdentifier(touches, identifier) {
    return Array.from(touches).find(touch => touch.identifier === identifier) ?? null;
}

function getSearchSuggestionScrollContainer(target) {
    return target?.closest?.(
        '.search-suggestions-dropdown:not(.hidden)'
    ) ?? null;
}

function createScrollMomentumController() {
    let frameId = null;

    const cancel = () => {
        if (frameId === null) return;
        window.cancelAnimationFrame?.(frameId);
        frameId = null;
    };

    const start = (scrollContainer, initialVelocity) => {
        cancel();
        if (
            prefersReducedMotion() ||
            typeof window.requestAnimationFrame !== 'function' ||
            Math.abs(initialVelocity) < HEADER_SCROLL_MOMENTUM_MIN_PX_PER_MS
        ) return;

        let velocity = initialVelocity;
        let previousTime = null;
        const step = time => {
            if (previousTime === null) {
                previousTime = time;
                frameId = window.requestAnimationFrame(step);
                return;
            }

            const elapsed = Math.min(32, Math.max(1, time - previousTime));
            const previousScrollTop = scrollContainer.scrollTop;
            scrollContainer.scrollTop += velocity * elapsed;
            velocity *= Math.pow(
                HEADER_SCROLL_MOMENTUM_DECAY_PER_FRAME,
                elapsed / (1000 / 60)
            );
            previousTime = time;

            if (
                scrollContainer.scrollTop === previousScrollTop ||
                Math.abs(velocity) < HEADER_SCROLL_MOMENTUM_MIN_PX_PER_MS
            ) {
                frameId = null;
                return;
            }
            frameId = window.requestAnimationFrame(step);
        };
        frameId = window.requestAnimationFrame(step);
    };

    return { cancel, start };
}

function setupSearchSuggestionTouchScrolling(
    dropdowns = document.querySelectorAll(
        '.screen-header .search-suggestions-dropdown'
    )
) {
    dropdowns.forEach(dropdown => {
        let touchGesture = null;
        let fallbackFrameId = null;
        let fallbackDelta = 0;
        let observedScrollTop = 0;

        const cancelFallback = () => {
            if (fallbackFrameId !== null) {
                window.cancelAnimationFrame?.(fallbackFrameId);
                fallbackFrameId = null;
            }
            fallbackDelta = 0;
        };

        const resetGesture = () => {
            touchGesture = null;
            cancelFallback();
        };

        const applyFallback = () => {
            fallbackFrameId = null;
            const delta = fallbackDelta;
            fallbackDelta = 0;

            // Native scrolling and rubber-band remain authoritative. Only move
            // the dropdown when Chrome left the scroll position untouched.
            const maxScrollTop = Math.max(
                0,
                dropdown.scrollHeight - dropdown.clientHeight
            );
            const canScrollInDirection = delta > 0
                ? dropdown.scrollTop < maxScrollTop
                : dropdown.scrollTop > 0;
            if (
                dropdown.scrollTop === observedScrollTop &&
                canScrollInDirection
            ) {
                dropdown.scrollTop += delta;
            }
        };

        const queueFallback = delta => {
            if (
                fallbackFrameId !== null &&
                dropdown.scrollTop !== observedScrollTop
            ) {
                fallbackDelta = 0;
            }

            observedScrollTop = dropdown.scrollTop;
            fallbackDelta += delta;
            if (fallbackFrameId !== null) return;

            if (typeof window.requestAnimationFrame !== 'function') {
                applyFallback();
                return;
            }
            fallbackFrameId = window.requestAnimationFrame(applyFallback);
        };

        dropdown.addEventListener(SEARCH_SUGGESTIONS_RESET_EVENT, resetGesture);

        dropdown.addEventListener('touchstart', event => {
            if (event.touches.length !== 1) {
                resetGesture();
                return;
            }

            cancelFallback();
            const touch = event.touches[0];
            touchGesture = {
                axis: null,
                identifier: touch.identifier,
                lastY: touch.clientY,
                startX: touch.clientX,
                startY: touch.clientY
            };
            event.stopPropagation();
        }, { passive: true });

        dropdown.addEventListener('touchmove', event => {
            if (!touchGesture) return;
            event.stopPropagation();

            if (event.touches.length !== 1) {
                resetGesture();
                return;
            }

            const touch = getTouchByIdentifier(event.touches, touchGesture.identifier);
            if (!touch) return;

            const totalX = touch.clientX - touchGesture.startX;
            const totalY = touch.clientY - touchGesture.startY;
            if (touchGesture.axis === null) {
                if (
                    Math.max(Math.abs(totalX), Math.abs(totalY)) <
                    HEADER_TOUCH_DIRECTION_THRESHOLD_PX
                ) return;
                touchGesture.axis = Math.abs(totalY) > Math.abs(totalX)
                    ? 'vertical'
                    : 'horizontal';
            }

            if (touchGesture.axis !== 'vertical') return;
            const desiredDelta = touchGesture.lastY - touch.clientY;
            touchGesture.lastY = touch.clientY;
            queueFallback(desiredDelta);
        }, { passive: true });

        dropdown.addEventListener('touchend', event => {
            if (!touchGesture) return;
            event.stopPropagation();
            touchGesture = null;
        }, { passive: true });

        dropdown.addEventListener('touchcancel', event => {
            if (!touchGesture) return;
            event.stopPropagation();
            // Keep a queued fallback alive: Chrome may cancel touch delivery
            // while deciding whether it will perform the native scroll.
            touchGesture = null;
        }, { passive: true });
    });
}

function setupScreenHeaderScrollForwarding(
    headers = document.querySelectorAll('.screen-header')
) {
    headers.forEach(header => {
        let touchGesture = null;
        const scrollMomentum = createScrollMomentumController();
        const associatedScrollContainer = getHeaderScrollContainer(header);

        associatedScrollContainer?.addEventListener(
            'touchstart',
            scrollMomentum.cancel,
            { passive: true }
        );
        associatedScrollContainer?.addEventListener(
            'wheel',
            scrollMomentum.cancel,
            { passive: true }
        );
        associatedScrollContainer?.addEventListener(
            SCREEN_CONTENT_SCROLL_RESET_EVENT,
            scrollMomentum.cancel
        );

        header.addEventListener('touchstart', event => {
            if (!getSearchSuggestionScrollContainer(event.target)) return;
            scrollMomentum.cancel();
            touchGesture = null;
        }, { passive: true, capture: true });

        header.addEventListener('keydown', event => {
            if (getSearchSuggestionScrollContainer(event.target)) return;

            const scrollContainer = getHeaderScrollContainer(header);
            if (!scrollContainer) return;

            const targetScrollTop = getHeaderKeyboardScrollTarget(
                event,
                scrollContainer
            );
            if (
                targetScrollTop === null ||
                targetScrollTop === scrollContainer.scrollTop
            ) return;

            scrollMomentum.cancel();
            scrollContainer.scrollTop = targetScrollTop;
            if (event.cancelable) event.preventDefault();
        });

        header.addEventListener('wheel', event => {
            scrollMomentum.cancel();
            if (getSearchSuggestionScrollContainer(event.target)) {
                event.stopPropagation();
                return;
            }

            const scrollContainer = getHeaderScrollContainer(header);
            if (!scrollContainer) return;

            const delta = getHeaderWheelScrollDelta(event, scrollContainer);
            if (delta === 0) return;

            const previousScrollTop = scrollContainer.scrollTop;
            scrollContainer.scrollTop += delta;
            if (scrollContainer.scrollTop !== previousScrollTop && event.cancelable) {
                event.preventDefault();
            }
        }, { passive: false });

        header.addEventListener('touchstart', event => {
            if (event.touches.length !== 1) return;

            if (getSearchSuggestionScrollContainer(event.target)) {
                scrollMomentum.cancel();
                touchGesture = null;
                event.stopPropagation();
                return;
            }

            const scrollContainer = getHeaderScrollContainer(header);
            if (!scrollContainer) return;

            scrollMomentum.cancel();
            const touch = event.touches[0];
            touchGesture = {
                axis: null,
                identifier: touch.identifier,
                lastTime: event.timeStamp,
                lastY: touch.clientY,
                scrollContainer,
                startX: touch.clientX,
                startY: touch.clientY,
                velocityY: 0
            };
            event.stopPropagation();
        }, { passive: true });

        header.addEventListener('touchmove', event => {
            if (!touchGesture) return;

            const touch = getTouchByIdentifier(event.touches, touchGesture.identifier);
            if (!touch) return;

            const totalX = touch.clientX - touchGesture.startX;
            const totalY = touch.clientY - touchGesture.startY;
            if (touchGesture.axis === null) {
                if (
                    Math.max(Math.abs(totalX), Math.abs(totalY)) <
                    HEADER_TOUCH_DIRECTION_THRESHOLD_PX
                ) return;
                touchGesture.axis = Math.abs(totalY) > Math.abs(totalX)
                    ? 'vertical'
                    : 'horizontal';
            }

            event.stopPropagation();
            if (touchGesture.axis !== 'vertical') return;
            if (event.cancelable) event.preventDefault();

            const elapsed = Math.max(1, event.timeStamp - touchGesture.lastTime);
            const desiredDelta = touchGesture.lastY - touch.clientY;
            const previousScrollTop = touchGesture.scrollContainer.scrollTop;
            touchGesture.scrollContainer.scrollTop += desiredDelta;
            const appliedDelta = touchGesture.scrollContainer.scrollTop - previousScrollTop;
            const instantVelocity = appliedDelta / elapsed;
            touchGesture.velocityY = touchGesture.velocityY * 0.65 + instantVelocity * 0.35;
            touchGesture.lastTime = event.timeStamp;
            touchGesture.lastY = touch.clientY;
        }, { passive: false });

        header.addEventListener('touchend', event => {
            if (!touchGesture) return;
            event.stopPropagation();

            const completedGesture = touchGesture;
            touchGesture = null;
            if (completedGesture.axis === 'vertical') {
                const sampleAge = event.timeStamp - completedGesture.lastTime;
                const velocityIsFresh = Number.isFinite(sampleAge) &&
                    sampleAge >= 0 &&
                    sampleAge <= HEADER_SCROLL_MOMENTUM_MAX_SAMPLE_AGE_MS;
                scrollMomentum.start(
                    completedGesture.scrollContainer,
                    velocityIsFresh ? completedGesture.velocityY : 0
                );
            }
        }, { passive: true });

        header.addEventListener('touchcancel', event => {
            if (!touchGesture) return;
            event.stopPropagation();
            touchGesture = null;
        }, { passive: true });
    });
}

function setupHorizontalDragScrolling(root = document) {
    let gesture = null;
    let suppressedClickRow = null;
    let suppressedClickTimerId = null;

    const clearSuppressedClick = () => {
        suppressedClickRow = null;
        if (suppressedClickTimerId !== null) {
            clearTimeout(suppressedClickTimerId);
            suppressedClickTimerId = null;
        }
    };

    const suppressNextClick = row => {
        clearSuppressedClick();
        suppressedClickRow = row;
        suppressedClickTimerId = setTimeout(clearSuppressedClick, 0);
    };

    const finishGesture = (event, { suppressClick = false } = {}) => {
        if (!gesture || event.pointerId !== gesture.pointerId) return;

        const completedGesture = gesture;
        gesture = null;
        completedGesture.row.classList.remove('is-drag-scrolling');

        if (completedGesture.row.hasPointerCapture?.(completedGesture.pointerId)) {
            completedGesture.row.releasePointerCapture(completedGesture.pointerId);
        }
        if (suppressClick && completedGesture.dragging) {
            suppressNextClick(completedGesture.row);
        }
    };

    root.addEventListener('pointerdown', event => {
        if (
            event.pointerType !== 'mouse' ||
            event.button !== 0 ||
            event.isPrimary === false
        ) return;

        const row = event.target?.closest?.(HORIZONTAL_DRAG_SCROLL_SELECTOR);
        if (!row || row.scrollWidth <= row.clientWidth + 2) return;

        gesture = {
            dragging: false,
            pointerId: event.pointerId,
            row,
            startScrollLeft: row.scrollLeft,
            startX: event.clientX,
            startY: event.clientY
        };
    });

    root.addEventListener('pointermove', event => {
        if (!gesture || event.pointerId !== gesture.pointerId) return;
        if ((event.buttons & 1) === 0) {
            finishGesture(event);
            return;
        }

        const deltaX = event.clientX - gesture.startX;
        const deltaY = event.clientY - gesture.startY;
        if (!gesture.dragging) {
            if (
                Math.max(Math.abs(deltaX), Math.abs(deltaY)) <
                HORIZONTAL_DRAG_SCROLL_THRESHOLD_PX
            ) return;
            if (Math.abs(deltaY) > Math.abs(deltaX)) {
                gesture = null;
                return;
            }

            gesture.dragging = true;
            gesture.row.classList.add('is-drag-scrolling');
            gesture.row.setPointerCapture?.(gesture.pointerId);
        }

        gesture.row.scrollLeft = gesture.startScrollLeft - deltaX;
        if (event.cancelable) event.preventDefault();
    }, { passive: false });

    root.addEventListener('pointerup', event => {
        finishGesture(event, { suppressClick: true });
    });
    root.addEventListener('pointercancel', event => {
        finishGesture(event);
    });
    root.addEventListener('lostpointercapture', event => {
        finishGesture(event);
    });
    root.addEventListener('click', event => {
        if (!suppressedClickRow?.contains(event.target)) return;

        clearSuppressedClick();
        event.preventDefault();
        event.stopImmediatePropagation();
    }, true);
}

function getRouteLevel(section, tab, defaultLibraryTab) {
    return section === 'library' && tab === defaultLibraryTab
        ? BASE_ROUTE_LEVEL
        : NON_BASE_ROUTE_LEVEL;
}

function normalizeRouterState(state, defaultLibraryTab) {
    const source = state && typeof state === 'object' ? state : {};
    const section = typeof source.section === 'string' ? source.section : 'library';
    const fallbackTab = section === 'library'
        ? defaultLibraryTab
        : (DEFAULT_TABS[section] ?? null);
    const tab = VALID_TABS[section]?.has(source.tab) ? source.tab : fallbackTab;
    const depth = Number.isInteger(source.depth) && source.depth >= 0 ? source.depth : 0;
    const routeLevel = source.routeLevel === BASE_ROUTE_LEVEL || source.routeLevel === NON_BASE_ROUTE_LEVEL
        ? source.routeLevel
        : getRouteLevel(section, tab, defaultLibraryTab);

    return {
        section,
        tab,
        gameId: source.gameId ?? null,
        depth,
        routeLevel
    };
}

function getStepsToBase(state) {
    const depth = Number.isInteger(state?.depth) && state.depth > 0 ? state.depth : 0;
    const routeLevel = state?.routeLevel === NON_BASE_ROUTE_LEVEL ? NON_BASE_ROUTE_LEVEL : BASE_ROUTE_LEVEL;
    return depth + routeLevel;
}

function matchesExpectedState(state, expectedState) {
    if (!expectedState) return true;
    if (!state || typeof state !== 'object') return false;

    return Object.entries(expectedState).every(([key, value]) => state[key] === value);
}

function createHistoryTraversal(historyApi, options = {}) {
    const timeoutMs = options.timeoutMs ?? 800;
    const setTimer = options.setTimer ?? setTimeout;
    const clearTimer = options.clearTimer ?? clearTimeout;
    let pendingTransition = null;

    const finishTransition = (transition, result) => {
        if (pendingTransition !== transition) return;
        pendingTransition = null;
        clearTimer(transition.timeoutId);
        transition.resolve(result);
    };

    const handlePopState = (poppedState) => {
        const transition = pendingTransition;
        if (!transition) return false;

        finishTransition(transition, {
            state: poppedState,
            timedOut: false,
            matchesExpected: matchesExpectedState(poppedState, transition.expectedState)
        });
        return true;
    };

    const go = (steps, expectedState = null) => {
        if (!Number.isInteger(steps)) {
            return Promise.reject(new TypeError('Failed to traverse history: steps must be an integer.'));
        }

        if (steps === 0) {
            const currentState = historyApi.state ?? null;
            return Promise.resolve({
                state: currentState,
                timedOut: false,
                matchesExpected: matchesExpectedState(currentState, expectedState)
            });
        }

        if (pendingTransition) {
            return Promise.reject(new Error('Failed to traverse history: traversal already in progress.'));
        }

        return new Promise((resolve, reject) => {
            const transition = {
                expectedState,
                resolve,
                timeoutId: null
            };

            pendingTransition = transition;
            transition.timeoutId = setTimer(() => {
                finishTransition(transition, {
                    state: null,
                    timedOut: true,
                    matchesExpected: false
                });
            }, timeoutMs);

            try {
                historyApi.go(steps);
            } catch (error) {
                if (pendingTransition === transition) {
                    pendingTransition = null;
                    clearTimer(transition.timeoutId);
                }
                reject(error);
            }
        });
    };

    return {
        go,
        handlePopState,
        isPending: () => pendingTransition !== null
    };
}

function createNavigationQueue(onError = console.error) {
    const entries = [];
    let processing = false;

    const processNext = () => {
        if (processing || entries.length === 0) return;

        processing = true;
        const { actionFn, resolve } = entries.shift();
        let actionResult;

        try {
            actionResult = actionFn();
        } catch (error) {
            actionResult = Promise.reject(error);
        }

        Promise.resolve(actionResult)
            .catch((error) => {
                onError(error);
            })
            .finally(() => {
                processing = false;
                resolve();
                processNext();
            });
    };

    const enqueue = (actionFn) => new Promise((resolve) => {
        entries.push({ actionFn, resolve });
        processNext();
    });

    return {
        enqueue
    };
}

const routerState = {
    section: 'library',
    tab: 'backlog',
    gameId: null,
    depth: 0,
    routeLevel: BASE_ROUTE_LEVEL
};

function pushRouterState(stateObj) {
    Object.assign(routerState, stateObj);
    history.pushState({ ...routerState }, '', '');
}

function replaceRouterState(stateObj) {
    Object.assign(routerState, stateObj);
    history.replaceState({ ...routerState }, '', '');
}

const navigationQueue = createNavigationQueue((err) => {
    console.error('Failed to navigate:', err);
});
const historyTraversal = createHistoryTraversal(history, { timeoutMs: 800 });
let pendingNavigationState = null;

function executeNavAction(actionFn) {
    return navigationQueue.enqueue(actionFn);
}

function safeHistoryBack(expectedState = null) {
    return safeHistoryGo(-1, expectedState);
}

function getWishlistReleaseCacheMarker(
    games,
    nowSeconds = Math.floor(Date.now() / 1000)
) {
    let nextReleaseDate = null;

    games.forEach(game => {
        const releaseDate = Number(game.first_release_date);
        if (
            game.id < 0 ||
            game.first_release_date == null ||
            !Number.isFinite(releaseDate) ||
            releaseDate <= nowSeconds
        ) {
            return;
        }

        if (nextReleaseDate === null || releaseDate < nextReleaseDate) {
            nextReleaseDate = releaseDate;
        }
    });

    return nextReleaseDate;
}

function getSectionRenderKey(sectionName) {
    const trackedDataRevision = dbManager.getTrackedDataRevision();

    if (sectionName === 'library') {
        return JSON.stringify([
            state.currentTab.library,
            state.librarySearchQuery,
            state.beatenDateFilter,
            state.beatenPlatformFilter,
            trackedDataRevision
        ]);
    }
    if (sectionName === 'wishlist') {
        return JSON.stringify([
            state.currentTab.wishlist,
            state.wishlistSearchQuery,
            trackedDataRevision,
            getWishlistReleaseCacheMarker(dbManager.getWishlistGames())
        ]);
    }
    if (sectionName === 'settings') {
        return state.currentTab.settings;
    }
    return null;
}

function sectionContentNeedsRender(sectionName, forceRender = false) {
    if (forceRender) return true;
    const renderKey = getSectionRenderKey(sectionName);
    return renderKey === null || renderedSectionKeys.get(sectionName) !== renderKey;
}

function activateSectionShell(sectionName = state.currentSection) {
    elements.sections.forEach(section => {
        section.classList.toggle('active', section.id === `section-${sectionName}`);
    });
}

function syncTopLevelNavigation(sectionName, navButtons = elements.navBtns) {
    navButtons.forEach(button => {
        const isActive = button.dataset.section === sectionName;
        button.classList.toggle('active', isActive);
        if (isActive) {
            button.setAttribute('aria-current', 'page');
        } else {
            button.removeAttribute('aria-current');
        }
    });
}

function cancelScheduledSectionRender() {
    if (scheduledSectionRenderFrameId === null) return;
    cancelAnimationFrame(scheduledSectionRenderFrameId);
    scheduledSectionRenderFrameId = null;
}

function scheduleActiveSectionRender(options = {}) {
    cancelScheduledSectionRender();
    const scheduledSection = state.currentSection;

    // Let the selected nav item and cached section paint before rebuilding the grid.
    scheduledSectionRenderFrameId = requestAnimationFrame(() => {
        if (state.currentSection !== scheduledSection) {
            scheduledSectionRenderFrameId = null;
            return;
        }

        scheduledSectionRenderFrameId = requestAnimationFrame(() => {
            scheduledSectionRenderFrameId = null;
            if (state.currentSection !== scheduledSection) return;
            renderActiveSection(options);
        });
    });
}

function revealAndFocusDiscoverSearch({
    container = elements.discoverSearchBarContainer,
    toggleButton = elements.discoverSearchToggleBtn,
    input = elements.discoverSearchInput
} = {}) {
    container?.classList.add('mobile-visible');

    const icon = toggleButton?.querySelector('.material-symbols-rounded');
    if (icon) icon.textContent = 'search_off';
    toggleButton?.setAttribute('aria-label', 'Hide game search');

    input?.focus({ preventScroll: true });
}

function resetBeatenFilterScroll(rows = [
    elements.beatenFilters,
    elements.beatenPlatformFilters
]) {
    rows.forEach(row => {
        if (row) row.scrollLeft = 0;
    });
}

function getDefaultSectionTab(sectionName) {
    return sectionName === 'library'
        ? getDefaultLibraryTab()
        : (DEFAULT_TABS[sectionName] ?? null);
}

function resolveNavigationTab(sectionName, requestedTab, currentSectionName = state.currentSection) {
    if (requestedTab) return requestedTab;
    if (sectionName !== currentSectionName) return getDefaultSectionTab(sectionName);
    return state.currentTab[sectionName] || getDefaultSectionTab(sectionName);
}

function syncSectionTabSelection(
    section,
    activeTabName,
    { repositionIndicator = false } = {}
) {
    if (!section || !activeTabName) return;

    let activeTab = null;
    section.querySelectorAll('.tab-btn').forEach(tab => {
        const isActive = tab.dataset.tab === activeTabName;
        tab.classList.toggle('active', isActive);
        if (isActive) activeTab = tab;

        if (tab.getAttribute('role') === 'tab') {
            tab.setAttribute('aria-selected', String(isActive));
            tab.tabIndex = isActive ? 0 : -1;
        }
    });

    const activePanel = section.querySelector('[data-tab-swipe-current][role="tabpanel"]');
    if (activePanel && activeTab?.id) {
        activePanel.setAttribute('aria-labelledby', activeTab.id);
    }

    if (!repositionIndicator || !activeTab) return;

    const indicator = section.querySelector('.tab-indicator');
    if (!indicator) return;

    indicator.classList.add('instant-position');
    positionTabIndicator(indicator, activeTab);
    void indicator.offsetWidth;
    indicator.classList.remove('instant-position');

    const tabRow = section.querySelector('.tab-row:not(.hidden)');
    if (tabRow) tabRow.scrollLeft = 0;
}

function renderSectionContentForState(sectionName) {
    if (sectionName === 'library') {
        appFeatures.renderLibraryGrid();
    } else if (sectionName === 'wishlist') {
        appFeatures.renderWishlistGrid();
    } else if (sectionName === 'discover') {
        appFeatures.loadDiscoverFeed();
    } else if (sectionName === 'settings') {
        renderSettingsTab();
    } else {
        return;
    }

    const renderKey = getSectionRenderKey(sectionName);
    if (renderKey !== null) renderedSectionKeys.set(sectionName, renderKey);
}

function resetNavigationSearchState() {
    const changed = Boolean(
        state.librarySearchQuery ||
        state.wishlistSearchQuery ||
        state.discoverSearchQuery
    );

    state.librarySearchQuery = '';
    state.wishlistSearchQuery = '';
    state.discoverSearchQuery = '';

    resetSearchUI('library');
    resetSearchUI('wishlist');
    resetSearchUI('discover');
    return changed;
}

function resetSectionTabState(sectionName, {
    refreshContent = false,
    section = document.getElementById(`section-${sectionName}`),
    renderContent = renderSectionContentForState
} = {}) {
    const defaultTab = getDefaultSectionTab(sectionName);
    if (!defaultTab || !Object.hasOwn(state.currentTab, sectionName)) return;

    const previousTab = state.currentTab[sectionName];
    const filtersChanged = sectionName === 'library' && (
        state.beatenDateFilter !== 'All' ||
        state.beatenPlatformFilter !== 'All'
    );
    if (sectionName === 'library') {
        state.beatenDateFilter = 'All';
        state.beatenPlatformFilter = 'All';
    }

    state.currentTab[sectionName] = defaultTab;
    const sectionIsActive = Boolean(section?.classList.contains('active'));
    syncSectionTabSelection(section, defaultTab, {
        repositionIndicator: sectionIsActive
    });

    if (
        sectionIsActive &&
        (refreshContent || previousTab !== defaultTab || filtersChanged)
    ) {
        renderContent(sectionName);
    }
}

function prepareSectionForDeparture(sectionName) {
    const searchChanged = resetNavigationSearchState();
    resetSectionTabState(sectionName, { refreshContent: searchChanged });
}

async function safeHistoryGo(steps, expectedState = null) {
    const result = await historyTraversal.go(steps, expectedState);

    if (result.timedOut) {
        console.warn(`Failed to traverse history: history.go(${steps}) timed out.`);
    } else if (!result.matchesExpected) {
        console.warn('Failed to traverse history (unexpected state):', {
            expectedState,
            actualState: result.state
        });
    }

    return result;
}

function applyNavigationState(targetState, forceRender = false) {
    const { section, tab, gameId } = targetState;

    if (pendingNavigationState && (
        section !== pendingNavigationState.section ||
        tab !== pendingNavigationState.tab ||
        gameId !== pendingNavigationState.gameId
    )) return;

    const sectionChanged = state.currentSection !== section;
    const tabChanged = Boolean(
        tab && Object.hasOwn(state.currentTab, section) &&
            state.currentTab[section] !== tab
    );

    if (sectionChanged) {
        prepareSectionForDeparture(state.currentSection);
    }

    state.currentSection = section;
    if (tab && Object.hasOwn(state.currentTab, section)) {
        state.currentTab[section] = tab;
    }

    if (state.currentSection !== 'library' || state.currentTab.library !== 'beaten') {
        state.beatenDateFilter = 'All';
        state.beatenPlatformFilter = 'All';
    }

    if (elements.addGameFab) {
        const isLibraryOrWishlist = section === 'library' || section === 'wishlist';
        elements.addGameFab.classList.toggle('hidden', !isLibraryOrWishlist);
    }

    if (sectionChanged || forceRender) {
        syncTopLevelNavigation(section);
    }

    if (sectionChanged || tabChanged || forceRender) {
        let targetSection = null;

        elements.sections.forEach(sec => {
            if (sec.id === `section-${section}`) {
                targetSection = sec;
                syncSectionTabSelection(sec, state.currentTab[section]);
            }
        });

        const renderOptions = {
            animateTabChange: tabChanged && !sectionChanged && !forceRender,
            forceRender
        };
        activateSectionShell(section);
        if (sectionChanged && sectionContentNeedsRender(section, forceRender)) {
            refreshTabIndicators({ animate: false });
            scheduleActiveSectionRender(renderOptions);
        } else {
            cancelScheduledSectionRender();
            renderActiveSection(renderOptions);
        }
        if (sectionChanged || tabChanged) resetBeatenFilterScroll();
        scrollActiveTabIntoView(targetSection);

        if (section === 'discover' && state.focusDiscoverSearchOnActive) {
            state.focusDiscoverSearchOnActive = false;
            revealAndFocusDiscoverSearch();
        }
    }

    if (gameId !== null) {
        if (!state.activeGameDetails || state.activeGameDetails.id !== gameId) {
            appFeatures.openGameDetails(gameId, true);
        }
    } else {
        if (elements.modalDetails && !elements.modalDetails.classList.contains('hidden')) {
            appFeatures.closeGameDetails();
        }
    }

    if (sectionChanged || tabChanged) {
        scrollScreenContentToTop();
    }
}

function routerStateMatches(targetState) {
    return routerState.section === targetState.section &&
        routerState.tab === targetState.tab &&
        routerState.gameId === targetState.gameId &&
        routerState.depth === targetState.depth &&
        routerState.routeLevel === targetState.routeLevel;
}

function navigateTo(section, tab, pushHistory = true) {
    const resolvedTab = resolveNavigationTab(section, tab);
    const targetRouteLevel = getRouteLevel(section, resolvedTab, getDefaultLibraryTab());
    const targetState = {
        section,
        tab: resolvedTab,
        gameId: null,
        depth: 0,
        routeLevel: targetRouteLevel
    };
    pendingNavigationState = targetState;

    const navigation = executeNavAction(async () => {
        if (pendingNavigationState !== targetState) return;

        if (pushHistory) {
            if (targetRouteLevel === BASE_ROUTE_LEVEL) {
                // Modal depth and the non-base route entry are separate history layers.
                const stepsToBase = getStepsToBase(routerState);
                if (stepsToBase > 0) {
                    await safeHistoryGo(-stepsToBase, {
                        routeLevel: BASE_ROUTE_LEVEL,
                        depth: 0,
                        gameId: null
                    });
                    if (pendingNavigationState !== targetState) return;
                }

                // The stored base tab can differ after Playing visibility changes
                // or when normalizing an incomplete history entry.
                if (!routerStateMatches(targetState)) {
                    replaceRouterState(targetState);
                }
                return;
            } else {
                // Unwind details first so its history entry is not left below the new route.
                if (routerState.depth > 0) {
                    const currentRouteLevel = routerState.routeLevel;
                    await safeHistoryGo(-routerState.depth, {
                        routeLevel: currentRouteLevel,
                        depth: 0,
                        gameId: null
                    });
                    if (pendingNavigationState !== targetState) return;
                }

                // Keep one replaceable non-base entry above the base entry.
                if (routerState.routeLevel === BASE_ROUTE_LEVEL) {
                    pushRouterState(targetState);
                } else {
                    replaceRouterState(targetState);
                }
            }
        } else {
            Object.assign(routerState, targetState);
        }
    }).finally(() => {
        if (pendingNavigationState === targetState) pendingNavigationState = null;
    });

    applyNavigationState(targetState);
    return navigation;
}

function setupNavigation() {
    setupSearchSuggestionTouchScrolling();
    setupScreenHeaderScrollForwarding();
    setupHorizontalDragScrolling();

    elements.navBtns.forEach(btn => {
        btn.addEventListener('click', () => {
            const section = btn.dataset.section;
            if (!section) return;
            navigateTo(section, null, true);
        });
    });

    const desktopMediaQuery = window.matchMedia?.(DESKTOP_MEDIA_QUERY);
    const syncSearchToggles = () => {
        syncSearchToggleFocusability(Boolean(desktopMediaQuery?.matches));
    };
    syncSearchToggles();
    if (typeof desktopMediaQuery?.addEventListener === 'function') {
        desktopMediaQuery.addEventListener('change', syncSearchToggles);
    } else {
        desktopMediaQuery?.addListener?.(syncSearchToggles);
    }
}

function syncSearchToggleFocusability(
    isDesktop,
    toggleButtons = [
        elements.librarySearchToggleBtn,
        elements.wishlistSearchToggleBtn,
        elements.discoverSearchToggleBtn
    ]
) {
    toggleButtons.forEach(button => {
        if (button) button.tabIndex = isDesktop ? -1 : 0;
    });
}

function setTabIndicatorPosition(indicator, left, width) {
    const safeWidth = Math.max(0, width);
    indicator.style.setProperty('--tab-indicator-x', `${left}px`);
    indicator.style.setProperty('--tab-indicator-width', `${safeWidth}px`);
    indicator.classList.add('is-positioned');
}

function positionTabIndicator(indicator, activeTab) {
    const style = window.getComputedStyle(activeTab);
    const paddingLeft = parseFloat(style.paddingLeft) || 0;
    const paddingRight = parseFloat(style.paddingRight) || 0;
    setTabIndicatorPosition(
        indicator,
        activeTab.offsetLeft + paddingLeft,
        activeTab.offsetWidth - paddingLeft - paddingRight
    );
}

function scrollActiveTabIntoView(section) {
    if (!section) return;

    const tabRow = section.querySelector('.tab-row:not(.hidden)');
    const activeTab = tabRow?.querySelector('.tab-btn.active:not(.hidden)');
    if (!tabRow || !activeTab) return;

    const visibleTabs = Array.from(tabRow.querySelectorAll('.tab-btn:not(.hidden)'));
    const style = window.getComputedStyle(tabRow);
    const paddingLeft = parseFloat(style.paddingLeft) || 0;
    const paddingRight = parseFloat(style.paddingRight) || 0;
    const tabStart = activeTab.offsetLeft;
    const tabEnd = tabStart + activeTab.offsetWidth;
    const visibleStart = tabRow.scrollLeft + paddingLeft;
    const visibleEnd = tabRow.scrollLeft + tabRow.clientWidth - paddingRight;
    let targetScrollLeft = tabRow.scrollLeft;

    if (activeTab === visibleTabs[0]) {
        targetScrollLeft = 0;
    } else if (tabStart < visibleStart) {
        targetScrollLeft = tabStart - paddingLeft;
    } else if (tabEnd > visibleEnd) {
        targetScrollLeft = tabEnd + paddingRight - tabRow.clientWidth;
    }

    targetScrollLeft = Math.max(0, targetScrollLeft);
    if (Math.abs(targetScrollLeft - tabRow.scrollLeft) < 1) return;

    if (typeof tabRow.scrollTo === 'function') {
        tabRow.scrollTo({
            left: targetScrollLeft,
            behavior: prefersReducedMotion() ? 'auto' : 'smooth'
        });
    } else {
        tabRow.scrollLeft = targetScrollLeft;
    }
}

function setupTabControls() {
    const sectionHeaders = document.querySelectorAll('.screen-header');

    sectionHeaders.forEach(header => {
        const tabs = header.querySelectorAll('.tab-btn');
        const indicator = header.querySelector('.tab-indicator');

        if (!tabs.length || !indicator) return;

        tabs.forEach(tab => {
            tab.addEventListener('click', () => {
                const tabName = tab.dataset.tab;
                navigateTo(state.currentSection, tabName, true);
            });

            if (tab.getAttribute('role') === 'tab') {
                tab.addEventListener('keydown', (event) => {
                    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;

                    event.preventDefault();
                    const enabledTabs = Array.from(tabs).filter(candidate => (
                        !candidate.disabled && !candidate.classList.contains('hidden')
                    ));
                    const currentIndex = enabledTabs.indexOf(tab);
                    let targetIndex = currentIndex;

                    if (event.key === 'Home') targetIndex = 0;
                    if (event.key === 'End') targetIndex = enabledTabs.length - 1;
                    if (event.key === 'ArrowLeft') {
                        targetIndex = (currentIndex - 1 + enabledTabs.length) % enabledTabs.length;
                    }
                    if (event.key === 'ArrowRight') {
                        targetIndex = (currentIndex + 1) % enabledTabs.length;
                    }

                    const targetTab = enabledTabs[targetIndex];
                    if (!targetTab) return;
                    targetTab.focus();
                    navigateTo(state.currentSection, targetTab.dataset.tab, true);
                });
            }
        });

        window.addEventListener('resize', () => {
            const activeTab = header.querySelector('.tab-btn.active');
            if (activeTab) positionTabIndicator(indicator, activeTab);
        });
    });
}

function getDefaultLibraryTab() {
    try {
        if (dbManager.hasPlayingGames()) {
            return 'playing';
        }
    } catch (err) {
        console.error('Failed to determine default Library tab:', err);
    }
    return 'backlog';
}

function refreshLibraryTabState() {
    let totalPlayingCount = 0;
    let totalHiddenCount = 0;
    let playingCount = 0;
    let backlogCount = 0;
    let beatenCount = 0;
    let hiddenCount = 0;

    try {
        const allGames = dbManager.getLibraryGamesWithPlaythroughStatus();
        allGames.forEach(game => {
            if (game.is_hidden === 1) {
                totalHiddenCount++;
            } else if (game.is_playing === 1) {
                totalPlayingCount++;
            }
        });

        const filteredGames = appFeatures.filterAndScoreGames(allGames, state.librarySearchQuery);
        filteredGames.forEach(game => {
            if (game.is_hidden === 1) {
                hiddenCount++;
                return;
            }
            if (game.is_playing === 1) playingCount++;
            if (game.has_playthroughs === 1) {
                beatenCount++;
            } else {
                backlogCount++;
            }
        });
    } catch (e) {
        console.error('Failed to refresh Library tab counts:', e);
    }

    updateTabCount('#section-library', 'playing', 'Playing', playingCount);
    updateTabCount('#section-library', 'backlog', 'Backlog', backlogCount);
    updateTabCount('#section-library', 'beaten', 'Beaten', beatenCount);
    updateTabCount('#section-library', 'hidden', 'Hidden', hiddenCount);

    const playingTabBtn = document.querySelector('.tab-btn[data-tab="playing"]');
    const hiddenTabBtn = document.querySelector('.tab-btn[data-tab="hidden"]');

    let activeTabName = state.currentTab.library;

    if (playingTabBtn) {
        if (totalPlayingCount > 0) {
            playingTabBtn.classList.remove('hidden');
        } else {
            playingTabBtn.classList.add('hidden');
            if (activeTabName === 'playing') {
                activeTabName = 'backlog';
            }
        }
    }

    if (hiddenTabBtn) {
        if (totalHiddenCount > 0) {
            hiddenTabBtn.classList.remove('hidden');
        } else {
            hiddenTabBtn.classList.add('hidden');
            if (activeTabName === 'hidden') {
                activeTabName = totalPlayingCount > 0 ? 'playing' : 'backlog';
            }
        }
    }

    if (activeTabName !== state.currentTab.library) {
        state.currentTab.library = activeTabName;
        const librarySection = document.getElementById('section-library');
        syncSectionTabSelection(librarySection, activeTabName);
        scrollActiveTabIntoView(librarySection);

        try {
            replaceRouterState({ tab: activeTabName });
        } catch (e) {
            console.error('Failed to update the Library route state:', e);
        }
    }

    refreshTabIndicators();
}

function updateTabCount(sectionSelector, tabKey, label, count) {
    const button = document.querySelector(
        `${sectionSelector} .tab-btn[data-tab="${tabKey}"]`
    );
    if (!button) return;

    const countText = String(count);
    const existingCount = button.querySelector('.chip-count');
    const existingLabel = button.firstChild?.nodeType === 3
        ? button.firstChild.textContent
        : null;
    if (existingCount && existingLabel === label) {
        if (existingCount.textContent !== countText) {
            existingCount.textContent = countText;
        }
        return;
    }

    const countElement = document.createElement('span');
    countElement.className = 'chip-count';
    countElement.textContent = countText;
    button.replaceChildren(document.createTextNode(label), countElement);
}

function renderSettingsTab() {
    const section = document.getElementById('section-settings');
    if (!section) return;

    const tab = state.currentTab.settings === 'about' ? 'about' : 'general';
    const panels = {
        general: document.getElementById('settings-general-panel'),
        about: document.getElementById('settings-about-panel')
    };
    const activePanel = panels[tab];
    if (!activePanel) return;

    Object.entries(panels).forEach(([panelTab, panel]) => {
        if (!panel) return;
        const isActive = panelTab === tab;
        panel.classList.toggle('hidden', !isActive);
        panel.setAttribute('aria-hidden', String(!isActive));
        panel.inert = !isActive;
    });

    appFeatures.scheduleSwipePreviewWarmup('settings');
}

function renderActiveSection({ animateTabChange = false, forceRender = false } = {}) {
    cancelScheduledSectionRender();
    appFeatures.clearInactiveSwipePreviews(state.currentSection);
    activateSectionShell();

    const renderKey = getSectionRenderKey(state.currentSection);
    const needsContentRender = forceRender ||
        renderKey === null ||
        renderedSectionKeys.get(state.currentSection) !== renderKey;
    if (needsContentRender) {
        if (state.currentSection === 'library') {
            appFeatures.renderLibraryGrid();
        } else if (state.currentSection === 'wishlist') {
            appFeatures.renderWishlistGrid();
        } else if (state.currentSection === 'discover') {
            if (state.discoverSearchQuery) {
                appFeatures.performDiscoverSearch();
            } else {
                appFeatures.loadDiscoverFeed();
            }
        } else if (state.currentSection === 'settings') {
            renderSettingsTab();
        }

        if (renderKey !== null) renderedSectionKeys.set(state.currentSection, renderKey);
    } else {
        appFeatures.scheduleSwipePreviewWarmup(state.currentSection);
    }

    refreshTabIndicators({ animate: animateTabChange });
}

function refreshTabIndicators({ animate = true } = {}) {
    if (scheduledTabIndicatorFrameId !== null) {
        cancelAnimationFrame(scheduledTabIndicatorFrameId);
    }

    scheduledTabIndicatorFrameId = requestAnimationFrame(() => {
        scheduledTabIndicatorFrameId = null;
        const activeSection = document.querySelector('.screen-section.active');
        if (!activeSection) return;

        const indicator = activeSection.querySelector('.tab-indicator');
        if (!indicator) return;

        const activeTab = activeSection.querySelector('.tab-btn.active');
        if (!activeTab) return;

        if (!animate) {
            indicator.classList.add('instant-position');
        }
        positionTabIndicator(indicator, activeTab);

        if (!animate) {
            void indicator.offsetWidth;
            indicator.classList.remove('instant-position');
        }
    });
}

export {
    BASE_ROUTE_LEVEL,
    DESKTOP_BREAKPOINT_PX,
    createNavigationQueue,
    getWishlistReleaseCacheMarker,
    getHeaderKeyboardScrollTarget,
    getHeaderWheelScrollDelta,
    normalizeRouterState,
    routerState,
    pushRouterState,
    historyTraversal,
    executeNavAction,
    safeHistoryBack,
    safeHistoryGo,
    applyNavigationState,
    navigateTo,
    setupNavigation,
    setupHorizontalDragScrolling,
    setupSearchSuggestionTouchScrolling,
    setupScreenHeaderScrollForwarding,
    setupTabControls,
    getDefaultLibraryTab,
    refreshLibraryTabState,
    updateTabCount,
    revealAndFocusDiscoverSearch,
    resetBeatenFilterScroll,
    resetSectionTabState,
    resolveNavigationTab,
    setTabIndicatorPosition,
    syncSectionTabSelection,
    syncSearchToggleFocusability,
    syncTopLevelNavigation,
    scrollActiveTabIntoView,
    renderActiveSection,
    refreshTabIndicators
};
