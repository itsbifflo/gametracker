import {
    comparePlaythroughDatesDescending,
    compareTitles,
    dbManager,
    getGameDisplayTitle,
    hasKnownPlaythroughDate,
    isIgdbUnavailableGame
} from './database.js';
import {
    appFeatures,
    createMaterialSymbol,
    elements,
    keepShimmerUntilImageSettles,
    MANUAL_METADATA_REFRESH_STORAGE_KEY,
    parseJsonArray,
    PLAYTHROUGH_PLATFORMS,
    state,
    suppressGameCardHoverUntilPointerMoves
} from './core.js';
import {
    GAME_DETAILS_BATCH_SIZE,
    IGDB_GAME_FIELDS,
    MANUAL_METADATA_REFRESH_COOLDOWN_MS,
    queryIGDB,
    refreshCachedDlcDetails
} from './igdb.js';

const DAY_SECONDS = 24 * 60 * 60;
const bannerPreloadRequests = new Map();
const preloadedBannerUrls = new Set();
const CONTINUOUS_OPEN_METADATA_CHECK_INTERVAL_MS = 3 * DAY_SECONDS * 1000;
const CONTINUOUS_OPEN_METADATA_FAILURE_RETRY_MS = 12 * 60 * 60 * 1000;
const NEWLY_TRACKED_GAME_CACHE_MAX_AGE_SECONDS = 6 * 60 * 60;
const NO_DATE_FILTER_VALUE = 'No Date';
const failedGameCoverRetries = new WeakMap();
const filterChipContainerStates = new WeakMap();
let lastTrackedMediaSignature = null;
let latestTrackedMediaSyncRequest = 0;
let continuousOpenMetadataRefreshIsSetup = false;
let continuousOpenMetadataRefreshCheck = null;
let manualMetadataRefreshCooldownTimer = null;

function applyManualMetadataRefreshCooldown(btn, btnText, refreshedAt) {
    if (manualMetadataRefreshCooldownTimer) {
        clearTimeout(manualMetadataRefreshCooldownTimer);
        manualMetadataRefreshCooldownTimer = null;
    }

    const refreshedAtMs = Number(refreshedAt);
    const remainingMs = refreshedAtMs + MANUAL_METADATA_REFRESH_COOLDOWN_MS - Date.now();

    if (!Number.isFinite(refreshedAtMs) || refreshedAtMs <= 0 || remainingMs <= 0) {
        btn.disabled = false;
        if (btnText?.textContent === 'Recently Refreshed') {
            btnText.textContent = 'Refresh Game Data';
        }
        return;
    }

    btn.disabled = true;
    if (btnText) btnText.textContent = 'Recently Refreshed';

    manualMetadataRefreshCooldownTimer = setTimeout(() => {
        btn.disabled = false;
        if (btnText) btnText.textContent = 'Refresh Game Data';
        manualMetadataRefreshCooldownTimer = null;
    }, remainingMs);
}

function getTrackedGamesDueForMetadataRefresh(trackedGames, force, nowSeconds) {
    const igdbGames = trackedGames.filter(game => Number(game.id) > 0);
    if (force) return igdbGames;

    return igdbGames.filter(game => {
        if (!game.last_metadata_refresh) return true;

        const timeSinceLastMetadataRefresh = nowSeconds - game.last_metadata_refresh;
        const hasUnknownReleaseDate = !game.first_release_date;
        const isUnreleased = game.first_release_date && game.first_release_date > nowSeconds;
        const isRecentlyReleased = game.first_release_date &&
            nowSeconds - game.first_release_date < 30 * DAY_SECONDS;
        const refreshInterval = hasUnknownReleaseDate || isUnreleased || isRecentlyReleased
            ? 3 * DAY_SECONDS
            : 30 * DAY_SECONDS;

        return timeSinceLastMetadataRefresh >= refreshInterval;
    });
}

function showTemporaryMetadataRefreshMessage(btnText, message) {
    if (!btnText) return;
    btnText.textContent = message;
    setTimeout(() => {
        btnText.textContent = 'Refresh Game Data';
    }, 2000);
}

async function refreshGameMetadataBatch(batch, nowSeconds, {
    queryGames = queryIGDB,
    maxCacheAgeSeconds = null,
    markUnavailable = (id, refreshedAt) => (
        dbManager.markTrackedGameIgdbUnavailable(id, refreshedAt)
    ),
    updateMetadata = (game, refreshedAt) => (
        dbManager.updateTrackedGameMetadata(game, refreshedAt)
    )
} = {}) {
    const idsStr = batch.map(game => game.id).join(',');
    const bodyQuery = `
        ${IGDB_GAME_FIELDS}
        where id = (${idsStr});
        limit ${GAME_DETAILS_BATCH_SIZE};
    `;
    const queryOptions = Number.isSafeInteger(maxCacheAgeSeconds)
        ? { maxCacheAgeSeconds }
        : { revalidateCache: true };
    const updatedGames = await queryGames(bodyQuery, queryOptions);

    try {
        const updatedIds = new Set(updatedGames.map(game => Number(game.id)));
        const writes = [];
        batch.forEach(game => {
            if (!updatedIds.has(Number(game.id))) {
                writes.push(markUnavailable(game.id, nowSeconds));
            }
        });

        updatedGames.forEach(game => {
            writes.push(updateMetadata(game, nowSeconds));
        });
        await Promise.all(writes);
        return updatedGames;
    } catch (error) {
        console.error('Failed to apply refreshed game data:', error);
        throw error;
    }
}

