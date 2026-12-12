import {
    dbManager,
    MANUAL_GAME_TITLE_MAX_LENGTH
} from './database.js';
import { ENGAGEMENT_EVENTS, trackEngagementEvent } from './analytics.js';
import {
    appFeatures,
    elements,
    prefersReducedMotion,
    scrollScreenContentToTop,
    state,
    suppressGameCardHoverUntilPointerMoves,
    syncModalIsolation
} from './core.js';
import {
    appendRankedSearchPage,
    getGameServiceErrorMessage,
    getNextSearchPageState,
    IGDB_GAME_FIELDS,
    normalizeSearchText,
    queryIGDB,
    rankSearchResults
} from './igdb.js';

const DAY_SECONDS = 24 * 60 * 60;
const DISCOVER_TABS = ['hits', 'anticipated', 'popular'];
const DISCOVER_CACHE_TTL_MS = DAY_SECONDS * 1000;
const DISCOVER_RETRY_COOLDOWN_MS = 5 * 1000;
const IGDB_PAGE_SIZE = 50;
// IGDB game_status IDs: 0 Released, 5 Offline, 6 Cancelled, 7 Rumored, 8 Delisted.
const ANTICIPATED_EXCLUDED_GAME_STATUS_IDS = Object.freeze([0, 5, 6, 7, 8]);
const MANUAL_GAME_DIALOG_ANIMATION_MS = 200;
const discoverRetryCooldownTimers = new WeakMap();

let discoverRequestId = 0;
let manualGameDialogCloseTimer = null;
let manualGameDialogPreviouslyFocusedElement = null;
let manualGameDialogGeneration = 0;
let renderedDiscoverGridElement = null;
let renderedDiscoverGames = [];
let renderedDiscoverGridKey = null;
let volatileDiscoverCache = null;

function getDiscoverErrorMessage(
    error,
    isOnline = typeof navigator === 'undefined' || navigator.onLine !== false
) {
    return getGameServiceErrorMessage(error, 'discover', isOnline);
}

function resetDiscoverRetryCooldown(button, defaultLabel) {
    if (!button) return;

    const timer = discoverRetryCooldownTimers.get(button);
    if (timer) clearInterval(timer);
    discoverRetryCooldownTimers.delete(button);

    button.disabled = false;
    button.textContent = defaultLabel;
}

function startDiscoverRetryCooldown(button, defaultLabel) {
    if (!button) return;

    resetDiscoverRetryCooldown(button, defaultLabel);
    const cooldownEndsAt = Date.now() + DISCOVER_RETRY_COOLDOWN_MS;

    const updateCountdown = () => {
        const secondsRemaining = Math.ceil((cooldownEndsAt - Date.now()) / 1000);
        if (secondsRemaining <= 0) {
            resetDiscoverRetryCooldown(button, defaultLabel);
            return;
        }

        button.disabled = true;
        button.textContent = `Try Again in ${secondsRemaining}s`;
    };

    const timer = setInterval(updateCountdown, 250);
    discoverRetryCooldownTimers.set(button, timer);
    updateCountdown();
}

function updateManualGameAddButton() {
    if (!elements.manualGameTitle || !elements.btnAddManualGame) return;
    const title = elements.manualGameTitle.value.trim();
    elements.btnAddManualGame.disabled = title.length === 0 ||
        title.length > MANUAL_GAME_TITLE_MAX_LENGTH;
}

function finishClosingManualGameDialog() {
    if (manualGameDialogCloseTimer !== null) {
        clearTimeout(manualGameDialogCloseTimer);
        manualGameDialogCloseTimer = null;
    }

    elements.manualGameDialogBackdrop?.classList.add('hidden');
    elements.manualGameDialogBackdrop?.classList.remove('is-closing');
    syncModalIsolation();

    if (manualGameDialogPreviouslyFocusedElement) {
        try {
            manualGameDialogPreviouslyFocusedElement.focus();
        } catch (error) {
            console.error('Failed to restore focus after closing the manual game dialog:', error);
        }
    }
    manualGameDialogPreviouslyFocusedElement = null;
}

