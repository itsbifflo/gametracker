import { dbManager } from './database.js';
import { normalizePlatformName, sortPlatforms } from './core.js';
import { APP_CONFIG } from './config.js';

const IGDB_API_URL = APP_CONFIG.apiUrl;

const IGDB_GAME_FIELDS = `fields name, cover.url, screenshots.url, summary, first_release_date, genres.name,
    involved_companies.developer, involved_companies.company.name, platforms.name,
    videos.video_id, videos.name, rating, aggregated_rating, websites.url, websites.type, url,
    dlcs.name, dlcs.cover.url, dlcs.screenshots.url, dlcs.first_release_date,
    expansions.name, expansions.cover.url, expansions.screenshots.url, expansions.first_release_date,
    standalone_expansions.name, standalone_expansions.cover.url,
    standalone_expansions.screenshots.url, standalone_expansions.first_release_date,
    themes.name, game_modes.name, alternative_names.name,
    rating_count, total_rating_count, game_type.type, parent_game, version_parent;`;

const SEARCH_RANK_WINDOW = 100;
const MANUAL_METADATA_REFRESH_COOLDOWN_MS = 60 * 60 * 1000;
const STORE_PRIORITY = new Map([
    ['Steam', 1],
    ['GOG', 2],
    ['Epic Games', 3],
    ['itch.io', 4],
    ['PlayStation', 5],
    ['Xbox', 6],
    ['Nintendo', 7],
    ['Google Play', 8],
    ['App Store', 9],
    ['Official Website', 10],
    ['IGDB', 11]
]);
const STORE_MATCHERS = [
    ['Steam', ['steampowered.com', 'steamcommunity.com']],
    ['Epic Games', ['epicgames.com']],
    ['GOG', ['gog.com']],
    ['itch.io', ['itch.io']],
    ['PlayStation', ['playstation.com']],
    ['Xbox', ['xbox.com']],
    ['Nintendo', ['nintendo.com']],
    ['App Store', ['apple.com', 'itunes.apple.com']],
    ['Google Play', ['play.google.com']]
];

const GAME_TYPE_BONUSES = new Map([
    ['main game', 30],
    ['remake', 10],
    ['remaster', 10],
    ['expanded game', 10],
    ['standalone expansion', 10],
    ['dlc', -20],
    ['expansion', -20],
    ['episode', -25],
    ['season', -25],
    ['bundle', -45],
    ['port', -45],
    ['fork', -60],
    ['mod', -90],
    ['pack', -90],
    ['update', -90]
]);