async function refreshNewlyTrackedGameMetadata(gameId) {
    const numericId = Number(gameId);
    const trackedGame = dbManager.getTrackedGame(numericId);
    if (!trackedGame || numericId <= 0) return;

    try {
        await refreshGameMetadataBatch(
            [trackedGame],
            Math.floor(Date.now() / 1000),
            { maxCacheAgeSeconds: NEWLY_TRACKED_GAME_CACHE_MAX_AGE_SECONDS }
        );
        if (!dbManager.hasTrackedGame(numericId)) return;

        refreshTrackedGameGridAfterMetadataRefresh();
        if (state.activeGameDetails?.id === numericId) {
            await appFeatures.refreshOpenGameDetails?.(numericId);
        }
    } catch (error) {
        console.warn(`Failed to refresh newly tracked game ${numericId}:`, error);
    } finally {
        appFeatures.syncTrackedMediaCache?.();
    }
}

function refreshTrackedGameGridAfterMetadataRefresh() {
    if (state.currentSection === 'library') {
        appFeatures.renderLibraryGrid();
    } else if (state.currentSection === 'wishlist') {
        appFeatures.renderWishlistGrid();
    }
}

async function refreshActiveDetailsAfterMetadataRefresh(updatedGames, {
    activeGame = state.activeGameDetails,
    openDetails = gameId => appFeatures.refreshOpenGameDetails?.(gameId)
} = {}) {
    const activeGameId = Number(activeGame?.id);
    if (
        !Number.isSafeInteger(activeGameId) ||
        !(updatedGames || []).some(game => Number(game?.id) === activeGameId)
    ) {
        return false;
    }

    await openDetails(activeGameId);
    return true;
}

function getTrackedDetailsRefreshCandidates(batch, updatedGames, {
    getTrackedGame = id => dbManager.getTrackedGame(id)
} = {}) {
    const candidates = [...(updatedGames || [])];
    const updatedIds = new Set(candidates.map(game => Number(game?.id)));

    for (const game of batch || []) {
        const gameId = Number(game?.id);
        if (updatedIds.has(gameId)) continue;

        const trackedGame = getTrackedGame(gameId);
        if (isIgdbUnavailableGame(trackedGame)) candidates.push(trackedGame);
    }

    return candidates;
}

function finishManualMetadataRefresh(btn, btnText, btnIcon) {
    const refreshedAt = Date.now();
    try {
        localStorage.setItem(MANUAL_METADATA_REFRESH_STORAGE_KEY, refreshedAt.toString());
    } catch {}
    btnIcon.classList.remove('spin-animation');
    btnText.textContent = 'Refresh Complete';
    setTimeout(() => {
        applyManualMetadataRefreshCooldown(btn, btnText, refreshedAt);
    }, 2000);
}

function failManualMetadataRefresh(btn, btnText, btnIcon) {
    btnIcon.classList.remove('spin-animation');
    btnText.textContent = 'Refresh Failed';
    setTimeout(() => {
        btn.disabled = false;
        btnText.textContent = 'Refresh Game Data';
    }, 3000);
}

async function performTrackedGameMetadataRefresh(force = false) {
    const btn = document.getElementById('btn-refresh-game-data');
    const btnText = document.getElementById('refresh-game-data-btn-text');
    const btnIcon = btn ? btn.querySelector('.material-symbols-rounded') : null;

    try {
        const trackedGames = dbManager.getAllTrackedGames();
        if (trackedGames.length === 0) {
            if (force) showTemporaryMetadataRefreshMessage(btnText, 'Nothing to Refresh');
            return true;
        }

        const nowSeconds = Math.floor(Date.now() / 1000);
        const gamesToRefresh = getTrackedGamesDueForMetadataRefresh(
            trackedGames,
            force,
            nowSeconds
        );
        if (gamesToRefresh.length === 0) {
            if (force) showTemporaryMetadataRefreshMessage(btnText, 'Nothing to Refresh');
            return true;
        }

        if (force && btn && btnText && btnIcon) {
            btn.disabled = true;
            btnIcon.classList.add('spin-animation');
            btnText.textContent = 'Refreshing...';
        }

        let gridRefreshedAfterLastBatch = false;
        const refreshedGames = [];
        for (let i = 0; i < gamesToRefresh.length; i += GAME_DETAILS_BATCH_SIZE) {
            const batch = gamesToRefresh.slice(i, i + GAME_DETAILS_BATCH_SIZE);
            const updatedGames = await refreshGameMetadataBatch(batch, nowSeconds);
            refreshedGames.push(...updatedGames);

            try {
                const detailsRefreshCandidates = getTrackedDetailsRefreshCandidates(
                    batch,
                    updatedGames
                );
                await refreshActiveDetailsAfterMetadataRefresh(detailsRefreshCandidates);
            } catch (error) {
                console.warn('Failed to refresh open game details:', error);
            }

            gridRefreshedAfterLastBatch = batch.some(game => (
                appFeatures.isGameMetadataPending?.(game)
            ));
            if (gridRefreshedAfterLastBatch) {
                refreshTrackedGameGridAfterMetadataRefresh();
            }
        }

        if (!gridRefreshedAfterLastBatch) refreshTrackedGameGridAfterMetadataRefresh();

        if (force) await refreshCachedDlcDetails(refreshedGames);

        if (force && btn && btnText && btnIcon) {
            finishManualMetadataRefresh(btn, btnText, btnIcon);
        }
        return true;
    } catch (error) {
        console.warn('Failed to refresh game data:', error);
        if (force && btn && btnText && btnIcon) {
            failManualMetadataRefresh(btn, btnText, btnIcon);
        }
        return false;
    } finally {
        appFeatures.syncTrackedMediaCache?.();
    }
}