function closeManualGameDialog({ immediate = false } = {}) {
    if (!elements.manualGameDialogBackdrop) return;

    state.activeDialog = false;
    if (elements.manualGameDialogBackdrop.classList.contains('hidden')) {
        finishClosingManualGameDialog();
        return;
    }

    if (immediate || prefersReducedMotion()) {
        finishClosingManualGameDialog();
        return;
    }

    elements.manualGameDialogBackdrop.classList.add('is-closing');
    manualGameDialogCloseTimer = setTimeout(
        finishClosingManualGameDialog,
        MANUAL_GAME_DIALOG_ANIMATION_MS
    );
}

function focusManualGameTitle(input) {
    input.focus();
    const caretPosition = input.value.length;
    input.setSelectionRange(caretPosition, caretPosition);
}

function openManualGameDialog() {
    if (
        !elements.manualGameDialogBackdrop ||
        !elements.manualGameTitle ||
        !elements.btnAddManualGame
    ) {
        return;
    }

    if (manualGameDialogCloseTimer !== null) {
        clearTimeout(manualGameDialogCloseTimer);
        manualGameDialogCloseTimer = null;
    }

    manualGameDialogGeneration += 1;
    manualGameDialogPreviouslyFocusedElement = document.activeElement !== document.body
        ? document.activeElement
        : null;
    elements.manualGameTitle.value = String(state.displayedDiscoverSearchQuery || '')
        .trim()
        .slice(0, MANUAL_GAME_TITLE_MAX_LENGTH);
    updateManualGameAddButton();

    state.activeDialog = true;
    elements.manualGameDialogBackdrop.classList.remove('hidden', 'is-closing');
    syncModalIsolation();
    focusManualGameTitle(elements.manualGameTitle);
}

function setupManualGameDialog() {
    if (
        !elements.btnOpenManualGameDialog ||
        !elements.manualGameDialogBackdrop ||
        !elements.formAddManualGame ||
        !elements.manualGameTitle ||
        !elements.btnCancelManualGame
    ) {
        return;
    }

    elements.btnOpenManualGameDialog.addEventListener('click', openManualGameDialog);
    elements.manualGameTitle.addEventListener('input', updateManualGameAddButton);
    elements.btnCancelManualGame.addEventListener('click', () => closeManualGameDialog());
    let manualGameBackdropPressStarted = false;
    elements.manualGameDialogBackdrop.addEventListener('pointerdown', (event) => {
        manualGameBackdropPressStarted = event.target === elements.manualGameDialogBackdrop;
    });
    elements.manualGameDialogBackdrop.addEventListener('pointercancel', () => {
        manualGameBackdropPressStarted = false;
    });
    elements.manualGameDialogBackdrop.addEventListener('click', (event) => {
        const shouldClose = manualGameBackdropPressStarted &&
            event.target === elements.manualGameDialogBackdrop;
        manualGameBackdropPressStarted = false;
        if (shouldClose) {
            closeManualGameDialog();
        }
    });

    elements.formAddManualGame.addEventListener('submit', async event => {
        event.preventDefault();
        const title = elements.manualGameTitle.value.trim();
        if (!title || title.length > MANUAL_GAME_TITLE_MAX_LENGTH) {
            updateManualGameAddButton();
            return;
        }

        elements.btnAddManualGame.disabled = true;
        const submissionGeneration = manualGameDialogGeneration;
        try {
            const game = await dbManager.createManualGame(title);
            trackEngagementEvent(ENGAGEMENT_EVENTS.ADDED_TO_LIBRARY);
            appFeatures.trackBackupChange('added_games', 'add', game.id);

            const ownsOpenDialog = submissionGeneration === manualGameDialogGeneration &&
                state.activeDialog &&
                !elements.manualGameDialogBackdrop.classList.contains('hidden');
            if (ownsOpenDialog) {
                closeManualGameDialog({ immediate: true });
                appFeatures.openGameDetails(game.id);
            }
            appFeatures.renderLibraryGrid();
        } catch {
            if (submissionGeneration === manualGameDialogGeneration) {
                updateManualGameAddButton();
            }
        }
    });

    document.addEventListener('keydown', (event) => {
        if (
            elements.manualGameDialogBackdrop.classList.contains('hidden') ||
            elements.manualGameDialogBackdrop.classList.contains('is-closing')
        ) {
            return;
        }

        if (event.key === 'Escape') {
            event.preventDefault();
            closeManualGameDialog();
            return;
        }
        if (event.key !== 'Tab') return;

        const focusable = [
            elements.manualGameTitle,
            elements.btnCancelManualGame,
            elements.btnAddManualGame
        ].filter(element => element && !element.disabled);
        if (focusable.length === 0) {
            event.preventDefault();
            return;
        }

        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (event.shiftKey && (document.activeElement === first ||
            !elements.manualGameDialogBackdrop.contains(document.activeElement))) {
            last.focus();
            event.preventDefault();
        } else if (!event.shiftKey && (document.activeElement === last ||
            !elements.manualGameDialogBackdrop.contains(document.activeElement))) {
            first.focus();
            event.preventDefault();
        }
    });
}

