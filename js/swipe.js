import { dbManager, isIgdbUnavailableGame } from './database.js';
import {
    appFeatures,
    createMaterialSymbol,
    elements,
    hideSearchSuggestions,
    isIOSDevice,
    prefersReducedMotion,
    state
} from './core.js';

// The live pane stays authoritative; adjacent panes are inert render previews.
const SWIPE_DIRECTION_LOCK_PX = 8;
const SWIPE_VELOCITY_THRESHOLD = 0.45;
const SWIPE_TRANSITION_MS = 220;
const SWIPE_TRANSITION_FALLBACK_BUFFER_MS = 80;
const MAX_SWIPE_PREVIEW_CARDS = 30;
const SWIPE_EAGER_COVER_COUNT = 18;
const IOS_MAX_SWIPE_PREVIEW_CARDS = 12;
const IOS_SWIPE_EAGER_COVER_COUNT = 8;
const IOS_SWIPE_STAGE_OVERSCAN_PX = 96;
const SWIPE_SECTIONS = ['library', 'wishlist', 'discover', 'settings'];
const swipePreviewCache = new Map();
const swipeWarmupTasks = new Map();
const swipeWarmupGenerations = new Map();
const iosSwipeEmptyHitAreas = new Map();
let swipeNavigationReady = false;
let useIOSSwipePerformanceProfile = false;

function getSwipePreviewKey(sectionName, tab) {
    return `${sectionName}:${tab}`;
}

function getSwipeTabs(section) {
    const tabRow = section.querySelector('.tab-row');
    if (!tabRow || tabRow.classList.contains('hidden')) return [];

    return Array.from(tabRow.querySelectorAll('.tab-btn'))
        .filter(btn => !btn.classList.contains('hidden') && !btn.disabled)
        .map(btn => btn.dataset.tab)
        .filter(Boolean);
}

function cancelSwipeWarmup(sectionName) {
    const task = swipeWarmupTasks.get(sectionName);
    if (!task) return;

    if (task.type === 'idle' && window.cancelIdleCallback) {
        window.cancelIdleCallback(task.id);
    } else {
        clearTimeout(task.id);
    }
    swipeWarmupTasks.delete(sectionName);
}

function clearSwipePreviewCache(sectionName) {
    for (const key of swipePreviewCache.keys()) {
        if (key.startsWith(`${sectionName}:`)) swipePreviewCache.delete(key);
    }
}

function clearInactiveSwipePreviews(activeSectionName) {
    SWIPE_SECTIONS.forEach(sectionName => {
        if (sectionName === activeSectionName) return;
        cancelSwipeWarmup(sectionName);
        clearSwipePreviewCache(sectionName);
        swipeWarmupGenerations.set(
            sectionName,
            (swipeWarmupGenerations.get(sectionName) || 0) + 1
        );
    });
}

function queueSwipeWarmup(sectionName, callback) {
    if (window.requestIdleCallback) {
        const id = window.requestIdleCallback(callback, { timeout: 500 });
        swipeWarmupTasks.set(sectionName, { id, type: 'idle' });
    } else {
        const id = setTimeout(callback, 80);
        swipeWarmupTasks.set(sectionName, { id, type: 'timeout' });
    }
}

function getSwipeEmptyHitAreaBounds(
    viewportTop,
    contentBottom,
    visibleBottom,
    scrollTop = 0
) {
    const start = Math.max(viewportTop, contentBottom);
    const end = Math.max(start, visibleBottom);
    return {
        top: start - viewportTop + Math.max(0, scrollTop),
        height: end - start
    };
}

function updateIOSSwipeEmptyHitArea(sectionName) {
    const entry = iosSwipeEmptyHitAreas.get(sectionName);
    if (!entry) return;

    const { section, viewport, hitArea } = entry;
    const pane = section.querySelector('[data-tab-swipe-current]');
    const content = pane?.querySelector(
        '.games-grid-container, .settings-panel:not(.hidden)'
    );
    if (!content || state.currentSection !== sectionName) {
        hitArea.classList.add('hidden');
        return;
    }

    const viewportRect = viewport.getBoundingClientRect();
    const contentRect = content.getBoundingClientRect();
    const windowBottom = Number.isFinite(window.innerHeight)
        ? window.innerHeight
        : viewportRect.bottom;
    const visibleBottom = Math.min(viewportRect.bottom, windowBottom);
    const bounds = getSwipeEmptyHitAreaBounds(
        viewportRect.top,
        contentRect.bottom,
        visibleBottom,
        viewport.scrollTop
    );

    if (bounds.height < 1) {
        hitArea.classList.add('hidden');
        return;
    }

    hitArea.style.top = `${bounds.top}px`;
    hitArea.style.height = `${bounds.height}px`;
    hitArea.classList.remove('hidden');
}

function scheduleIOSSwipeEmptyHitArea(sectionName) {
    const entry = iosSwipeEmptyHitAreas.get(sectionName);
    if (!entry || entry.frameId !== null) return;

    entry.frameId = requestAnimationFrame(() => {
        entry.frameId = null;
        updateIOSSwipeEmptyHitArea(sectionName);
    });
}

function setupIOSSwipeEmptyHitArea(section, sectionName) {
    if (iosSwipeEmptyHitAreas.has(sectionName)) return;

    const viewport = section.querySelector('[data-tab-swipe-viewport]');
    const pane = section.querySelector('[data-tab-swipe-current]');
    if (!viewport || !pane) return;

    const hitArea = document.createElement('div');
    hitArea.className = 'tab-swipe-empty-hit-area hidden';
    hitArea.setAttribute('aria-hidden', 'true');
    viewport.appendChild(hitArea);

    const entry = { section, viewport, hitArea, frameId: null };
    iosSwipeEmptyHitAreas.set(sectionName, entry);

    if (globalThis.ResizeObserver) {
        entry.resizeObserver = new ResizeObserver(() => {
            scheduleIOSSwipeEmptyHitArea(sectionName);
        });
        entry.resizeObserver.observe(viewport);
        entry.resizeObserver.observe(pane);
    }

    window.addEventListener('resize', () => {
        scheduleIOSSwipeEmptyHitArea(sectionName);
    }, { passive: true });
    scheduleIOSSwipeEmptyHitArea(sectionName);
}