function createTrackedGameMetadataRefreshCoordinator(runRefresh) {
    let activePromise = null;
    let queuedPromise = null;
    let queuedForce = false;

    function start(force) {
        let operation;
        try {
            operation = Promise.resolve(runRefresh(force));
        } catch (error) {
            operation = Promise.reject(error);
        }

        const trackedPromise = operation.finally(() => {
            if (activePromise === trackedPromise) {
                activePromise = null;
            }
        });
        activePromise = trackedPromise;
        return trackedPromise;
    }

    function queue(force) {
        queuedForce = queuedForce || force;
        if (queuedPromise) return queuedPromise;

        const currentPromise = activePromise;
        const scheduledPromise = currentPromise
            .catch(() => {})
            .then(() => {
                const forceQueuedRefresh = queuedForce;
                if (queuedPromise === scheduledPromise) {
                    queuedPromise = null;
                    queuedForce = false;
                }
                return start(forceQueuedRefresh);
            });
        queuedPromise = scheduledPromise;
        return scheduledPromise;
    }

    return function coordinateTrackedGameMetadataRefresh(
        force = false,
        { queueAfterActive = false } = {}
    ) {
        if (!activePromise) return start(force);
        if (!force && !queueAfterActive) return activePromise;
        return queue(force);
    };
}

const coordinateTrackedGameMetadataRefresh = createTrackedGameMetadataRefreshCoordinator(
    performTrackedGameMetadataRefresh
);

function refreshTrackedGameMetadata(force = false, options = {}) {
    return coordinateTrackedGameMetadataRefresh(force, options);
}

function createContinuousOpenMetadataRefreshCheck({
    now = () => Date.now(),
    isVisible = () => document.visibilityState !== 'hidden',
    isOnline = () => typeof navigator === 'undefined' || navigator.onLine !== false,
    refreshGameMetadata = () => appFeatures.refreshTrackedGameMetadata?.(),
    scheduleRetry = (callback, delay) => window.setTimeout(callback, delay),
    cancelRetry = timer => window.clearTimeout(timer)
} = {}) {
    let nextCheckAt = now() + CONTINUOUS_OPEN_METADATA_CHECK_INTERVAL_MS;
    let retryTimer = null;

    const scheduleFailureRetry = () => {
        const retryAt = now() + CONTINUOUS_OPEN_METADATA_FAILURE_RETRY_MS;
        nextCheckAt = Math.min(nextCheckAt, retryAt);
        if (retryTimer !== null) return;

        retryTimer = scheduleRetry(() => {
            retryTimer = null;
            checkForDueMetadataRefresh();
        }, CONTINUOUS_OPEN_METADATA_FAILURE_RETRY_MS);
    };

    function checkForDueMetadataRefresh({ immediate = false } = {}) {
        const currentTime = now();
        if (
            (!immediate && !isVisible()) ||
            !isOnline() ||
            (!immediate && currentTime < nextCheckAt)
        ) {
            return false;
        }

        nextCheckAt = currentTime + CONTINUOUS_OPEN_METADATA_CHECK_INTERVAL_MS;
        if (retryTimer !== null) {
            cancelRetry(retryTimer);
            retryTimer = null;
        }

        let refreshResult;
        try {
            refreshResult = refreshGameMetadata();
        } catch (error) {
            scheduleFailureRetry();
            return true;
        }

        if (refreshResult && typeof refreshResult.then === 'function') {
            Promise.resolve(refreshResult).then(result => {
                if (result === false) scheduleFailureRetry();
            }, scheduleFailureRetry);
        } else if (refreshResult === false) {
            scheduleFailureRetry();
        }
        return true;
    }

    return checkForDueMetadataRefresh;
}

function setupContinuousOpenMetadataRefresh() {
    if (continuousOpenMetadataRefreshIsSetup) return;
    continuousOpenMetadataRefreshIsSetup = true;

    const checkForDueMetadataRefresh = createContinuousOpenMetadataRefreshCheck();
    continuousOpenMetadataRefreshCheck = checkForDueMetadataRefresh;
    document.addEventListener('visibilitychange', checkForDueMetadataRefresh);
    window.addEventListener('pageshow', checkForDueMetadataRefresh);
    window.setInterval(
        checkForDueMetadataRefresh,
        CONTINUOUS_OPEN_METADATA_CHECK_INTERVAL_MS
    );
    checkForDueMetadataRefresh({ immediate: true });
}

function collectTrackedMediaUrls(games) {
    const coverUrls = new Set();
    const bannerUrls = new Set();
    const addImageUrl = (collection, url) => {
        if (
            typeof url === 'string' &&
            url.startsWith('https://images.igdb.com/')
        ) {
            collection.add(url);
        }
    };

    for (const game of games) {
        if (isIgdbUnavailableGame(game)) continue;
        addImageUrl(coverUrls, game?.cover_url);
        addImageUrl(bannerUrls, game?.screenshot_url);
        parseJsonArray(game?.dlcs).forEach(dlc => {
            addImageUrl(coverUrls, dlc?.cover_url);
            addImageUrl(bannerUrls, dlc?.screenshot_url);
        });
    }

    return {
        coverUrls: [...coverUrls].sort(),
        bannerUrls: [...bannerUrls].sort()
    };
}