function setupDiscoverSearch() {
    document.querySelectorAll('.search-bar-wrapper').forEach(wrapper => {
        wrapper.addEventListener('click', (e) => {
            if (!e.target.closest('input') && !e.target.closest('button')) {
                const input = wrapper.querySelector('input[type="search"]');
                if (input) {
                    input.focus();
                }
            }
        });
    });

    elements.discoverSearchInput.addEventListener('input', (e) => {
        const value = e.target.value.trim();
        state.discoverSearchQuery = value;
        elements.discoverSearchClearBtn?.classList.toggle('hidden', !value);
        updateDiscoverSearchButton();
    });

    elements.discoverSearchInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
            e.preventDefault();
            if (elements.discoverSearchBtn?.disabled) return;
            elements.discoverSearchInput.blur();
            if (state.discoverSearchQuery) {
                trackEngagementEvent(ENGAGEMENT_EVENTS.SEARCH_SUBMITTED);
            }
            performDiscoverSearch();
            scrollScreenContentToTop({ settle: true });
        }
    });

    if (elements.discoverSearchBtn) {
        elements.discoverSearchBtn.addEventListener('click', () => {
            elements.discoverSearchInput.blur();
            if (state.discoverSearchQuery) {
                trackEngagementEvent(ENGAGEMENT_EVENTS.SEARCH_SUBMITTED);
            }
            performDiscoverSearch();
            scrollScreenContentToTop({ settle: true });
        });
    }

    if (elements.discoverSearchClearBtn) {
        elements.discoverSearchClearBtn.addEventListener('click', () => {
            elements.discoverSearchInput.value = '';
            state.discoverSearchQuery = '';
            elements.discoverSearchClearBtn.classList.add('hidden');
            performDiscoverSearch();
            scrollScreenContentToTop({ settle: true });
        });
    }

    if (elements.discoverSearchToggleBtn && elements.discoverSearchBarContainer) {
        elements.discoverSearchToggleBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            const wasVisible = elements.discoverSearchBarContainer.classList.contains('mobile-visible');
            elements.discoverSearchBarContainer.classList.toggle('mobile-visible');
            const iconSpan = elements.discoverSearchToggleBtn.querySelector('.material-symbols-rounded');

            if (!wasVisible) {
                if (iconSpan) iconSpan.textContent = 'search_off';
                elements.discoverSearchToggleBtn.setAttribute('aria-label', 'Hide game search');
                elements.discoverSearchInput.focus();
            } else {
                if (iconSpan) iconSpan.textContent = 'search';
                elements.discoverSearchToggleBtn.setAttribute('aria-label', 'Show game search');
                elements.discoverSearchInput.blur();
                elements.discoverSearchInput.value = '';
                state.discoverSearchQuery = '';
                elements.discoverSearchClearBtn?.classList.add('hidden');
                updateDiscoverSearchButton();
                performDiscoverSearch();
                scrollScreenContentToTop({ settle: true });
            }
        });
    }

    elements.btnRetryDiscover.addEventListener('click', () => {
        elements.discoverError.classList.add('hidden');
        if (elements.discoverEmpty) elements.discoverEmpty.classList.add('hidden');
        if (state.discoverSearchQuery) {
            performDiscoverSearch();
        } else {
            loadDiscoverFeed();
        }
    });

    updateDiscoverSearchButton();
    setupManualGameDialog();
}