function scheduleSwipePreviewWarmup(sectionName) {
    if (!swipeNavigationReady) return;

    scheduleIOSSwipeEmptyHitArea(sectionName);

    cancelSwipeWarmup(sectionName);
    clearSwipePreviewCache(sectionName);

    const generation = (swipeWarmupGenerations.get(sectionName) || 0) + 1;
    swipeWarmupGenerations.set(sectionName, generation);

    const section = document.getElementById(`section-${sectionName}`);
    if (!section || state.currentSection !== sectionName) return;

    const tabs = getSwipeTabs(section);
    const currentTab = state.currentTab[sectionName];
    const currentIndex = tabs.indexOf(currentTab);
    if (currentIndex === -1) return;

    const adjacentTabs = [tabs[currentIndex - 1], tabs[currentIndex + 1]].filter(Boolean);
    const warmNext = () => {
        swipeWarmupTasks.delete(sectionName);
        if (
            swipeWarmupGenerations.get(sectionName) !== generation ||
            state.currentSection !== sectionName ||
            adjacentTabs.length === 0
        ) {
            return;
        }

        const tab = adjacentTabs.shift();
        swipePreviewCache.set(
            getSwipePreviewKey(sectionName, tab),
            createSwipePreviewPane(sectionName, tab)
        );

        if (adjacentTabs.length > 0) queueSwipeWarmup(sectionName, warmNext);
    };

    if (adjacentTabs.length > 0) queueSwipeWarmup(sectionName, warmNext);
}

function takeSwipePreview(sectionName, tab) {
    const key = getSwipePreviewKey(sectionName, tab);
    const cachedPane = swipePreviewCache.get(key);
    if (cachedPane) {
        swipePreviewCache.delete(key);
        return cachedPane;
    }
    return createSwipePreviewPane(sectionName, tab);
}

function cacheSwipePreview(sectionName, tab, pane) {
    if (!pane || !tab) return;
    pane.classList.remove('tab-swipe-pane-stage-source');
    pane.remove();
    swipePreviewCache.set(getSwipePreviewKey(sectionName, tab), pane);
}

function createSwipeEmptyState(text) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';

    const message = document.createElement('p');
    message.textContent = text;

    empty.append(createMaterialSymbol('sports_esports', 'empty-icon'), message);
    return empty;
}

function appendSwipeSkeletons(grid, count = 24) {
    const fragment = document.createDocumentFragment();
    for (let i = 0; i < count; i++) {
        const skeleton = document.createElement('div');
        skeleton.className = 'game-card skeleton-card';
        const wrapper = document.createElement('div');
        wrapper.className = 'card-img-wrapper skeleton-shimmer';
        skeleton.appendChild(wrapper);
        fragment.appendChild(skeleton);
    }
    grid.appendChild(fragment);
}

function getSwipeGameCardPresentation(game, {
    getBadge = () => null,
    isMetadataPending = () => false
} = {}) {
    const loading = Boolean(isMetadataPending(game));
    return {
        badge: loading || isIgdbUnavailableGame(game) ? null : getBadge(game),
        loading
    };
}

function appendSwipeGameGrid(pane, games, options = {}) {
    const container = document.createElement('div');
    container.className = 'games-grid-container';

    if (options.loading) {
        const loadingGrid = document.createElement('div');
        loadingGrid.className = 'games-grid';
        appendSwipeSkeletons(loadingGrid);
        container.appendChild(loadingGrid);
        pane.appendChild(container);
        return;
    }

    if (!games.length) {
        container.appendChild(createSwipeEmptyState(options.emptyText || 'No games here yet.'));
        pane.appendChild(container);
        return;
    }

    const previewCardLimit = useIOSSwipePerformanceProfile
        ? IOS_MAX_SWIPE_PREVIEW_CARDS
        : MAX_SWIPE_PREVIEW_CARDS;
    const eagerCoverCount = useIOSSwipePerformanceProfile
        ? IOS_SWIPE_EAGER_COVER_COUNT
        : SWIPE_EAGER_COVER_COUNT;
    const previewGames = games.slice(0, previewCardLimit);
    const isTruncated = previewGames.length < games.length;
    const grid = document.createElement('div');
    grid.className = 'games-grid';
    previewGames.forEach((game, index) => {
        const { badge, loading } = getSwipeGameCardPresentation(game, {
            getBadge: options.getBadge,
            isMetadataPending: options.isMetadataPending
        });
        const prepareCoverForSwipe = index < eagerCoverCount;
        grid.appendChild(appFeatures.createGameCard(game, badge, {
            interactive: false,
            loading,
            coverLoading: prepareCoverForSwipe ? 'eager' : 'lazy',
            prepareCoverForSwipe
        }));
    });
    container.appendChild(grid);

    if (options.showLoadMore && !isTruncated) {
        const loadMore = document.createElement('div');
        loadMore.className = 'tab-swipe-load-more';
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'btn btn-secondary';
        button.textContent = 'Load More';
        loadMore.appendChild(button);
        container.appendChild(loadMore);
    }

    pane.appendChild(container);
}