async function syncTrackedMediaCache({ force = false } = {}) {
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;

    const { coverUrls, bannerUrls } = collectTrackedMediaUrls(dbManager.getAllTrackedGames());
    const signature = JSON.stringify([coverUrls, bannerUrls]);
    if (!force && signature === lastTrackedMediaSignature) return;

    const requestId = ++latestTrackedMediaSyncRequest;
    try {
        const registration = await navigator.serviceWorker.ready;
        if (requestId !== latestTrackedMediaSyncRequest) return;

        const worker = navigator.serviceWorker.controller || registration.active;
        if (!worker) return;

        worker.postMessage({
            type: 'SYNC_TRACKED_MEDIA',
            coverUrls,
            bannerUrls
        });
        lastTrackedMediaSignature = signature;
    } catch (error) {
        console.warn('Failed to start tracked-media cache sync:', error);
    }
}

function refreshAfterReconnect({
    retryCovers = () => retryFailedGameCardCovers(),
    syncMedia = () => syncTrackedMediaCache({ force: true }),
    refreshGameMetadata = null,
    checkMetadataRefresh = continuousOpenMetadataRefreshCheck
} = {}) {
    retryCovers();
    syncMedia();
    if (typeof refreshGameMetadata === 'function') {
        refreshGameMetadata();
    } else if (typeof checkMetadataRefresh === 'function') {
        checkMetadataRefresh({ immediate: true });
    } else {
        appFeatures.refreshTrackedGameMetadata?.();
    }
}

window.addEventListener('online', () => refreshAfterReconnect());

function preloadGameBanner(url) {
    if (
        typeof url !== 'string' ||
        !url.startsWith('https://images.igdb.com/') ||
        preloadedBannerUrls.has(url) ||
        bannerPreloadRequests.has(url)
    ) {
        return;
    }

    const image = new Image();
    image.crossOrigin = 'anonymous';
    bannerPreloadRequests.set(url, image);

    image.onload = () => {
        bannerPreloadRequests.delete(url);
        preloadedBannerUrls.add(url);
    };
    image.onerror = () => {
        bannerPreloadRequests.delete(url);
    };
    image.src = url;
}

function prepareBannerPreload(card, coverImage, bannerUrl) {
    if (typeof bannerUrl !== 'string' || !bannerUrl) return;

    const preload = () => preloadGameBanner(bannerUrl);
    card.addEventListener('pointerenter', preload, { once: true });
    card.addEventListener('pointerdown', preload, { once: true });
    card.addEventListener('focus', preload, { once: true });

    if (!coverImage) return;
    if (coverImage.complete && coverImage.naturalWidth > 0) {
        queueMicrotask(preload);
    } else {
        coverImage.addEventListener('load', preload, { once: true });
    }
}

function resetBeatenFilterChips(rows = [
    elements.beatenFilters,
    elements.beatenPlatformFilters
]) {
    rows.forEach(row => {
        if (!row) return;

        const containerState = filterChipContainerStates.get(row);
        Array.from(row.children).forEach(chip => {
            const isAllChip = chip.classList.contains('filter-chip-all');
            chip.classList.toggle('active', isAllChip);
            chip.setAttribute('aria-pressed', String(isAllChip));

            const option = containerState?.optionsByKey.get(chip.dataset.filterKey);
            if (option) option.isActive = isAllChip;
        });
    });
}

function hideBeatenFilterRows() {
    elements.beatenFilterRows?.classList.add('hidden');
    elements.beatenFilters?.classList.add('hidden');
    elements.beatenPlatformFilters?.classList.add('hidden');
    resetBeatenFilterChips();
}

function getBeatenFilterAvailability(playthroughs) {
    const dateFilters = new Set(playthroughs.map(playthrough => (
        hasKnownPlaythroughDate(playthrough.date_finished)
            ? new Date(Number(playthrough.date_finished) * 1000).getUTCFullYear()
            : NO_DATE_FILTER_VALUE
    )));
    const platforms = new Set(
        playthroughs.map(playthrough => playthrough.platform).filter(Boolean)
    );

    return {
        hasMultipleDateOptions: dateFilters.size > 1,
        hasMultiplePlatforms: platforms.size > 1
    };
}

function comparePlaythroughPlatformNames(a, b) {
    const aIndex = PLAYTHROUGH_PLATFORMS.indexOf(a);
    const bIndex = PLAYTHROUGH_PLATFORMS.indexOf(b);
    if (aIndex !== -1 || bIndex !== -1) {
        if (aIndex === -1) return 1;
        if (bIndex === -1) return -1;
        return aIndex - bIndex;
    }
    return a.localeCompare(b);
}

function getBeatenPlatformOrder(playthroughs) {
    const gameIdsByPlatform = new Map();
    playthroughs.forEach(playthrough => {
        if (!playthrough.platform) return;
        if (!gameIdsByPlatform.has(playthrough.platform)) {
            gameIdsByPlatform.set(playthrough.platform, new Set());
        }
        gameIdsByPlatform.get(playthrough.platform).add(playthrough.game_id);
    });

    return [...gameIdsByPlatform.keys()].sort((a, b) => (
        gameIdsByPlatform.get(b).size - gameIdsByPlatform.get(a).size ||
        comparePlaythroughPlatformNames(a, b)
    ));
}