function updateDiscoverSearchButton() {
    if (!elements.discoverSearchBtn || !elements.discoverSearchInput) return;

    const inputQuery = normalizeSearchText(elements.discoverSearchInput.value);
    const displayedQuery = normalizeSearchText(state.displayedDiscoverSearchQuery);
    elements.discoverSearchBtn.disabled = inputQuery === displayedQuery;
}

function isDiscoverCacheEntryFresh(entry, now = Date.now()) {
    return Boolean(
        entry?.games?.length > 0 &&
        now - entry.lastFetched <= DISCOVER_CACHE_TTL_MS
    );
}

function updateDiscoverCacheTimestamp(entry, isMore, now = Date.now()) {
    if (!isMore) entry.lastFetched = now;
}

async function loadDiscoverFeed(isMore = false) {
    if (state.discoverSearchQuery) return;

    const tab = state.currentTab.discover;
    const cache = getOrInitializeDiscoverCache();
    const cacheEntry = cache[tab];
    let staleGames = null;
    let requestId;

    if (!isMore) {
        requestId = ++discoverRequestId;
        state.isLoadingMoreDiscover = false;
        const isExpired = Date.now() - cacheEntry.lastFetched > DISCOVER_CACHE_TTL_MS;
        const hasCachedGames = cacheEntry.games && cacheEntry.games.length > 0;

        if (hasCachedGames && !isExpired) {
            renderDiscoverGrid(cacheEntry.games);
            toggleDiscoverLoadMoreButton(cacheEntry.hasMore);
            return;
        }

        elements.discoverError.classList.add('hidden');
        if (elements.discoverEmpty) elements.discoverEmpty.classList.add('hidden');
        if (hasCachedGames) {
            staleGames = cacheEntry.games;
            renderDiscoverGrid(staleGames);
        } else {
            elements.discoverGrid.classList.add('hidden');
            elements.discoverLoading.classList.remove('hidden');
            appFeatures.scheduleSwipePreviewWarmup('discover');
        }
        toggleDiscoverLoadMoreButton(false);
    } else {
        if (state.isLoadingMoreDiscover || !cacheEntry.hasMore) return;
        requestId = ++discoverRequestId;
        state.isLoadingMoreDiscover = true;
        showDiscoverGridSkeletons(true);
        toggleDiscoverLoadMoreButton(false);
    }

    const currentCache = getOrInitializeDiscoverCache();
    const currentEntry = currentCache[tab];
    const requestOffset = isMore ? currentEntry.offset : 0;
    const nowSeconds = Math.floor(Date.now() / DISCOVER_CACHE_TTL_MS) * DAY_SECONDS;
    const platformFilter = appFeatures.getPlatformFilterQuery();
    let bodyQuery = '';

    if (tab === 'hits') {
        const sixMonthsAgo = nowSeconds - (180 * DAY_SECONDS);
        bodyQuery = `
            ${IGDB_GAME_FIELDS}
            where cover != null & first_release_date != null & first_release_date >= ${sixMonthsAgo} & first_release_date <= ${nowSeconds} & rating_count >= 3${platformFilter};
            sort rating_count desc;
            limit ${IGDB_PAGE_SIZE};
            offset ${requestOffset};
        `;
    } else if (tab === 'anticipated') {
        const excludedStatusIds = ANTICIPATED_EXCLUDED_GAME_STATUS_IDS.join(',');
        bodyQuery = `
            ${IGDB_GAME_FIELDS}
            where cover != null & (first_release_date = null | first_release_date >= ${nowSeconds}) & (game_status = null | game_status != (${excludedStatusIds})) & hypes >= 3${platformFilter};
            sort hypes desc;
            limit ${IGDB_PAGE_SIZE};
            offset ${requestOffset};
        `;
    } else if (tab === 'popular') {
        bodyQuery = `
            ${IGDB_GAME_FIELDS}
            where cover != null & first_release_date != null & rating_count >= 100${platformFilter};
            sort rating_count desc;
            limit ${IGDB_PAGE_SIZE};
            offset ${requestOffset};
        `;
    }

    try {
        const games = await queryIGDB(bodyQuery);
        if (requestId !== discoverRequestId) return;

        resetDiscoverRetryCooldown(
            isMore ? elements.btnDiscoverLoadMore : elements.btnRetryDiscover,
            isMore ? 'Load More' : 'Try Again'
        );

        const updatedCache = getOrInitializeDiscoverCache();
        const entry = updatedCache[tab];

        entry.hasMore = games.length >= IGDB_PAGE_SIZE;

        if (isMore) {
            entry.games = entry.games.concat(games);
            entry.offset += games.length;
            appendDiscoverGrid(games);
        } else {
            entry.games = games;
            entry.offset = games.length;
            renderDiscoverGrid(entry.games);
        }

        updateDiscoverCacheTimestamp(entry, isMore);

        saveDiscoverCache(updatedCache);
        toggleDiscoverLoadMoreButton(entry.hasMore);
    } catch (e) {
        if (requestId !== discoverRequestId) return;
        console.error(`Failed to load Discover feed (${tab}):`, e);
        if (!isMore) {
            elements.discoverErrorMsg.textContent = getDiscoverErrorMessage(e);
            elements.discoverError.classList.remove('hidden');
            if (elements.discoverEmpty) elements.discoverEmpty.classList.add('hidden');
            elements.discoverLoading.classList.add('hidden');
            if (staleGames) elements.discoverGrid.classList.remove('hidden');
            startDiscoverRetryCooldown(elements.btnRetryDiscover, 'Try Again');
        } else {
            toggleDiscoverLoadMoreButton(true);
            startDiscoverRetryCooldown(elements.btnDiscoverLoadMore, 'Load More');
        }
    } finally {
        if (requestId === discoverRequestId) {
            state.isLoadingMoreDiscover = false;
            showDiscoverGridSkeletons(false);
        }
    }
}