function getLibrarySwipePreviewData(tab) {
    let games = [];
    let filterModel = null;

    if (tab === 'playing') {
        games = dbManager.getLibraryGames('playing');
    } else if (tab === 'backlog') {
        games = dbManager.getLibraryGames('backlog');
    } else if (tab === 'beaten') {
        games = dbManager.getLibraryGames('beaten');

        const playthroughs = dbManager.getLibraryPlaythroughs();
        const filterAvailability = appFeatures.getBeatenFilterAvailability(playthroughs);
        const platformOrder = appFeatures.getBeatenPlatformOrder(playthroughs);
        let filteredGamesForChips = games;
        let activePlaythroughs = playthroughs;
        if (state.librarySearchQuery) {
            filteredGamesForChips = appFeatures.filterAndScoreGames(games, state.librarySearchQuery);
            const matchingIds = new Set(filteredGamesForChips.map(game => game.id));
            activePlaythroughs = playthroughs.filter(playthrough => matchingIds.has(playthrough.game_id));
        }

        const useActiveFilters = state.currentTab.library === 'beaten';
        const beatenFilterModel = appFeatures.getBeatenFilterModel(
            activePlaythroughs,
            useActiveFilters && filterAvailability.hasMultipleDateOptions
                ? state.beatenDateFilter
                : 'All',
            useActiveFilters && filterAvailability.hasMultiplePlatforms
                ? state.beatenPlatformFilter
                : 'All',
            platformOrder
        );
        const hasSearchMatches = !state.librarySearchQuery || filteredGamesForChips.length > 0;
        const showDateFilters = filterAvailability.hasMultipleDateOptions && hasSearchMatches;
        const showPlatformFilters = filterAvailability.hasMultiplePlatforms && hasSearchMatches;

        if (showDateFilters || showPlatformFilters) {
            filterModel = {
                ...beatenFilterModel,
                showDateFilters,
                showPlatformFilters
            };
        }

        if (
            beatenFilterModel.activeDate !== 'All' ||
            beatenFilterModel.activePlatform !== 'All'
        ) {
            games = appFeatures.filterAndSortBeatenGames(games, beatenFilterModel);
        }
    } else if (tab === 'hidden') {
        games = dbManager.getLibraryGames('hidden');
    }

    if (state.librarySearchQuery) {
        games = appFeatures.filterAndScoreGames(games, state.librarySearchQuery);
    }

    return { games, filterModel };
}

function appendSwipeFilterRows(pane, model) {
    if (!model) return;

    const filterRows = document.createElement('div');
    filterRows.className = 'beaten-filter-rows';

    const appendRow = (type, values, counts, activeValue, allLabel, sourceRow) => {
        const row = document.createElement('div');
        row.className = 'filter-row';
        row.dataset.playthroughFilter = type;
        row.dataset.swipeScrollLeft = String(sourceRow?.scrollLeft || 0);

        const appendChip = (label, count, active) => {
            const chip = document.createElement('button');
            chip.type = 'button';
            chip.className = `filter-chip${count === null ? ' filter-chip-all' : ''}${active ? ' active' : ''}`;
            chip.appendChild(document.createTextNode(count === null ? label : `${label} `));
            if (count !== null) {
                const countSpan = document.createElement('span');
                countSpan.className = 'chip-count';
                countSpan.textContent = count;
                chip.appendChild(countSpan);
            }
            row.appendChild(chip);
        };

        appendChip(allLabel, null, activeValue === 'All');
        values.forEach(value => {
            const count = counts.get(value) || 0;
            if (count === 0) return;
            appendChip(String(value), count, String(activeValue) === String(value));
        });
        filterRows.appendChild(row);
    };

    if (model.showDateFilters) {
        appendRow(
            'date',
            model.dateOptions,
            model.dateCounts,
            model.activeDate,
            'Anytime',
            elements.beatenFilters
        );
    }
    if (model.showPlatformFilters) {
        appendRow(
            'platform',
            model.platforms,
            model.platformCounts,
            model.activePlatform,
            'All Platforms',
            elements.beatenPlatformFilters
        );
    }
    pane.appendChild(filterRows);
}

function createLibrarySwipePreview(pane, tab) {
    const { games, filterModel } = getLibrarySwipePreviewData(tab);
    appendSwipeFilterRows(pane, filterModel);
    appendSwipeGameGrid(pane, games, {
        emptyText: state.librarySearchQuery
            ? 'No matching games in this section.'
            : 'No games here yet.',
        isMetadataPending: game => appFeatures.isGameMetadataPending?.(game),
        getBadge: game => {
            if (tab !== 'backlog' && tab !== 'playing') return null;
            if (game.id < 0) return null;
            if (!game.first_release_date) return 'TBD';
            if (game.first_release_date * 1000 <= Date.now()) return null;
            return new Date(game.first_release_date * 1000)
                .toLocaleDateString(undefined, { dateStyle: 'medium', timeZone: 'UTC' });
        }
    });
}

function createWishlistSwipePreview(pane, tab) {
    const nowSeconds = Math.floor(Date.now() / 1000);
    let games;
    if (tab === 'upcoming') {
        games = dbManager.getWishlistGames('upcoming', nowSeconds);
    } else {
        games = dbManager.getWishlistGames('released', nowSeconds);
    }

    if (state.wishlistSearchQuery) {
        games = appFeatures.filterAndScoreGames(games, state.wishlistSearchQuery);
    }

    appendSwipeGameGrid(pane, games, {
        emptyText: state.wishlistSearchQuery
            ? 'No matching games in this section.'
            : 'No games here yet.',
        isMetadataPending: game => appFeatures.isGameMetadataPending?.(game),
        getBadge: game => {
            if (tab !== 'upcoming') return null;
            if (!game.first_release_date) return 'TBD';
            return new Date(game.first_release_date * 1000)
                .toLocaleDateString(undefined, { dateStyle: 'medium', timeZone: 'UTC' });
        }
    });
}