function getBeatenFilterModel(playthroughs, selectedDate, selectedPlatform, platformOrder = []) {
    const records = playthroughs.map(playthrough => {
        const dateFinished = hasKnownPlaythroughDate(playthrough.date_finished)
            ? Number(playthrough.date_finished)
            : null;
        return {
            gameId: playthrough.game_id,
            dateFinished,
            year: dateFinished === null
                ? null
                : new Date(dateFinished * 1000).getUTCFullYear(),
            platform: playthrough.platform || ''
        };
    });
    const dateOptions = [...new Set(
        records.map(record => record.year).filter(year => year !== null)
    )]
        .sort((a, b) => b - a);
    if (records.some(record => record.year === null)) {
        dateOptions.push(NO_DATE_FILTER_VALUE);
    }
    const platformRanks = new Map(platformOrder.map((platform, index) => [platform, index]));
    const platforms = [...new Set(records.map(record => record.platform).filter(Boolean))]
        .sort((a, b) => {
            const aRank = platformRanks.get(a);
            const bRank = platformRanks.get(b);
            if (aRank !== undefined || bRank !== undefined) {
                if (aRank === undefined) return 1;
                if (bRank === undefined) return -1;
                return aRank - bRank;
            }
            return comparePlaythroughPlatformNames(a, b);
        });

    const requestedDate = String(selectedDate);
    const requestedPlatform = String(selectedPlatform);
    const requestedDateValue = requestedDate === NO_DATE_FILTER_VALUE
        ? NO_DATE_FILTER_VALUE
        : Number(requestedDate);
    let activeDate = requestedDate === 'All' || dateOptions.includes(requestedDateValue)
        ? requestedDate
        : 'All';
    let activePlatform = requestedPlatform === 'All' || platforms.includes(requestedPlatform)
        ? requestedPlatform
        : 'All';

    if (
        activeDate !== 'All' &&
        activePlatform !== 'All' &&
        !records.some(record => (
            record.year === (
                activeDate === NO_DATE_FILTER_VALUE ? null : Number(activeDate)
            ) && record.platform === activePlatform
        ))
    ) {
        activeDate = 'All';
        activePlatform = 'All';
    }

    const countGames = matchingRecords => new Set(
        matchingRecords.map(record => record.gameId)
    ).size;
    const dateCounts = new Map(dateOptions.map(dateOption => [
        dateOption,
        countGames(records.filter(record => (
            record.year === (
                dateOption === NO_DATE_FILTER_VALUE ? null : dateOption
            ) &&
            (activePlatform === 'All' || record.platform === activePlatform)
        )))
    ]));
    const platformCounts = new Map(platforms.map(platform => [
        platform,
        countGames(records.filter(record => (
            record.platform === platform &&
            (
                activeDate === 'All' ||
                record.year === (
                    activeDate === NO_DATE_FILTER_VALUE ? null : Number(activeDate)
                )
            )
        )))
    ]));

    return {
        records,
        dateOptions,
        platforms,
        activeDate,
        activePlatform,
        dateCounts,
        platformCounts
    };
}

function filterAndSortBeatenGames(games, model) {
    const firstMatchingPlaythroughByGame = new Map();
    model.records.forEach(record => {
        const activeDate = model.activeDate === NO_DATE_FILTER_VALUE
            ? null
            : Number(model.activeDate);
        if (model.activeDate !== 'All' && record.year !== activeDate) return;
        if (model.activePlatform !== 'All' && record.platform !== model.activePlatform) return;

        const currentDate = firstMatchingPlaythroughByGame.get(record.gameId);
        if (
            currentDate === undefined ||
            (
                record.dateFinished !== null &&
                (currentDate === null || record.dateFinished < currentDate)
            )
        ) {
            firstMatchingPlaythroughByGame.set(record.gameId, record.dateFinished);
        }
    });

    return games
        .map(game => {
            const firstMatchingPlaythrough = firstMatchingPlaythroughByGame.get(game.id);
            return firstMatchingPlaythrough === undefined
                ? null
                : { game, firstMatchingPlaythrough };
        })
        .filter(Boolean)
        .sort((a, b) => (
            comparePlaythroughDatesDescending(
                a.firstMatchingPlaythrough,
                b.firstMatchingPlaythrough
            ) ||
            compareTitles(a.game, b.game)
        ))
        .map(item => item.game);
}

function renderTrackedGameGrid({
    games,
    grid,
    emptyState,
    searchQuery,
    getBadge = () => null
}) {
    const focusedCard = document.activeElement?.closest?.('.game-card');
    const focusedGameId = focusedCard?.parentElement === grid
        ? focusedCard.dataset.gameId
        : null;
    suppressGameCardHoverUntilPointerMoves(grid);
    grid.replaceChildren();

    if (games.length === 0) {
        const emptyText = emptyState.querySelector('p');
        if (emptyText) {
            emptyText.textContent = searchQuery
                ? 'No matching games in this section.'
                : 'No games here yet.';
        }
        emptyState.classList.remove('hidden');
        grid.classList.add('hidden');
        return;
    }

    emptyState.classList.add('hidden');
    grid.classList.remove('hidden');

    const fragment = document.createDocumentFragment();
    games.forEach(game => {
        const metadataPending = isGameMetadataPending(game);
        const card = createGameCard(
            game,
            metadataPending ? null : getBadge(game),
            {
                loading: metadataPending,
                preloadBannerAfterCover: false
            }
        );
        if (!metadataPending) {
            card.addEventListener('click', () => appFeatures.openGameDetails(game.id));
        }
        fragment.appendChild(card);
    });
    grid.appendChild(fragment);

    if (focusedGameId !== null) {
        Array.from(grid.children).find(card => (
            card.dataset.gameId === focusedGameId
        ))?.focus({ preventScroll: true });
    }
}

function isGameMetadataPending(game) {
    return Number(game?.id) > 0 &&
        !isIgdbUnavailableGame(game) &&
        !game?.last_metadata_refresh &&
        game?.title === 'Loading...' &&
        !game?.cover_url &&
        !game?.screenshot_url;
}