async function performDiscoverSearch(isMore = false) {
    if (!state.discoverSearchQuery) {
        state.displayedDiscoverSearchQuery = '';
        updateDiscoverSearchButton();
        document.getElementById('discover-tabs')?.classList.remove('hidden');
        appFeatures.refreshTabIndicators();
        loadDiscoverFeed(isMore);
        return;
    }

    const requestedSearchQuery = state.discoverSearchQuery;
    document.getElementById('discover-tabs')?.classList.add('hidden');

    if (!isMore) {
        elements.discoverSearchBtn.disabled = true;
        state.discoverSearchOffset = 0;
        state.hasMoreDiscoverSearchResults = true;
        state.isLoadingMoreDiscover = false;
        state.discoverSearchResults = [];
        elements.discoverError.classList.add('hidden');
        if (elements.discoverEmpty) elements.discoverEmpty.classList.add('hidden');
        elements.discoverGrid.classList.add('hidden');
        elements.discoverLoading.classList.remove('hidden');
        toggleDiscoverLoadMoreButton(false);
    } else {
        if (state.isLoadingMoreDiscover || !state.hasMoreDiscoverSearchResults) return;
        state.isLoadingMoreDiscover = true;
        showDiscoverGridSkeletons(true);
        toggleDiscoverLoadMoreButton(false);
    }

    const requestId = ++discoverRequestId;
    try {
        const safeSearchQuery = requestedSearchQuery
            .replace(/[";\\]/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();
        const bodyQuery = `
            ${IGDB_GAME_FIELDS}
            search "${safeSearchQuery}";
            limit ${IGDB_PAGE_SIZE};
            offset ${state.discoverSearchOffset};
        `;

        const sourceOffset = state.discoverSearchOffset;
        const games = (await queryIGDB(bodyQuery)).map((game, index) => ({
            ...game,
            search_rank: sourceOffset + index
        }));
        if (requestId !== discoverRequestId) return;

        resetDiscoverRetryCooldown(
            isMore ? elements.btnDiscoverLoadMore : elements.btnRetryDiscover,
            isMore ? 'Load More' : 'Try Again'
        );

        const pagination = getNextSearchPageState(
            sourceOffset,
            games.length,
            IGDB_PAGE_SIZE
        );
        state.hasMoreDiscoverSearchResults = pagination.hasMore;

        if (isMore) {
            const { results, appendedResults } = appendRankedSearchPage(
                state.discoverSearchResults,
                games,
                safeSearchQuery
            );
            state.discoverSearchResults = results;
            appendDiscoverGrid(appendedResults);
        } else {
            state.discoverSearchResults = rankSearchResults(games, safeSearchQuery);
            state.displayedDiscoverSearchQuery = requestedSearchQuery;
            renderDiscoverGrid(state.discoverSearchResults);
        }

        state.discoverSearchOffset = pagination.nextOffset;
        toggleDiscoverLoadMoreButton(state.hasMoreDiscoverSearchResults);
    } catch (e) {
        if (requestId !== discoverRequestId) return;
        console.error('Failed to search games:', e);
        if (!isMore) {
            elements.discoverErrorMsg.textContent = getDiscoverErrorMessage(e);
            elements.discoverError.classList.remove('hidden');
            if (elements.discoverEmpty) elements.discoverEmpty.classList.add('hidden');
            elements.discoverLoading.classList.add('hidden');
            startDiscoverRetryCooldown(elements.btnRetryDiscover, 'Try Again');
        } else {
            toggleDiscoverLoadMoreButton(true);
            startDiscoverRetryCooldown(elements.btnDiscoverLoadMore, 'Load More');
        }
    } finally {
        if (requestId === discoverRequestId) {
            state.isLoadingMoreDiscover = false;
            showDiscoverGridSkeletons(false);
            if (!isMore) updateDiscoverSearchButton();
        }
    }
}

function createDiscoverCard(game) {
    const trackedGame = dbManager.getTrackedGame(game.id);
    const badge = trackedGame
        ? (trackedGame.section === 'library' ? 'IN LIBRARY' : 'ON WISHLIST')
        : null;
    const card = appFeatures.createGameCard(game, badge);
    card.addEventListener('click', () => appFeatures.openGameDetails(game.id));
    return card;
}

function getDiscoverGridRenderKey(games) {
    return JSON.stringify(
        games.map(game => [
            game.id,
            game.title || '',
            game.cover_url || '',
            game.screenshot_url || '',
            game.is_playing === 1 ? 1 : 0,
            dbManager.getTrackedGame(game.id)?.section || ''
        ])
    );
}

function rememberRenderedDiscoverGames(games, renderKey = getDiscoverGridRenderKey(games)) {
    renderedDiscoverGridElement = elements.discoverGrid;
    renderedDiscoverGames = [...games];
    renderedDiscoverGridKey = renderKey;
}

function appendDiscoverCards(games) {
    const fragment = document.createDocumentFragment();
    games.forEach(game => fragment.appendChild(createDiscoverCard(game)));
    elements.discoverGrid.appendChild(fragment);
}

function renderDiscoverGrid(games) {
    elements.discoverLoading.classList.add('hidden');
    showDiscoverGridSkeletons(false);
    const focusedCard = document.activeElement?.closest?.('.game-card');
    const focusedGameId = focusedCard?.parentElement === elements.discoverGrid
        ? focusedCard.dataset.gameId
        : null;
    const renderKey = getDiscoverGridRenderKey(games);
    const canReuseRenderedCards = renderedDiscoverGridElement === elements.discoverGrid &&
        renderedDiscoverGridKey === renderKey;
    const hasNoSearchResults = games.length === 0 &&
        Boolean(String(state.displayedDiscoverSearchQuery || '').trim());
    elements.btnOpenManualGameDialog?.classList.toggle('hidden', !hasNoSearchResults);

    if (games.length === 0) {
        if (!canReuseRenderedCards) elements.discoverGrid.replaceChildren();
        rememberRenderedDiscoverGames(games, renderKey);
        elements.discoverGrid.classList.add('hidden');
        if (elements.discoverError) elements.discoverError.classList.add('hidden');
        if (elements.discoverEmpty) elements.discoverEmpty.classList.remove('hidden');
        appFeatures.scheduleSwipePreviewWarmup('discover');
        return;
    }

    if (elements.discoverError) elements.discoverError.classList.add('hidden');
    if (elements.discoverEmpty) elements.discoverEmpty.classList.add('hidden');
    elements.discoverGrid.classList.remove('hidden');

    if (!canReuseRenderedCards) {
        suppressGameCardHoverUntilPointerMoves(elements.discoverGrid);
        elements.discoverGrid.replaceChildren();
        appendDiscoverCards(games);
        rememberRenderedDiscoverGames(games, renderKey);
        if (focusedGameId !== null) {
            Array.from(elements.discoverGrid.children).find(card => (
                card.dataset.gameId === focusedGameId
            ))?.focus({ preventScroll: true });
        }
    }

    appFeatures.scheduleSwipePreviewWarmup('discover');
}

function appendDiscoverGrid(games) {
    if (!games || games.length === 0) return;
    appendDiscoverCards(games);
    const existingGames = renderedDiscoverGridElement === elements.discoverGrid
        ? renderedDiscoverGames
        : [];
    rememberRenderedDiscoverGames(existingGames.concat(games));
}

function showDiscoverGridSkeletons(show) {
    if (!elements.discoverGrid) return;
    if (show) {
        const fragment = document.createDocumentFragment();
        for (let i = 0; i < IGDB_PAGE_SIZE; i++) {
            const skeleton = document.createElement('div');
            skeleton.className = 'game-card skeleton-card';
            const wrapper = document.createElement('div');
            wrapper.className = 'card-img-wrapper skeleton-shimmer';
            skeleton.appendChild(wrapper);
            fragment.appendChild(skeleton);
        }
        elements.discoverGrid.appendChild(fragment);
    } else {
        const skeletons = elements.discoverGrid.querySelectorAll('.skeleton-card');
        skeletons.forEach(s => s.remove());
    }
}

function getDiscoverCache() {
    try {
        const raw = volatileDiscoverCache ?? localStorage.getItem('discover_cache');
        if (!raw) return null;
        const cache = JSON.parse(raw);
        const hasExpectedShape = Array.isArray(cache?.platforms) &&
            DISCOVER_TABS.every(tab => (
                cache[tab] &&
                Array.isArray(cache[tab].games) &&
                Number.isFinite(cache[tab].offset) &&
                typeof cache[tab].hasMore === 'boolean' &&
                Number.isFinite(cache[tab].lastFetched)
            ));
        if (!hasExpectedShape) {
            clearDiscoverCache();
            return null;
        }

        const currentPlatforms = appFeatures.loadDiscoverPlatformsSetting();
        const match = currentPlatforms.length === cache.platforms.length &&
            currentPlatforms.every(p => cache.platforms.includes(p));

        if (!match) {
            clearDiscoverCache();
            return null;
        }
        return cache;
    } catch {
        return null;
    }
}

function saveDiscoverCache(cache) {
    const serializedCache = JSON.stringify(cache);
    try {
        localStorage.setItem('discover_cache', serializedCache);
        volatileDiscoverCache = null;
    } catch {
        volatileDiscoverCache = serializedCache;
    }
}

function clearDiscoverCache() {
    volatileDiscoverCache = null;
    try {
        localStorage.removeItem('discover_cache');
    } catch {}
}

function getOrInitializeDiscoverCache() {
    let cache = getDiscoverCache();
    if (!cache) {
        const currentPlatforms = appFeatures.loadDiscoverPlatformsSetting();
        cache = {
            platforms: currentPlatforms,
            hits: { games: [], offset: 0, hasMore: true, lastFetched: 0 },
            anticipated: { games: [], offset: 0, hasMore: true, lastFetched: 0 },
            popular: { games: [], offset: 0, hasMore: true, lastFetched: 0 }
        };
        saveDiscoverCache(cache);
    }
    return cache;
}

function toggleDiscoverLoadMoreButton(show) {
    elements.discoverLoadMoreContainer?.classList.toggle('hidden', !show);
}

function setupDiscoverLoadMore() {
    if (elements.btnDiscoverLoadMore) {
        elements.btnDiscoverLoadMore.addEventListener('click', () => {
            if (state.discoverSearchQuery) {
                performDiscoverSearch(true);
            } else {
                loadDiscoverFeed(true);
            }
        });
    }
}

export {
    focusManualGameTitle,
    getDiscoverErrorMessage,
    openManualGameDialog,
    setupDiscoverSearch,
    updateDiscoverSearchButton,
    loadDiscoverFeed,
    performDiscoverSearch,
    renderDiscoverGrid,
    getDiscoverCache,
    saveDiscoverCache,
    setupDiscoverLoadMore,
    isDiscoverCacheEntryFresh,
    updateDiscoverCacheTimestamp
};