function createDiscoverSwipePreview(pane, tab) {
    const cache = appFeatures.getDiscoverCache();
    const entry = cache?.[tab];
    const isFresh = appFeatures.isDiscoverCacheEntryFresh?.(entry) === true;

    if (!isFresh) {
        appendSwipeGameGrid(pane, [], { loading: true });
        return;
    }

    const trackedSections = new Map(
        dbManager.getTrackedGameSections()
            .map(game => [game.id, game.section])
    );
    appendSwipeGameGrid(pane, entry.games, {
        showLoadMore: entry.hasMore,
        getBadge: game => {
            const trackedSection = trackedSections.get(game.id);
            return trackedSection === 'library'
                ? 'IN LIBRARY'
                : (trackedSection === 'wishlist' ? 'ON WISHLIST' : null);
        }
    });
}

function createSettingsSwipePreview(pane, tab) {
    const sourcePanel = document.getElementById(`settings-${tab}-panel`);
    if (!sourcePanel) return;

    const previewPanel = sourcePanel.cloneNode(true);
    previewPanel.classList.remove('hidden');
    previewPanel.removeAttribute('id');
    previewPanel.removeAttribute('role');
    previewPanel.removeAttribute('aria-labelledby');
    previewPanel.removeAttribute('aria-hidden');
    previewPanel.removeAttribute('tabindex');
    previewPanel.querySelectorAll('[id]').forEach(element => element.removeAttribute('id'));

    const sourceControls = sourcePanel.querySelectorAll('input, select, textarea, button');
    const previewControls = previewPanel.querySelectorAll('input, select, textarea, button');
    sourceControls.forEach((sourceControl, index) => {
        const previewControl = previewControls[index];
        if (!previewControl) return;
        if ('checked' in sourceControl) previewControl.checked = sourceControl.checked;
        if ('value' in sourceControl) previewControl.value = sourceControl.value;
        previewControl.disabled = sourceControl.disabled;
    });

    pane.appendChild(previewPanel);
}

function createSwipePreviewPane(sectionName, tab) {
    const pane = document.createElement('div');
    pane.className = 'tab-swipe-pane tab-swipe-pane-preview';
    pane.dataset.swipePreviewTab = tab;
    pane.setAttribute('aria-hidden', 'true');
    pane.inert = true;

    if (sectionName === 'library') {
        createLibrarySwipePreview(pane, tab);
    } else if (sectionName === 'wishlist') {
        createWishlistSwipePreview(pane, tab);
    } else if (sectionName === 'discover') {
        createDiscoverSwipePreview(pane, tab);
    } else if (sectionName === 'settings') {
        createSettingsSwipePreview(pane, tab);
    }
    return pane;
}

function isSwipeStartBlocked(target, section) {
    if (!(target instanceof Element)) return true;
    const blockingControl = target.closest(
        '.tab-row, .filter-row, input, textarea, select, option, button, a, label, iframe, video, audio, ' +
        '[contenteditable]:not([contenteditable="false"]), [role="slider"], [role="spinbutton"], [data-swipe-ignore]'
    );
    const isSettingsSwipeTarget = section.id === 'section-settings' &&
        !target.closest('.tab-row') &&
        Boolean(target.closest(
            '.settings-panel button, .settings-panel a, .settings-panel .discover-platform-chip'
        ));

    if (blockingControl && !isSettingsSwipeTarget) {
        return true;
    }

    let node = target;
    while (node && node !== section) {
        const style = window.getComputedStyle(node);
        if (
            node.scrollWidth > node.clientWidth + 2 &&
            (style.overflowX === 'auto' || style.overflowX === 'scroll')
        ) {
            return true;
        }
        node = node.parentElement;
    }
    return false;
}

function getSwipeStageBounds(mainRect, viewportRect, headerRect, windowHeight) {
    const windowBottom = Number.isFinite(windowHeight)
        ? windowHeight
        : mainRect.bottom;
    const bottom = Math.min(mainRect.bottom, viewportRect.bottom, windowBottom);
    const headerBottom = headerRect?.bottom ?? viewportRect.top;
    const top = Math.min(
        bottom,
        Math.max(mainRect.top, viewportRect.top, headerBottom)
    );
    const left = Math.max(mainRect.left, viewportRect.left);
    const right = Math.max(left, Math.min(mainRect.right, viewportRect.right));

    return {
        top,
        right,
        bottom,
        left,
        width: right - left,
        height: bottom - top
    };
}

function isSwipeStageItemVisible(rect, bounds, overscan = IOS_SWIPE_STAGE_OVERSCAN_PX) {
    return rect.width > 0 &&
        rect.height > 0 &&
        rect.bottom >= bounds.top - overscan &&
        rect.top <= bounds.bottom + overscan;
}

function getElementsIncludingRoot(root, selector) {
    return [
        ...(root.matches(selector) ? [root] : []),
        ...root.querySelectorAll(selector)
    ];
}

function cloneSwipeStageItem(source) {
    const clone = source.cloneNode(true);
    getElementsIncludingRoot(clone, '[id]').forEach(element => {
        element.removeAttribute('id');
    });
    getElementsIncludingRoot(clone, '[tabindex]').forEach(element => {
        element.removeAttribute('tabindex');
    });

    const sourceControls = getElementsIncludingRoot(
        source,
        'input, select, textarea'
    );
    const cloneControls = getElementsIncludingRoot(
        clone,
        'input, select, textarea'
    );
    sourceControls.forEach((sourceControl, index) => {
        const cloneControl = cloneControls[index];
        if (!cloneControl) return;
        if ('checked' in sourceControl) cloneControl.checked = sourceControl.checked;
        if ('value' in sourceControl) cloneControl.value = sourceControl.value;
    });

    getElementsIncludingRoot(clone, 'img').forEach(image => {
        image.loading = 'eager';
        image.classList.remove('swipe-cover-image', 'swipe-cover-ready');
    });
    return clone;
}