function renderLibraryGrid() {
    appFeatures.refreshLibraryTabState();

    const tab = state.currentTab.library;
    let games = [];

    const playthroughs = dbManager.getLibraryPlaythroughs();
    if (tab === 'playing') {
        hideBeatenFilterRows();
        games = dbManager.getLibraryGames('playing');
    } else if (tab === 'backlog') {
        hideBeatenFilterRows();
        games = dbManager.getLibraryGames('backlog');
    } else if (tab === 'beaten') {
        games = dbManager.getLibraryGames('beaten');

        const filterAvailability = getBeatenFilterAvailability(playthroughs);
        const platformOrder = getBeatenPlatformOrder(playthroughs);
        if (!filterAvailability.hasMultipleDateOptions) state.beatenDateFilter = 'All';
        if (!filterAvailability.hasMultiplePlatforms) state.beatenPlatformFilter = 'All';

        let activePlaythroughs = playthroughs;
        let filteredGamesForChips = games;
        if (state.librarySearchQuery) {
            filteredGamesForChips = appFeatures.filterAndScoreGames(games, state.librarySearchQuery);
            const matchingIds = new Set(filteredGamesForChips.map(g => g.id));
            activePlaythroughs = playthroughs.filter(c => matchingIds.has(c.game_id));
        }

        const filterModel = getBeatenFilterModel(
            activePlaythroughs,
            state.beatenDateFilter,
            state.beatenPlatformFilter,
            platformOrder
        );
        state.beatenDateFilter = filterModel.activeDate;
        state.beatenPlatformFilter = filterModel.activePlatform;

        const hasSearchMatches = !state.librarySearchQuery || filteredGamesForChips.length > 0;
        const showDateFilters = filterAvailability.hasMultipleDateOptions && hasSearchMatches;
        const showPlatformFilters = filterAvailability.hasMultiplePlatforms && hasSearchMatches;
        elements.beatenFilterRows?.classList.toggle(
            'hidden',
            !showDateFilters && !showPlatformFilters
        );

        if (elements.beatenFilters) {
            elements.beatenFilters.classList.toggle('hidden', !showDateFilters);
            if (showDateFilters) {
                renderFilterChips(
                    elements.beatenFilters,
                    filterModel.dateOptions,
                    filterModel.dateCounts,
                    filterModel.activeDate,
                    'Anytime',
                    value => {
                        state.beatenDateFilter = String(value);
                        renderLibraryGrid();
                    }
                );
            }
        }

        if (elements.beatenPlatformFilters) {
            elements.beatenPlatformFilters.classList.toggle('hidden', !showPlatformFilters);
            if (showPlatformFilters) {
                renderFilterChips(
                    elements.beatenPlatformFilters,
                    filterModel.platforms,
                    filterModel.platformCounts,
                    filterModel.activePlatform,
                    'All Platforms',
                    value => {
                        state.beatenPlatformFilter = String(value);
                        renderLibraryGrid();
                    }
                );
            }
        }

        if (filterModel.activeDate !== 'All' || filterModel.activePlatform !== 'All') {
            games = filterAndSortBeatenGames(games, filterModel);
        }
    } else if (tab === 'hidden') {
        hideBeatenFilterRows();
        games = dbManager.getLibraryGames('hidden');
    }

    if (state.librarySearchQuery) {
        games = appFeatures.filterAndScoreGames(games, state.librarySearchQuery);
    }

    const now = Date.now();
    renderTrackedGameGrid({
        games,
        grid: elements.libraryGrid,
        emptyState: elements.libraryEmpty,
        searchQuery: state.librarySearchQuery,
        getBadge: game => {
            if (tab !== 'backlog' && tab !== 'playing') return null;
            if (game.id < 0) return null;
            if (!game.first_release_date) return 'TBD';
            if (game.first_release_date * 1000 <= now) return null;
            return new Date(game.first_release_date * 1000)
                .toLocaleDateString(undefined, { dateStyle: 'medium', timeZone: 'UTC' });
        }
    });

    appFeatures.scheduleSwipePreviewWarmup('library');
    syncTrackedMediaCache();
}

function getFilterChipKey(value, isAll = false) {
    return isAll ? 'special:all' : `${typeof value}:${String(value)}`;
}

function getFilterChipContainerState(container) {
    let containerState = filterChipContainerStates.get(container);
    if (containerState) return containerState;

    containerState = {
        onSelect: null,
        optionsByKey: new Map()
    };
    container.addEventListener('click', event => {
        const chip = event.target.closest?.('.filter-chip');
        if (!chip || chip.parentElement !== container) return;

        const option = containerState.optionsByKey.get(chip.dataset.filterKey);
        if (!option || (option.isAll && option.isActive)) return;
        containerState.onSelect?.(option.isActive ? 'All' : option.value);
    });
    filterChipContainerStates.set(container, containerState);
    return containerState;
}

function updateFilterChip(chip, option) {
    chip.type = 'button';
    chip.dataset.filterKey = option.key;
    chip.className = `filter-chip${option.isAll ? ' filter-chip-all' : ''}${option.isActive ? ' active' : ''}`;
    chip.setAttribute('aria-pressed', String(option.isActive));

    if (option.isAll) {
        chip.replaceChildren(document.createTextNode(option.label));
        return;
    }

    const countSpan = document.createElement('span');
    countSpan.className = 'chip-count';
    countSpan.textContent = option.count;
    chip.replaceChildren(
        document.createTextNode(`${option.value} `),
        countSpan
    );
}