function normalizeSearchText(value) {
    return String(value || '')
        .normalize('NFKD')
        .replace(/\p{M}+/gu, '')
        .toLowerCase()
        .replace(/['’`]/g, '')
        .replace(/&/g, ' and ')
        .replace(/[^\p{L}\p{N}]+/gu, ' ')
        .trim()
        .replace(/\s+/g, ' ');
}

function getTextMatchScore(candidate, query, queryTokens) {
    if (!candidate || !query) return 0;
    if (candidate === query) return 1000;
    if (candidate.startsWith(`${query} `)) return 900;
    if (candidate.endsWith(` ${query}`)) return 870;
    if (candidate.includes(` ${query} `)) return 850;

    const candidateTokens = candidate.split(' ');
    if (queryTokens.every(token => candidateTokens.includes(token))) {
        return 780;
    }

    const allTokensHavePrefixMatch = queryTokens.every(queryToken => (
        candidateTokens.some(candidateToken => candidateToken.startsWith(queryToken))
    ));
    return allTokensHavePrefixMatch ? 700 : 0;
}

function getBestTextMatchScore(game, query) {
    const queryTokens = query.split(' ').filter(Boolean);
    const titleScore = getTextMatchScore(normalizeSearchText(game?.title), query, queryTokens);
    const alternativeNameScore = (game?.alternative_names || []).reduce((bestScore, name) => {
        const score = getTextMatchScore(normalizeSearchText(name), query, queryTokens);
        return Math.max(bestScore, Math.max(0, score - 10));
    }, 0);

    return Math.max(titleScore, alternativeNameScore);
}

function getPopularityScore(game, hasStrongTextMatch) {
    const ratingCount = Math.max(
        0,
        Number(game?.rating_count) || 0,
        Number(game?.total_rating_count) || 0
    );
    // Log scaling keeps popularity useful without letting it overpower text relevance.
    const score = Math.log10(ratingCount + 1) * 55;
    return hasStrongTextMatch ? score : score * 0.2;
}

function getGameTypeScore(game) {
    const gameType = normalizeSearchText(game?.game_type);
    return GAME_TYPE_BONUSES.get(gameType) || 0;
}

function scoreSearchResult(game, query, fallbackRank = 0) {
    const normalizedQuery = normalizeSearchText(query);
    const textScore = getBestTextMatchScore(game, normalizedQuery);
    const sourceRank = Number.isFinite(game?.search_rank) ? game.search_rank : fallbackRank;
    const sourceRankScore = Math.max(0, SEARCH_RANK_WINDOW - Math.max(0, sourceRank));
    const popularityScore = getPopularityScore(game, textScore >= 700);
    const versionPenalty = game?.version_parent_id ? 140 : 0;

    return textScore
        + sourceRankScore
        + popularityScore
        + getGameTypeScore(game)
        - versionPenalty;
}

function rankSearchResults(games, query) {
    const seenIds = new Set();
    const uniqueGames = [];

    for (const game of games || []) {
        if (!game || seenIds.has(game.id)) continue;
        seenIds.add(game.id);
        uniqueGames.push(game);
    }

    return uniqueGames
        .map((game, index) => ({
            game,
            originalIndex: index,
            score: scoreSearchResult(game, query, index)
        }))
        .sort((a, b) => b.score - a.score || a.originalIndex - b.originalIndex)
        .map(entry => entry.game);
}

function appendRankedSearchPage(existingGames, newGames, query) {
    const existingResults = Array.isArray(existingGames) ? existingGames : [];
    const existingIds = new Set(existingResults.map(game => game?.id));
    const unseenGames = (newGames || []).filter(game => game && !existingIds.has(game.id));
    const appendedResults = rankSearchResults(unseenGames, query);

    return {
        results: existingResults.concat(appendedResults),
        appendedResults
    };
}

function getNextSearchPageState(currentOffset, resultCount, pageSize) {
    const hasResults = resultCount > 0;

    return {
        nextOffset: hasResults ? currentOffset + pageSize : currentOffset,
        hasMore: hasResults
    };
}

const GAME_DETAILS_CACHE_TTL_SECONDS = 7 * 24 * 60 * 60;
const GAME_DETAILS_BATCH_SIZE = 50;
const GAME_SERVICE_REQUEST_TIMEOUT_MS = 25_000;
const gameDetailsRequests = new Map();

function createGameServiceTimeoutError() {
    const error = new Error('The data service is temporarily unavailable. Try again later.');
    error.name = 'TimeoutError';
    error.code = 'request_timeout';
    error.status = 504;
    return error;
}

async function queryIGDB(bodyQuery, {
    fetchImpl = fetch,
    timeoutMs = GAME_SERVICE_REQUEST_TIMEOUT_MS,
    revalidateCache = false,
    maxCacheAgeSeconds = null,
    includeResponseMetadata = false
} = {}) {
    const controller = new AbortController();
    let timeoutId;
    const timeoutError = createGameServiceTimeoutError();
    const timeoutPromise = new Promise((_, reject) => {
        timeoutId = setTimeout(() => {
            controller.abort(timeoutError);
            reject(timeoutError);
        }, timeoutMs);
    });

    try {
        return await Promise.race([
            (async () => {
                const headers = { 'Content-Type': 'text/plain' };
                if (revalidateCache) {
                    headers['Cache-Control'] = 'no-cache';
                } else if (
                    Number.isSafeInteger(maxCacheAgeSeconds) &&
                    maxCacheAgeSeconds >= 0
                ) {
                    headers['Cache-Control'] = `max-age=${maxCacheAgeSeconds}`;
                }

                const response = await fetchImpl(IGDB_API_URL, {
                    method: 'POST',
                    headers,
                    body: bodyQuery,
                    signal: controller.signal
                });

                if (!response.ok) {
                    let message = `GameTracker API request failed (${response.status})`;
                    let errorCode = null;
                    try {
                        const payload = await response.json();
                        if (payload?.error) message = payload.error;
                        if (payload?.code) errorCode = payload.code;
                    } catch {
                        // Keep the status-based message when the response is not JSON.
                    }
                    const error = new Error(message);
                    error.status = response.status;
                    error.code = errorCode;
                    throw error;
                }

                const rawData = await response.json();
                const games = formatIGDBGames(rawData);
                if (!includeResponseMetadata) return games;

                const nowSeconds = Math.floor(Date.now() / 1000);
                const headerFetchedAt = Number(
                    response.headers?.get?.('X-GameTracker-Fetched-At')
                );
                const fetchedAt = Number.isFinite(headerFetchedAt) && headerFetchedAt > 0
                    ? Math.min(headerFetchedAt, nowSeconds)
                    : nowSeconds;
                return { games, fetchedAt };
            })(),
            timeoutPromise
        ]);
    } catch (error) {
        if (controller.signal.aborted) throw timeoutError;
        throw error;
    } finally {
        clearTimeout(timeoutId);
    }
}

function getGameServiceErrorKind(
    error,
    isOnline = typeof navigator === 'undefined' || navigator.onLine !== false
) {
    const message = String(error?.message || '').trim();
    const isNetworkFailure = error?.name === 'TypeError' &&
        /failed to fetch|fetch failed|load failed|networkerror/i.test(message);
    if (!isOnline || isNetworkFailure) return 'offline';
    if (error?.code === 'service_not_configured') return 'not-configured';
    if (error?.code === 'request_timeout' || error?.name === 'TimeoutError') return 'timeout';

    const status = Number(error?.status);
    if (status === 429) return 'rate-limit';
    if (status === 503) return 'busy';
    if (status >= 500) return 'unavailable';
    return 'other';
}

function getGameServiceErrorMessage(error, context = 'discover', isOnline) {
    switch (getGameServiceErrorKind(error, isOnline)) {
        case 'offline':
            return context === 'discover'
                ? 'You are offline.'
                : "Couldn't load game details. Check your internet connection and try again.";
        case 'rate-limit':
            return 'Too many requests. Try again later.';
        case 'not-configured':
            return 'IGDB credentials are not configured.';
        case 'busy':
            return 'The data service is busy right now. Try again later.';
        case 'timeout':
            return 'The data service is temporarily unavailable. Try again later.';
        case 'unavailable':
            return 'The data service is temporarily unavailable. Try again later.';
        default:
            return context === 'discover'
                ? "Couldn't load games."
                : "Couldn't load game details. Check your internet connection and try again.";
    }
}

function getCachedGameDetails(gameId) {
    const numericId = Number(gameId);
    if (!Number.isSafeInteger(numericId) || numericId <= 0) return null;

    const cutoff = Math.floor(Date.now() / 1000) - GAME_DETAILS_CACHE_TTL_SECONDS;
    const entry = dbManager.getMetadataEntry(numericId);

    if (!entry || entry.fetched_at < cutoff) return null;

    try {
        const game = JSON.parse(entry.metadata);
        return game && game.id === numericId ? game : null;
    } catch (error) {
        console.warn(`Discarding invalid cached metadata for game ${numericId}:`, error);
        void dbManager.deleteMetadataEntry(numericId);
        return null;
    }
}

async function cacheGameDetails(games, fetchedAt = Math.floor(Date.now() / 1000)) {
    if (!Array.isArray(games) || games.length === 0) return;

    try {
        await dbManager.cacheGameDetails(games, fetchedAt);
    } catch (error) {
        console.warn('Failed to persist game metadata cache:', error);
    }
}

function pruneExpiredGameDetailsCache() {
    const cutoff = Math.floor(Date.now() / 1000) - GAME_DETAILS_CACHE_TTL_SECONDS;
    return dbManager.pruneMetadataBefore(cutoff);
}

function fetchAndCacheGameDetails(gameIds, { revalidateCache = false } = {}) {
    const ids = Array.from(new Set(gameIds.map(Number)))
        .filter(id => Number.isSafeInteger(id) && id > 0)
        .slice(0, GAME_DETAILS_BATCH_SIZE);

    if (ids.length === 0) return Promise.resolve([]);

    const bodyQuery = `
        ${IGDB_GAME_FIELDS}
        where id = (${ids.join(',')});
        limit ${GAME_DETAILS_BATCH_SIZE};
    `;

    const batchRequest = queryIGDB(bodyQuery, {
        revalidateCache,
        includeResponseMetadata: true
    }).then(async ({ games, fetchedAt }) => {
        await cacheGameDetails(games, fetchedAt);
        return games;
    });

    ids.forEach(id => {
        const gameRequest = batchRequest.then(games => games.find(game => game.id === id) || null);
        gameDetailsRequests.set(id, gameRequest);

        const clearRequest = () => {
            if (gameDetailsRequests.get(id) === gameRequest) {
                gameDetailsRequests.delete(id);
            }
        };
        gameRequest.then(clearRequest, clearRequest);
    });

    return batchRequest;
}

async function fetchGameDetails(gameId) {
    const numericId = Number(gameId);
    if (!Number.isSafeInteger(numericId) || numericId <= 0) return null;

    const cachedGame = getCachedGameDetails(numericId);
    if (cachedGame) return cachedGame;

    const existingRequest = gameDetailsRequests.get(numericId);
    if (existingRequest) {
        try {
            const prefetchedGame = await existingRequest;
            if (prefetchedGame) return prefetchedGame;
        } catch (error) {
            console.warn(`Failed to fetch metadata for game ${numericId}; retrying:`, error);
        }
    }

    const games = await fetchAndCacheGameDetails([numericId]);
    return games.find(game => game.id === numericId) || null;
}

async function refreshCachedDlcDetails(games, {
    fetchDetails = (ids, options) => fetchAndCacheGameDetails(ids, options)
} = {}) {
    const cachedDlcIds = Array.from(new Set(
        (games || []).flatMap(game => (game?.dlcs || []).map(dlc => Number(dlc?.id)))
    )).filter(id => (
        Number.isSafeInteger(id) &&
        id > 0 &&
        !dbManager.hasTrackedGame(id) &&
        Boolean(dbManager.getMetadataEntry(id))
    ));

    for (let i = 0; i < cachedDlcIds.length; i += GAME_DETAILS_BATCH_SIZE) {
        await fetchDetails(
            cachedDlcIds.slice(i, i + GAME_DETAILS_BATCH_SIZE),
            { revalidateCache: true }
        );
    }
}

function prefetchDlcDetails(dlcs) {
    const uncachedIds = Array.from(new Set(
        dlcs.map(dlc => Number(dlc?.id))
            .filter(id => Number.isSafeInteger(id) && id > 0)
    )).filter(id => {
        if (gameDetailsRequests.has(id) || getCachedGameDetails(id)) return false;
        return !dbManager.hasTrackedGame(id);
    });

    for (let i = 0; i < uncachedIds.length; i += GAME_DETAILS_BATCH_SIZE) {
        const batch = uncachedIds.slice(i, i + GAME_DETAILS_BATCH_SIZE);
        fetchAndCacheGameDetails(batch).catch(error => {
            console.warn('Failed to prefetch DLC metadata:', error);
        });
    }
}

function getBestTrailerId(videos) {
    if (!videos || videos.length === 0) return null;

    if (videos.length === 1) return videos[0].video_id || null;

    let bestVideo = null;
    let bestScore = -1;

    for (const video of videos) {
        if (!video.video_id) continue;

        const name = (video.name || '').toLowerCase();
        let score = 0;

        if (name.includes('gameplay')) {
            score = 10;
        } else if (name.includes('launch') || name.includes('release')) {
            score = 8;
        } else if (name.includes('trailer') && !name.includes('teaser') && !name.includes('announcement')) {
            score = 6;
        } else if (name.includes('story') || name.includes('cinematic')) {
            score = 5;
        } else if (name.includes('reveal') || name.includes('teaser')) {
            score = 3;
        } else if (name.includes('announcement')) {
            score = 2;
        } else {
            score = 1;
        }

        if (
            name.includes('review') ||
            name.includes('diary') ||
            name.includes('interview') ||
            name.includes('behind the scenes') ||
            name.includes('making of')
        ) {
            score = Math.max(0, score - 4);
        }

        if (score > bestScore) {
            bestScore = score;
            bestVideo = video;
        }
    }

    return bestVideo ? bestVideo.video_id : (videos[0].video_id || null);
}

function getStoreLabel(website) {
    const url = website.url || '';
    const match = STORE_MATCHERS.find(([, domains]) => (
        domains.some(domain => url.includes(domain))
    ));
    if (match) return match[0];
    return website.type === 1 ? 'Official Website' : null;
}

function getAppStoreProductId(url) {
    try {
        const parsedUrl = new URL(url);
        const isAppStoreHost = ['apps.apple.com', 'itunes.apple.com'].some(domain => (
            parsedUrl.hostname === domain || parsedUrl.hostname.endsWith(`.${domain}`)
        ));
        if (!isAppStoreHost) return null;

        return parsedUrl.pathname.match(/(?:^|\/)id(\d+)(?:\/|$)/i)?.[1] || null;
    } catch {
        return null;
    }
}

function isModernAppStoreUrl(url) {
    try {
        const hostname = new URL(url).hostname;
        return hostname === 'apps.apple.com' || hostname.endsWith('.apps.apple.com');
    } catch {
        return false;
    }
}

function dedupeStoreLinks(links) {
    const uniqueLinks = new Map();

    for (const link of links) {
        const appStoreProductId = link.label === 'App Store'
            ? getAppStoreProductId(link.url)
            : null;
        const key = appStoreProductId
            ? `app-store:${appStoreProductId}`
            : link.url;
        const existingLink = uniqueLinks.get(key);

        if (
            !existingLink ||
            (appStoreProductId &&
                isModernAppStoreUrl(link.url) &&
                !isModernAppStoreUrl(existingLink.url))
        ) {
            uniqueLinks.set(key, link);
        }
    }

    return [...uniqueLinks.values()];
}

function sortStoreLinks(links) {
    return [...links].sort((a, b) => (
        (STORE_PRIORITY.get(a.label) ?? 99) - (STORE_PRIORITY.get(b.label) ?? 99)
    ));
}

function getStoreLinks(game) {
    const links = game.url ? [{ url: game.url, label: 'IGDB' }] : [];

    for (const website of game.websites || []) {
        const label = getStoreLabel(website);
        if (label && website.url) links.push({ url: website.url, label });
    }

    return sortStoreLinks(dedupeStoreLinks(links));
}

function getIgdbImageUrl(image, size) {
    const url = image?.url;
    return typeof url === 'string' && url
        ? `https:${url.replace('t_thumb', size)}`
        : null;
}

function formatIGDBGames(rawList) {
    return rawList.map(game => {
        const coverUrl = getIgdbImageUrl(game.cover, 't_cover_big');
        const screenshotUrl = getIgdbImageUrl(
            game.screenshots?.[0],
            't_screenshot_med'
        );
        const developers = game.involved_companies
            ?.filter(c => c.developer && c.company?.name)
            .map(c => c.company.name) || [];
        const platforms = sortPlatforms(
            game.platforms?.map(platform => normalizePlatformName(platform.name)) || []
        );
        const trailerId = getBestTrailerId(game.videos);
        const storeLinks = getStoreLinks(game);
        const rawDlcs = [
            ...(game.dlcs || []),
            ...(game.expansions || []),
            ...(game.standalone_expansions || [])
        ];
        const uniqueDlcsMap = new Map();
        rawDlcs.forEach(d => {
            if (d && d.id) {
                uniqueDlcsMap.set(d.id, {
                    id: d.id,
                    title: d.name,
                    cover_url: getIgdbImageUrl(d.cover, 't_cover_big'),
                    screenshot_url: getIgdbImageUrl(
                        d.screenshots?.[0],
                        't_screenshot_med'
                    ),
                    first_release_date: d.first_release_date || null
                });
            }
        });

        const dlcs = Array.from(uniqueDlcsMap.values()).sort((a, b) => {
            if (!a.first_release_date && !b.first_release_date) {
                return (a.title || '').localeCompare(b.title || '');
            }
            if (!a.first_release_date) return 1;
            if (!b.first_release_date) return -1;
            return a.first_release_date - b.first_release_date ||
                (a.title || '').localeCompare(b.title || '');
        });

        return {
            id: game.id,
            title: game.name,
            cover_url: coverUrl,
            screenshot_url: screenshotUrl,
            summary: game.summary,
            first_release_date: game.first_release_date || null,
            genres: game.genres ? game.genres.map(g => g.name) : [],
            developers,
            platforms,
            trailer_youtube_id: trailerId,
            user_rating: game.rating ? Math.round(game.rating) : null,
            critic_rating: game.aggregated_rating ? Math.round(game.aggregated_rating) : null,
            store_links: storeLinks,
            dlcs,
            themes: game.themes ? game.themes.map(t => t.name) : [],
            game_modes: game.game_modes ? game.game_modes.map(m => m.name) : [],
            alternative_names: game.alternative_names ? game.alternative_names.map(an => an.name) : [],
            rating_count: game.rating_count || 0,
            total_rating_count: game.total_rating_count || 0,
            game_type: game.game_type?.type || null,
            parent_game_id: game.parent_game || null,
            version_parent_id: game.version_parent || null
        };
    });
}

export {
    GAME_SERVICE_REQUEST_TIMEOUT_MS,
    GAME_DETAILS_BATCH_SIZE,
    IGDB_GAME_FIELDS,
    MANUAL_METADATA_REFRESH_COOLDOWN_MS,
    formatIGDBGames,
    normalizeSearchText,
    rankSearchResults,
    appendRankedSearchPage,
    getNextSearchPageState,
    dedupeStoreLinks,
    sortStoreLinks,
    getGameServiceErrorKind,
    getGameServiceErrorMessage,
    queryIGDB,
    getCachedGameDetails,
    pruneExpiredGameDetailsCache,
    fetchGameDetails,
    refreshCachedDlcDetails,
    prefetchDlcDetails
};