function getSwipeStageSourceItems(sourcePane) {
    const settingsPanel = sourcePane.querySelector('.settings-panel:not(.hidden)');
    if (settingsPanel) return Array.from(settingsPanel.children);

    return Array.from(sourcePane.querySelectorAll(
        '.filter-row:not(.hidden), .game-card, .empty-state:not(.hidden), ' +
        '.error-state:not(.hidden), .tab-swipe-load-more:not(.hidden)'
    ));
}

function createIOSSwipeStagePane(gesture, sourcePane, offsetX, offsetY = 0) {
    const stage = gesture.iosStage;
    const pane = document.createElement('div');
    pane.className = 'tab-swipe-ios-stage-pane';
    pane.style.left = `${offsetX}px`;

    const sourcePaneRect = sourcePane.getBoundingClientRect();
    const sourceItems = getSwipeStageSourceItems(sourcePane);
    sourceItems.forEach(sourceItem => {
        const rect = sourceItem.getBoundingClientRect();
        const visualRect = {
            top: rect.top + offsetY,
            bottom: rect.bottom + offsetY,
            width: rect.width,
            height: rect.height
        };
        if (!isSwipeStageItemVisible(visualRect, stage.bounds)) return;

        const clone = cloneSwipeStageItem(sourceItem);
        clone.classList.add('tab-swipe-ios-stage-item');
        clone.style.left = `${rect.left - sourcePaneRect.left + stage.trackInset}px`;
        clone.style.top = `${visualRect.top - stage.bounds.top}px`;
        clone.style.width = `${rect.width}px`;
        clone.style.height = `${rect.height}px`;
        pane.appendChild(clone);

        const sourceFilterRows = getElementsIncludingRoot(
            sourceItem,
            '.filter-row'
        );
        const cloneFilterRows = getElementsIncludingRoot(clone, '.filter-row');
        sourceFilterRows.forEach((sourceRow, index) => {
            if (cloneFilterRows[index]) cloneFilterRows[index].scrollLeft = sourceRow.scrollLeft;
        });
    });
    return pane;
}

function createIOSSwipeStage(gesture) {
    const currentPane = gesture.section.querySelector('[data-tab-swipe-current]');
    const header = gesture.section.querySelector('.screen-header');
    if (!currentPane || !gesture.mainContent) return false;

    const viewportRect = gesture.viewport.getBoundingClientRect();
    const trackRect = gesture.track.getBoundingClientRect();
    const bounds = getSwipeStageBounds(
        gesture.mainContent.getBoundingClientRect(),
        viewportRect,
        header?.getBoundingClientRect(),
        window.innerHeight
    );
    if (bounds.width < 1 || bounds.height < 1) return false;

    const root = document.createElement('div');
    root.className = 'tab-swipe-ios-stage';
    root.setAttribute('aria-hidden', 'true');
    root.inert = true;
    root.style.top = `${bounds.top}px`;
    root.style.left = `${bounds.left}px`;
    root.style.width = `${bounds.width}px`;
    root.style.height = `${bounds.height}px`;

    const track = document.createElement('div');
    track.className = 'tab-swipe-ios-stage-track';
    root.appendChild(track);

    gesture.iosStage = {
        root,
        track,
        bounds,
        trackInset: trackRect.left - bounds.left,
        currentPane: null,
        targetPane: null
    };
    gesture.iosStage.currentPane = createIOSSwipeStagePane(gesture, currentPane, 0);
    track.appendChild(gesture.iosStage.currentPane);
    document.body.appendChild(root);
    gesture.section.classList.add('ios-tab-swipe-stage-rendering');
    return true;
}

function setIOSSwipeStageTarget(gesture) {
    if (!gesture.iosStage) return;

    gesture.iosStage.targetPane?.remove();
    gesture.iosStage.targetPane = null;
    if (!gesture.previewPane || !gesture.targetTab) return;

    const offsetX = gesture.direction * gesture.travel;
    gesture.iosStage.targetPane = createIOSSwipeStagePane(
        gesture,
        gesture.previewPane,
        offsetX,
        gesture.previewOffsetY
    );
    gesture.iosStage.track.appendChild(gesture.iosStage.targetPane);
}

function getSwipeRenderTrack(gesture) {
    return gesture.iosStage?.track || gesture.track;
}

function destroyIOSSwipeStage(gesture) {
    if (!gesture.iosStage) return;
    gesture.iosStage.root.remove();
    gesture.iosStage = null;
    gesture.section.classList.remove('ios-tab-swipe-stage-rendering');
}

function measureTabIndicator(button) {
    if (!button) return null;
    const style = window.getComputedStyle(button);
    const paddingLeft = parseFloat(style.paddingLeft) || 0;
    const paddingRight = parseFloat(style.paddingRight) || 0;
    return {
        left: button.offsetLeft + paddingLeft,
        width: button.offsetWidth - paddingLeft - paddingRight
    };
}

function syncSwipePreviewOffset(gesture) {
    const scrollTop = Math.max(0, gesture.scrollContainer?.scrollTop || 0);
    gesture.previewOffsetY = scrollTop;
    gesture.previewPane?.style.setProperty(
        '--tab-swipe-pane-offset-y',
        `${scrollTop}px`
    );
}

function startSwipeScrollSync(gesture) {
    syncSwipePreviewOffset(gesture);
    if (!gesture.scrollContainer) return;

    gesture.scrollSyncHandler = () => {
        if (gesture.scrollSyncFrameId !== null) return;
        gesture.scrollSyncFrameId = requestAnimationFrame(() => {
            gesture.scrollSyncFrameId = null;
            syncSwipePreviewOffset(gesture);
        });
    };
    gesture.scrollContainer.addEventListener('scroll', gesture.scrollSyncHandler, {
        passive: true
    });
}