function renderFilterChips(container, values, counts, activeValue, allLabel, onSelect) {
    if (!container) return;

    const options = [{
        key: getFilterChipKey('All', true),
        value: 'All',
        label: allLabel,
        count: null,
        isAll: true,
        isActive: activeValue === 'All'
    }];
    values.forEach(value => {
        const count = counts.get(value) || 0;
        if (count === 0) return;
        options.push({
            key: getFilterChipKey(value),
            value,
            count,
            isAll: false,
            isActive: String(activeValue) === String(value)
        });
    });

    const containerState = getFilterChipContainerState(container);
    containerState.onSelect = onSelect;
    containerState.optionsByKey = new Map(options.map(option => [option.key, option]));

    const previousScrollLeft = container.scrollLeft;
    const focusedChip = document.activeElement?.closest?.('.filter-chip');
    const focusedKey = focusedChip?.parentElement === container
        ? focusedChip.dataset.filterKey
        : null;
    const optionKeys = new Set(options.map(option => option.key));
    Array.from(container.children).forEach(chip => {
        if (!optionKeys.has(chip.dataset.filterKey)) chip.remove();
    });
    const existingByKey = new Map(
        Array.from(container.children, chip => [chip.dataset.filterKey, chip])
    );

    options.forEach((option, index) => {
        const chip = existingByKey.get(option.key) || document.createElement('button');
        updateFilterChip(chip, option);

        const currentChip = container.children[index] || null;
        if (currentChip !== chip) container.insertBefore(chip, currentChip);
    });

    container.scrollLeft = previousScrollLeft;

    if (focusedKey && containerState.optionsByKey.has(focusedKey)) {
        const survivingChip = existingByKey.get(focusedKey);
        if (survivingChip && document.activeElement !== survivingChip) {
            survivingChip.focus({ preventScroll: true });
        }
    } else if (focusedKey) {
        container.children[0]?.focus({ preventScroll: true });
    }
}

function getSwipeCoverReuseKey(gameId, coverUrl) {
    return `${gameId}\u0000${coverUrl}`;
}

function takeReusableSwipeCover(game) {
    if (!state.swipeCoverReusePool || !game.cover_url) return null;
    const key = getSwipeCoverReuseKey(game.id, game.cover_url);
    const image = state.swipeCoverReusePool.get(key) || null;
    state.swipeCoverReusePool.delete(key);
    return image;
}

function prepareSwipeCoverImage(image) {
    image.classList.add('swipe-cover-image');

    const reveal = () => {
        image.classList.add('swipe-cover-ready');
    };

    if (typeof image.decode === 'function') {
        image.addEventListener('load', reveal, { once: true });
        image.decode().then(reveal).catch(() => {
            if (image.complete && image.naturalWidth > 0) reveal();
        });
        return;
    }

    if (image.complete && image.naturalWidth > 0) {
        reveal();
    } else {
        image.addEventListener('load', reveal, { once: true });
    }
}

function createGameCoverPlaceholder(displayTitle) {
    const placeholder = document.createElement('div');
    placeholder.className = 'card-img-placeholder';

    const iconWrapper = document.createElement('div');
    iconWrapper.className = 'placeholder-icon-wrapper';
    iconWrapper.appendChild(createMaterialSymbol('sports_esports', 'placeholder-icon'));

    const titleSpan = document.createElement('span');
    titleSpan.className = 'placeholder-title';
    titleSpan.textContent = displayTitle;

    placeholder.appendChild(iconWrapper);
    placeholder.appendChild(titleSpan);
    return placeholder;
}

function replaceFailedCoverWithPlaceholder(image, displayTitle) {
    let replaced = false;
    const replace = () => {
        if (replaced) return;
        replaced = true;
        const placeholder = createGameCoverPlaceholder(displayTitle);
        placeholder.dataset.gameCoverLoadFailed = 'true';
        failedGameCoverRetries.set(placeholder, {
            image,
            coverUrl: image.src,
            attempt: 0,
            retrying: false
        });
        image.replaceWith(placeholder);
    };
    image.addEventListener('error', replace, { once: true });

    if (image.complete && image.naturalWidth === 0) {
        queueMicrotask(() => {
            if (image.complete && image.naturalWidth === 0) replace();
        });
    }
}

function retryFailedGameCardCovers(
    root = typeof document === 'undefined' ? null : document
) {
    const placeholders = root?.querySelectorAll?.(
        '[data-game-cover-load-failed="true"]'
    ) || [];

    Array.from(placeholders).forEach(placeholder => {
        const pending = failedGameCoverRetries.get(placeholder);
        if (!pending || pending.retrying) return;

        pending.retrying = true;
        const attempt = ++pending.attempt;
        const restore = () => {
            if (pending.attempt !== attempt) return;
            pending.retrying = false;
            if (placeholder.parentElement) placeholder.replaceWith(pending.image);
            failedGameCoverRetries.delete(placeholder);
        };
        const keepPlaceholder = () => {
            if (pending.attempt === attempt) pending.retrying = false;
        };

        pending.image.addEventListener('load', restore, { once: true });
        pending.image.addEventListener('error', keepPlaceholder, { once: true });
        pending.image.loading = 'eager';
        pending.image.src = pending.coverUrl;

        if (pending.image.complete && pending.image.naturalWidth > 0) {
            queueMicrotask(restore);
        }
    });
}