function stopSwipeScrollSync(gesture) {
    syncSwipePreviewOffset(gesture);
    if (gesture.scrollContainer && gesture.scrollSyncHandler) {
        gesture.scrollContainer.removeEventListener('scroll', gesture.scrollSyncHandler);
    }
    if (gesture.scrollSyncFrameId !== null) {
        cancelAnimationFrame(gesture.scrollSyncFrameId);
        gesture.scrollSyncFrameId = null;
    }
    gesture.scrollSyncHandler = null;
}

function setSwipeTarget(gesture, direction) {
    if (gesture.direction === direction) return;

    if (gesture.iosStage) {
        gesture.iosStage.targetPane?.remove();
        gesture.iosStage.targetPane = null;
    }
    if (gesture.previewPane) {
        cacheSwipePreview(gesture.sectionName, gesture.targetTab, gesture.previewPane);
        gesture.previewPane = null;
    }

    gesture.direction = direction;
    gesture.targetTab = gesture.tabs[gesture.currentIndex + direction] || null;
    gesture.targetIndicator = null;
    gesture.gap = gesture.baseGap;
    gesture.travel = gesture.width + gesture.gap;

    if (!gesture.targetTab) {
        // At a tab boundary there is no target pane, so keep the live iOS grid visible.
        if (gesture.section.classList.contains('ios-tab-swipe-enabled')) {
            gesture.section.classList.remove('tab-swipe-dragging');
        } else {
            gesture.section.classList.add('tab-swipe-dragging');
        }
        destroyIOSSwipeStage(gesture);
        return;
    }

    gesture.section.classList.add('tab-swipe-dragging');
    const usesIOSStage = gesture.section.classList.contains('ios-tab-swipe-enabled') &&
        Boolean(gesture.iosStage || createIOSSwipeStage(gesture));
    if (!usesIOSStage && !gesture.scrollSyncHandler) startSwipeScrollSync(gesture);

    gesture.previewPane = takeSwipePreview(gesture.sectionName, gesture.targetTab);
    syncSwipePreviewOffset(gesture);
    const paneOffset = direction > 0
        ? `calc(100% + ${gesture.gap}px)`
        : `calc(-100% - ${gesture.gap}px)`;
    gesture.previewPane.style.setProperty('--tab-swipe-pane-offset', paneOffset);
    if (gesture.iosStage) {
        gesture.previewPane.classList.add('tab-swipe-pane-stage-source');
    }
    gesture.track.appendChild(gesture.previewPane);
    gesture.previewPane.querySelectorAll('.filter-row').forEach(previewFilterRow => {
        const scrollLeft = Number(previewFilterRow.dataset.swipeScrollLeft);
        if (Number.isFinite(scrollLeft)) previewFilterRow.scrollLeft = scrollLeft;
    });
    setIOSSwipeStageTarget(gesture);

    const targetButton = gesture.section.querySelector(
        `.tab-btn[data-tab="${gesture.targetTab}"]`
    );
    gesture.targetIndicator = measureTabIndicator(targetButton);
}

function updateSwipeIndicator(gesture, diffX, forceTarget = null) {
    if (!gesture.indicator || !gesture.currentIndicator) return;

    const target = forceTarget || gesture.targetIndicator || gesture.currentIndicator;
    const progress = forceTarget
        ? (forceTarget === gesture.currentIndicator ? 0 : 1)
        : (gesture.targetTab ? Math.min(Math.abs(diffX) / gesture.travel, 1) : 0);
    const left = gesture.currentIndicator.left +
        (target.left - gesture.currentIndicator.left) * progress;
    const width = gesture.currentIndicator.width +
        (target.width - gesture.currentIndicator.width) * progress;
    appFeatures.setTabIndicatorPosition(gesture.indicator, left, width);
}

function getSwipeDisplayOffset(diffX, travel, hasTarget, freezeAtEdge = false) {
    const boundedX = Math.max(-travel, Math.min(travel, diffX));
    if (hasTarget) return boundedX;
    return freezeAtEdge ? 0 : boundedX * 0.18;
}

function applySwipePosition(gesture, diffX) {
    const freezeAtEdge = !gesture.targetTab &&
        gesture.section.classList.contains('ios-tab-swipe-enabled');
    const displayX = getSwipeDisplayOffset(
        diffX,
        gesture.travel,
        Boolean(gesture.targetTab),
        freezeAtEdge
    );
    gesture.renderedX = displayX;
    getSwipeRenderTrack(gesture).style.transform = freezeAtEdge
        ? ''
        : `translate3d(${displayX}px, 0, 0)`;
    updateSwipeIndicator(gesture, displayX);
}

function waitForSwipeTransition(track) {
    if (prefersReducedMotion()) return Promise.resolve();

    return new Promise(resolve => {
        let settled = false;
        const finish = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timeoutId);
            track.removeEventListener('transitionend', onTransitionEnd);
            resolve();
        };
        const onTransitionEnd = event => {
            if (event.target === track && event.propertyName === 'transform') finish();
        };
        const timeoutId = setTimeout(
            finish,
            SWIPE_TRANSITION_MS + SWIPE_TRANSITION_FALLBACK_BUFFER_MS
        );
        track.addEventListener('transitionend', onTransitionEnd);
    });
}

function collectSwipePreviewCovers(pane) {
    const covers = new Map();
    pane?.querySelectorAll('.game-card[data-game-id]').forEach(card => {
        const image = card.querySelector('img.card-img');
        const source = image?.getAttribute('src');
        if (!image || !source) return;
        covers.set(appFeatures.getSwipeCoverReuseKey(card.dataset.gameId, source), image);
    });
    return covers;
}

async function settleSwipe(gesture, commit) {
    if (gesture.frameId !== null) {
        cancelAnimationFrame(gesture.frameId);
        gesture.frameId = null;
    }

    const sourceTabButton = gesture.section.querySelector('.tab-btn.active');
    const targetTabButton = gesture.targetTab
        ? gesture.section.querySelector(`.tab-btn[data-tab="${gesture.targetTab}"]`)
        : null;
    if (commit) {
        sourceTabButton?.classList.add('swipe-label-inactive');
        targetTabButton?.classList.add('swipe-label-active');
    }

    gesture.section.classList.remove('tab-swipe-dragging');
    gesture.section.classList.add('tab-swipe-settling');
    gesture.iosStage?.root.classList.add('is-settling');
    const finalX = commit ? -gesture.direction * gesture.travel : 0;
    const finalIndicator = commit ? gesture.targetIndicator : gesture.currentIndicator;
    const renderTrack = getSwipeRenderTrack(gesture);
    const needsTransition = Math.abs(finalX - gesture.renderedX) >= 0.5;

    const transitionPromise = new Promise(resolve => {
        requestAnimationFrame(() => {
            syncSwipePreviewOffset(gesture);
            renderTrack.style.transform = !needsTransition && !gesture.targetTab
                ? ''
                : `translate3d(${finalX}px, 0, 0)`;
            updateSwipeIndicator(gesture, finalX, finalIndicator);
            if (needsTransition) {
                waitForSwipeTransition(renderTrack).then(resolve);
            } else {
                resolve();
            }
        });
    });
    await transitionPromise;
    stopSwipeScrollSync(gesture);

    const routeStillMatchesGesture = state.currentSection === gesture.sectionName &&
        state.currentTab[gesture.sectionName] === gesture.sourceTab;
    const previewFilterScrollPositions = new Map(
        Array.from(gesture.previewPane?.querySelectorAll('[data-playthrough-filter]') || [])
            .map(row => [row.dataset.playthroughFilter, row.scrollLeft])
    );
    let navigationPromise = null;
    let navigationError = null;
    if (commit && gesture.targetTab && routeStillMatchesGesture) {
        state.swipeCoverReusePool = collectSwipePreviewCovers(gesture.previewPane);
        try {
            navigationPromise = appFeatures.navigateTo(gesture.sectionName, gesture.targetTab, true);
        } catch (error) {
            navigationError = error;
        } finally {
            state.swipeCoverReusePool = null;
        }
        if (!navigationError) {
            gesture.section.querySelectorAll(
                '[data-tab-swipe-current] [data-playthrough-filter]:not(.hidden)'
            ).forEach(liveFilterRow => {
                const scrollLeft = previewFilterScrollPositions.get(liveFilterRow.dataset.playthroughFilter);
                if (Number.isFinite(scrollLeft)) liveFilterRow.scrollLeft = scrollLeft;
            });
        }
    }

    gesture.section.classList.remove('tab-swipe-press-guard');
    gesture.section.classList.remove('tab-swipe-settling');
    gesture.track.style.transform = '';
    renderTrack.style.transform = '';

    if (!commit && gesture.previewPane) {
        cacheSwipePreview(gesture.sectionName, gesture.targetTab, gesture.previewPane);
    } else {
        gesture.previewPane?.remove();
    }
    gesture.previewPane = null;
    destroyIOSSwipeStage(gesture);
    sourceTabButton?.classList.remove('swipe-label-inactive');
    targetTabButton?.classList.remove('swipe-label-active');
    appFeatures.refreshTabIndicators();
    scheduleSwipePreviewWarmup(gesture.sectionName);
    if (navigationError) throw navigationError;
    // Reveal reused covers before waiting for history to avoid an empty frame.
    await navigationPromise;
}

function createSwipeGesture(section, sectionName, viewport, track, touch, tabs, currentIndex) {
    const currentTab = state.currentTab[sectionName];
    const now = Date.now();

    return {
        section,
        sectionName,
        viewport,
        track,
        tabs,
        currentIndex,
        sourceTab: currentTab,
        startX: touch.clientX,
        startY: touch.clientY,
        diffX: 0,
        velocityX: 0,
        lastSampleX: touch.clientX,
        lastSampleTime: now,
        status: 'pending',
        width: 0,
        baseGap: 0,
        gap: 0,
        travel: 0,
        direction: 0,
        targetTab: null,
        previewPane: null,
        indicator: section.querySelector('.tab-indicator'),
        currentIndicator: null,
        targetIndicator: null,
        iosStage: null,
        mainContent: null,
        scrollContainer: null,
        previewOffsetY: 0,
        scrollSyncHandler: null,
        scrollSyncFrameId: null,
        renderedX: 0,
        frameId: null
    };
}

function dismissFocusedSearch(section) {
    const focusedElement = document.activeElement;
    if (
        !focusedElement ||
        !section.contains(focusedElement) ||
        !focusedElement.matches('input[type="search"]')
    ) {
        return;
    }

    focusedElement.blur();
    const suggestions = focusedElement
        .closest('.search-bar-wrapper-relative')
        ?.querySelector('.search-suggestions-dropdown');
    hideSearchSuggestions(suggestions);
}

function beginSwipeDrag(gesture) {
    dismissFocusedSearch(gesture.section);
    gesture.status = 'dragging';
    gesture.section.classList.add('tab-swipe-press-guard');
    const viewportStyle = window.getComputedStyle(gesture.viewport);
    gesture.mainContent = gesture.section.closest('.main-content');
    gesture.scrollContainer = gesture.viewport;
    gesture.width = Math.max(1, gesture.track.getBoundingClientRect().width);
    gesture.baseGap = parseFloat(viewportStyle.getPropertyValue('--tab-swipe-gap')) || 0;
    gesture.gap = gesture.baseGap;
    gesture.travel = gesture.width + gesture.gap;
    gesture.currentIndicator = measureTabIndicator(
        gesture.section.querySelector('.tab-btn.active')
    );

    // Do not let an idle preview build compete with active touch frames.
    cancelSwipeWarmup(gesture.sectionName);
}