function createGameCard(game, badgeText = null, options = {}) {
    const card = document.createElement('div');
    const interactive = options.interactive !== false;
    const metadataUnavailable = isIgdbUnavailableGame(game);
    const displayTitle = getGameDisplayTitle(game);
    let coverImage = null;

    if (options.loading === true) {
        card.className = 'game-card skeleton-card';
        const wrapper = document.createElement('div');
        wrapper.className = 'card-img-wrapper skeleton-shimmer';
        card.appendChild(wrapper);
        return card;
    }

    card.className = 'game-card';
    if (game.id !== null && game.id !== undefined) {
        card.dataset.gameId = String(game.id);
    }
    if (interactive) {
        card.setAttribute('tabindex', '0');
        card.setAttribute('role', 'button');
        card.setAttribute('aria-label', displayTitle || 'Game card');
        card.addEventListener('contextmenu', (e) => {
            e.preventDefault();
        });
        card.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                card.click();
            }
        });
    }
    const wrapper = document.createElement('div');
    wrapper.className = 'card-img-wrapper';

    if (!metadataUnavailable && game.cover_url) {
        const reusableImage = takeReusableSwipeCover(game);
        const img = reusableImage || document.createElement('img');
        if (reusableImage) {
            img.classList.add('card-img');
        } else {
            img.className = 'card-img';
            img.loading = options.coverLoading === 'eager' ? 'eager' : 'lazy';
            img.decoding = 'async';
            img.crossOrigin = 'anonymous';
        }
        img.alt = '';
        img.draggable = false;
        keepShimmerUntilImageSettles(img, wrapper);
        replaceFailedCoverWithPlaceholder(img, displayTitle);
        if (!reusableImage) img.src = game.cover_url;
        if (options.prepareCoverForSwipe === true) prepareSwipeCoverImage(img);
        wrapper.appendChild(img);
        coverImage = img;
    } else {
        wrapper.appendChild(createGameCoverPlaceholder(displayTitle));
    }

    if (badgeText && !metadataUnavailable) {
        const badge = document.createElement('span');
        badge.className = 'card-badge';
        badge.textContent = badgeText;
        wrapper.appendChild(badge);
    }

    if (game.is_playing === 1) {
        const playBadge = document.createElement('span');
        playBadge.className = 'card-play-badge';
        playBadge.appendChild(createMaterialSymbol('play_arrow'));
        wrapper.appendChild(playBadge);
    }

    card.appendChild(wrapper);
    if (interactive) {
        prepareBannerPreload(
            card,
            options.preloadBannerAfterCover === false ? null : coverImage,
            game.screenshot_url
        );
    }
    return card;
}

function getWishlistTabCounts(searchQuery, nowSeconds, {
    getGames = tab => dbManager.getWishlistGames(tab, nowSeconds),
    filterGames = games => appFeatures.filterAndScoreGames(games, searchQuery)
} = {}) {
    return {
        upcoming: filterGames(getGames('upcoming')).length,
        released: filterGames(getGames('released')).length
    };
}

function refreshWishlistTabCounts() {
    let counts = { upcoming: 0, released: 0 };
    try {
        counts = getWishlistTabCounts(
            state.wishlistSearchQuery,
            Math.floor(Date.now() / 1000)
        );
    } catch (e) {
        console.error('Failed to refresh Wishlist tab counts:', e);
    }

    appFeatures.updateTabCount(
        '#section-wishlist',
        'upcoming',
        'Upcoming',
        counts.upcoming
    );
    appFeatures.updateTabCount(
        '#section-wishlist',
        'released',
        'Released',
        counts.released
    );

    appFeatures.refreshTabIndicators();
}

function renderWishlistGrid() {
    refreshWishlistTabCounts();

    const tab = state.currentTab.wishlist;
    const nowSec = Math.floor(Date.now() / 1000);
    let games = [];

    if (tab === 'upcoming') {
        games = dbManager.getWishlistGames('upcoming', nowSec);
    } else {
        games = dbManager.getWishlistGames('released', nowSec);
    }

    if (state.wishlistSearchQuery) {
        games = appFeatures.filterAndScoreGames(games, state.wishlistSearchQuery);
    }

    renderTrackedGameGrid({
        games,
        grid: elements.wishlistGrid,
        emptyState: elements.wishlistEmpty,
        searchQuery: state.wishlistSearchQuery,
        getBadge: game => {
            if (tab !== 'upcoming') return null;
            if (!game.first_release_date) return 'TBD';
            return new Date(game.first_release_date * 1000)
                .toLocaleDateString(undefined, { dateStyle: 'medium', timeZone: 'UTC' });
        }
    });

    appFeatures.scheduleSwipePreviewWarmup('wishlist');
    syncTrackedMediaCache();
}

export {
    CONTINUOUS_OPEN_METADATA_FAILURE_RETRY_MS,
    CONTINUOUS_OPEN_METADATA_CHECK_INTERVAL_MS,
    NEWLY_TRACKED_GAME_CACHE_MAX_AGE_SECONDS,
    NO_DATE_FILTER_VALUE,
    applyManualMetadataRefreshCooldown,
    collectTrackedMediaUrls,
    createContinuousOpenMetadataRefreshCheck,
    createTrackedGameMetadataRefreshCoordinator,
    getBeatenFilterAvailability,
    getBeatenPlatformOrder,
    getBeatenFilterModel,
    getTrackedDetailsRefreshCandidates,
    getTrackedGamesDueForMetadataRefresh,
    filterAndSortBeatenGames,
    getWishlistTabCounts,
    resetBeatenFilterChips,
    renderFilterChips,
    renderLibraryGrid,
    getSwipeCoverReuseKey,
    refreshAfterReconnect,
    refreshActiveDetailsAfterMetadataRefresh,
    refreshGameMetadataBatch,
    refreshNewlyTrackedGameMetadata,
    refreshTrackedGameMetadata,
    setupContinuousOpenMetadataRefresh,
    syncTrackedMediaCache,
    isGameMetadataPending,
    prepareBannerPreload,
    createGameCard,
    retryFailedGameCardCovers,
    renderWishlistGrid
};