function updateSwipeVelocity(gesture, touch) {
    const now = Date.now();
    const elapsed = now - gesture.lastSampleTime;
    if (elapsed <= 0) return;

    const instantVelocity = (touch.clientX - gesture.lastSampleX) / elapsed;
    gesture.velocityX = gesture.velocityX * 0.65 + instantVelocity * 0.35;
    gesture.lastSampleX = touch.clientX;
    gesture.lastSampleTime = now;
}

function queueSwipeFrame(gesture) {
    if (gesture.frameId !== null) return;
    gesture.frameId = requestAnimationFrame(() => {
        gesture.frameId = null;
        applySwipePosition(gesture, gesture.diffX);
    });
}

function flushSwipeFrame(gesture) {
    if (gesture.frameId === null) return;
    cancelAnimationFrame(gesture.frameId);
    gesture.frameId = null;
    applySwipePosition(gesture, gesture.diffX);
}

function shouldCommitSwipe(gesture, cancelled) {
    if (Date.now() - gesture.lastSampleTime > 90) {
        gesture.velocityX = 0;
    }

    const expectedSign = gesture.direction === 1 ? -1 : 1;
    const distanceThreshold = Math.min(
        120,
        Math.max(64, gesture.width * 0.28)
    );
    const distanceCommit = Math.sign(gesture.diffX) === expectedSign &&
        Math.abs(gesture.diffX) >= distanceThreshold;
    const velocityCommit = Math.sign(gesture.velocityX) === expectedSign &&
        Math.abs(gesture.velocityX) >= SWIPE_VELOCITY_THRESHOLD &&
        Math.abs(gesture.diffX) >= 12;

    return !cancelled && Boolean(gesture.targetTab) &&
        (distanceCommit || velocityCommit);
}

function addSwipeListener(section, sectionName) {
    const viewport = section.querySelector('[data-tab-swipe-viewport]');
    const track = section.querySelector('[data-tab-swipe-track]');
    if (!viewport || !track) return;

    let gesture = null;
    let settling = false;

    section.addEventListener('touchstart', event => {
        if (settling || event.touches.length !== 1) return;
        if (elements.modalDetails && !elements.modalDetails.classList.contains('hidden')) return;
        if (isSwipeStartBlocked(event.target, section)) return;
        if (section.classList.contains('ios-tab-swipe-enabled')) {
            const insideEmptyHitArea = event.target.closest(
                '.tab-swipe-empty-hit-area'
            );
            const swipePane = event.target.closest('[data-tab-swipe-current]');
            const insideSwipeContent = event.target.closest(
                '.games-grid-container, .settings-panel'
            );
            const hasVisibleHorizontalControls = swipePane?.querySelector(
                '.filter-row:not(.hidden)'
            );
            if (
                !insideSwipeContent &&
                !insideEmptyHitArea &&
                (!swipePane || hasVisibleHorizontalControls)
            ) return;
        }

        const tabs = getSwipeTabs(section);
        const currentTab = state.currentTab[sectionName];
        const currentIndex = tabs.indexOf(currentTab);
        if (currentIndex === -1 || tabs.length < 2) return;

        const touch = event.touches[0];
        gesture = createSwipeGesture(
            section,
            sectionName,
            viewport,
            track,
            touch,
            tabs,
            currentIndex
        );
    }, { passive: true });

    section.addEventListener('touchmove', event => {
        if (!gesture) return;
        if (event.touches.length !== 1) {
            finishGesture(event, true);
            return;
        }

        const touch = event.touches[0];
        const diffX = touch.clientX - gesture.startX;
        const diffY = touch.clientY - gesture.startY;
        const absX = Math.abs(diffX);
        const absY = Math.abs(diffY);

        if (gesture.status === 'pending') {
            if (Math.max(absX, absY) < SWIPE_DIRECTION_LOCK_PX) return;
            if (absY >= absX / 1.2) {
                gesture = null;
                return;
            }

            beginSwipeDrag(gesture);
        }

        if (event.cancelable) event.preventDefault();
        updateSwipeVelocity(gesture, touch);

        gesture.diffX = diffX;
        if (diffX !== 0) setSwipeTarget(gesture, diffX < 0 ? 1 : -1);
        queueSwipeFrame(gesture);
    }, { passive: false });

    const finishGesture = (event, cancelled = false) => {
        if (!gesture) return;
        if (gesture.status !== 'dragging') {
            gesture = null;
            return;
        }

        if (event.cancelable) event.preventDefault();
        const settledGesture = gesture;
        gesture = null;

        flushSwipeFrame(settledGesture);
        const commit = shouldCommitSwipe(settledGesture, cancelled);

        settling = true;
        settleSwipe(settledGesture, commit).finally(() => {
            settling = false;
        });
    };

    section.addEventListener('touchend', event => finishGesture(event), { passive: false });
    section.addEventListener('touchcancel', event => finishGesture(event, true), { passive: false });
}

function setupSwipeNavigation(navigatorObject = globalThis.navigator) {
    const useIOSGestureContract = isIOSDevice(navigatorObject);
    useIOSSwipePerformanceProfile = useIOSGestureContract;

    SWIPE_SECTIONS.forEach(sectionName => {
        const section = document.getElementById(`section-${sectionName}`);
        if (!section) return;
        section.classList.toggle('ios-tab-swipe-enabled', useIOSGestureContract);
        if (useIOSGestureContract) setupIOSSwipeEmptyHitArea(section, sectionName);
        addSwipeListener(section, sectionName);
    });
    swipeNavigationReady = true;
    return true;
}

export {
    getSwipeGameCardPresentation,
    getSwipeDisplayOffset,
    getSwipeEmptyHitAreaBounds,
    getSwipeStageBounds,
    isSwipeStageItemVisible,
    isIOSDevice,
    isSwipeStartBlocked,
    clearInactiveSwipePreviews,
    scheduleSwipePreviewWarmup,
    settleSwipe,
    setupSwipeNavigation
};
