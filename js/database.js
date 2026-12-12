const DB_NAME = 'GameTrackerDB';
const DB_VERSION = 1;
const MANUAL_GAME_TITLE_MAX_LENGTH = 80;
const MANUAL_GAME_ID_CURSOR_KEY = 'manual_game_id_cursor';
const PLAYTHROUGH_ID_CURSOR_KEY = 'playthrough_id_cursor';

const STORES = Object.freeze({
    games: 'games',
    playthroughs: 'playthroughs',
    settings: 'settings',
    metadata: 'game-metadata-cache'
});

const ALL_STORES = Object.values(STORES);
const titleCollator = new Intl.Collator('en', { sensitivity: 'base' });

function requestToPromise(request) {
    return new Promise((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(
            request.error || new Error('Failed to execute IndexedDB request')
        );
    });
}

function transactionToPromise(transaction) {
    return new Promise((resolve, reject) => {
        transaction.oncomplete = () => resolve();
        transaction.onerror = () => reject(
            transaction.error || new Error('Failed to execute IndexedDB transaction')
        );
        transaction.onabort = () => reject(
            transaction.error || new Error('Failed to execute IndexedDB transaction (aborted)')
        );
    });
}

function openDatabase(onBlocked) {
    return new Promise((resolve, reject) => {
        const request = indexedDB.open(DB_NAME, DB_VERSION);

        request.onupgradeneeded = () => {
            const database = request.result;
            database.createObjectStore(STORES.games, { keyPath: 'id' });
            const playthroughStore = database.createObjectStore(
                STORES.playthroughs,
                { keyPath: 'id' }
            );
            playthroughStore.createIndex('game_id', 'game_id', { unique: false });
            playthroughStore.createIndex('date_finished', 'date_finished', { unique: false });
            database.createObjectStore(STORES.settings, { keyPath: 'key' });
            const metadataStore = database.createObjectStore(
                STORES.metadata,
                { keyPath: 'id' }
            );
            metadataStore.createIndex('fetched_at', 'fetched_at', { unique: false });
        };

        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(
            request.error || new Error('Failed to open IndexedDB')
        );
        request.onblocked = () => {
            console.warn('IndexedDB open or upgrade is blocked by another GameTracker tab or window.');
            if (onBlocked) onBlocked();
        };
    });
}

function cloneRecord(record) {
    return record ? { ...record } : null;
}

function compareTitles(a, b) {
    const aIsUnavailable = isIgdbUnavailableGame(a);
    const bIsUnavailable = isIgdbUnavailableGame(b);
    if (aIsUnavailable !== bIsUnavailable) return aIsUnavailable ? 1 : -1;
    if (aIsUnavailable) return Number(a.id) - Number(b.id);

    return titleCollator.compare(getGameDisplayTitle(a), getGameDisplayTitle(b));
}

function isIgdbUnavailableGame(game) {
    return Number(game?.id) > 0 && game?.igdb_unavailable === 1;
}

function getGameDisplayTitle(game) {
    if (isIgdbUnavailableGame(game)) return `ID: ${game.id}`;
    return String(game?.title || '');
}

function normalizeJsonText(value) {
    if (typeof value === 'string') return value;
    return JSON.stringify(value || []);
}

function normalizePlaythroughFinishDate(value) {
    if (value === null) return null;
    if (value === '') return Number.NaN;
    return Number(value);
}

function hasKnownPlaythroughDate(value) {
    return value !== null && value !== '' && Number.isFinite(Number(value));
}

function comparePlaythroughDatesDescending(a, b) {
    const aHasDate = hasKnownPlaythroughDate(a);
    const bHasDate = hasKnownPlaythroughDate(b);
    if (aHasDate && bHasDate) return Number(b) - Number(a);
    if (aHasDate) return -1;
    if (bHasDate) return 1;
    return 0;
}

function getPlaythroughIdentity(playthrough) {
    return JSON.stringify([
        Number(playthrough.game_id),
        normalizePlaythroughFinishDate(playthrough.date_finished),
        String(playthrough.platform ?? '').trim().toLowerCase()
    ]);
}

function getManualGameIdCursor(keys, storedCursor = 0) {
    const cursor = Number(storedCursor);
    return keys.reduce((lowest, key) => {
        const id = Number(key);
        return Number.isSafeInteger(id) && id < lowest ? id : lowest;
    }, Number.isSafeInteger(cursor) && cursor < 0 ? cursor : 0);
}

function getPlaythroughIdCursor(playthroughs, storedCursor = 0) {
    const cursor = Number(storedCursor);
    return playthroughs.reduce((highestId, playthrough) => {
        const id = Number(playthrough.id);
        return Number.isSafeInteger(id) && id > highestId ? id : highestId;
    }, Number.isSafeInteger(cursor) && cursor > 0 ? cursor : 0);
}

function getIdCursorRecords(games, playthroughs, settings) {
    const records = [];
    const manualGameCursor = getManualGameIdCursor(
        games.map(game => game.id),
        settings.get(MANUAL_GAME_ID_CURSOR_KEY)?.value
    );
    const playthroughCursor = getPlaythroughIdCursor(
        playthroughs,
        settings.get(PLAYTHROUGH_ID_CURSOR_KEY)?.value
    );
    if (manualGameCursor < 0) {
        records.push({ key: MANUAL_GAME_ID_CURSOR_KEY, value: manualGameCursor });
    }
    if (playthroughCursor > 0) {
        records.push({ key: PLAYTHROUGH_ID_CURSOR_KEY, value: playthroughCursor });
    }
    return records;
}

async function abortFailedTransaction(transaction, transactionDone) {
    try {
        transaction.abort();
    } catch {}
    await transactionDone.catch(() => {});
}

async function runTransaction(database, storeNames, mode, operation) {
    const transaction = database.transaction(storeNames, mode);
    const transactionDone = transactionToPromise(transaction);
    const getStore = name => transaction.objectStore(name);

    try {
        const result = await operation(getStore);
        await transactionDone;
        return result;
    } catch (error) {
        await abortFailedTransaction(transaction, transactionDone);
        throw error;
    }
}

async function insertManualGameRecord(database, title) {
    return runTransaction(
        database,
        [STORES.games, STORES.settings],
        'readwrite',
        async getStore => {
            const gamesStore = getStore(STORES.games);
            const settingsStore = getStore(STORES.settings);
            const [gameIds, cursorSetting] = await Promise.all([
                requestToPromise(gamesStore.getAllKeys()),
                requestToPromise(settingsStore.get(MANUAL_GAME_ID_CURSOR_KEY))
            ]);
            const idCursor = getManualGameIdCursor(gameIds, cursorSetting?.value);
            const id = idCursor < 0 ? idCursor - 1 : -1;
            const record = normalizeGameRecord({
                id,
                title,
                section: 'library',
                last_metadata_refresh: 0
            });
            gamesStore.add(record);
            settingsStore.put({ key: MANUAL_GAME_ID_CURSOR_KEY, value: id });
            return record;
        }
    );
}

async function saveTrackedGameRecord(database, game, section, metadataRefreshedAt) {
    const gameId = Number(game.id);
    return runTransaction(database, STORES.games, 'readwrite', async getStore => {
        const store = getStore(STORES.games);
        const existing = await requestToPromise(store.get(gameId));
        const record = normalizeGameRecord(existing
            ? { ...existing, section }
            : {
                id: gameId,
                ...getGameMetadataFields(game),
                section,
                last_metadata_refresh: metadataRefreshedAt,
                igdb_unavailable: game.igdb_unavailable === 1 ? 1 : 0
            });
        store.put(record);
        return record;
    });
}

async function updateTrackedGameRecord(database, gameId, changes, {
    deleteMetadata = false
} = {}) {
    const storeNames = deleteMetadata
        ? [STORES.games, STORES.metadata]
        : STORES.games;
    return runTransaction(database, storeNames, 'readwrite', async getStore => {
        const gamesStore = getStore(STORES.games);
        const existing = await requestToPromise(gamesStore.get(gameId));
        if (!existing) return null;

        const updated = normalizeGameRecord({ ...existing, ...changes, id: gameId });
        gamesStore.put(updated);
        if (deleteMetadata) getStore(STORES.metadata).delete(gameId);
        return updated;
    });
}

async function insertPlaythroughRecord(database, gameId, dateFinished, platform) {
    // A single readwrite transaction serializes duplicate checks and ID allocation across tabs.
    return runTransaction(
        database,
        [STORES.games, STORES.playthroughs, STORES.settings],
        'readwrite',
        async getStore => {
            const gamesStore = getStore(STORES.games);
            const playthroughsStore = getStore(STORES.playthroughs);
            const settingsStore = getStore(STORES.settings);
            const [storedGame, storedPlaythroughs, cursorSetting] = await Promise.all([
                requestToPromise(gamesStore.get(gameId)),
                requestToPromise(playthroughsStore.getAll()),
                requestToPromise(settingsStore.get(PLAYTHROUGH_ID_CURSOR_KEY))
            ]);
            if (!storedGame) return { status: 'missing-game' };

            const identity = getPlaythroughIdentity({
                game_id: gameId,
                date_finished: dateFinished,
                platform
            });
            const existing = storedPlaythroughs.find(
                playthrough => getPlaythroughIdentity(playthrough) === identity
            );
            if (existing) return { status: 'existing', record: existing };

            const record = {
                id: getPlaythroughIdCursor(storedPlaythroughs, cursorSetting?.value) + 1,
                game_id: gameId,
                date_finished: dateFinished,
                platform
            };
            if (!Number.isSafeInteger(record.id)) {
                throw new Error(`Invalid playthrough ID: ${record.id}`);
            }
            playthroughsStore.add(record);
            settingsStore.put({ key: PLAYTHROUGH_ID_CURSOR_KEY, value: record.id });
            return { status: 'inserted', record };
        }
    );
}

async function deleteTrackedGameRecord(database, gameId) {
    return runTransaction(
        database,
        [STORES.games, STORES.playthroughs],
        'readwrite',
        async getStore => {
            const gamesStore = getStore(STORES.games);
            const playthroughsStore = getStore(STORES.playthroughs);
            const storedPlaythroughs = await requestToPromise(playthroughsStore.getAll());
            const matchingPlaythroughIds = storedPlaythroughs
                .filter(playthrough => Number(playthrough.game_id) === gameId)
                .map(playthrough => Number(playthrough.id));

            gamesStore.delete(gameId);
            matchingPlaythroughIds.forEach(id => playthroughsStore.delete(id));
            return matchingPlaythroughIds;
        }
    );
}

async function deletePlaythroughRecord(database, playthroughId) {
    return runTransaction(database, STORES.playthroughs, 'readwrite', async getStore => {
        const store = getStore(STORES.playthroughs);
        const existing = await requestToPromise(store.get(playthroughId));
        if (!existing) return null;
        store.delete(playthroughId);
        return existing;
    });
}

async function putSettingRecords(database, records) {
    return runTransaction(database, STORES.settings, 'readwrite', getStore => {
        const store = getStore(STORES.settings);
        records.forEach(record => store.put(record));
    });
}

async function putMetadataRecords(database, records) {
    if (records.length === 0) return;
    return runTransaction(database, STORES.metadata, 'readwrite', getStore => {
        const store = getStore(STORES.metadata);
        records.forEach(record => store.put(record));
    });
}

async function deleteMetadataRecords(database, ids) {
    if (ids.length === 0) return;
    return runTransaction(database, STORES.metadata, 'readwrite', getStore => {
        const store = getStore(STORES.metadata);
        ids.forEach(id => store.delete(id));
    });
}

async function replaceTrackedDataRecords(database, games, playthroughs) {
    const transaction = database.transaction(
        [STORES.games, STORES.playthroughs, STORES.settings],
        'readwrite'
    );
    const transactionDone = transactionToPromise(transaction);
    const gamesStore = transaction.objectStore(STORES.games);
    const playthroughsStore = transaction.objectStore(STORES.playthroughs);
    const settingsStore = transaction.objectStore(STORES.settings);

    try {
        const [manualGameCursor, playthroughCursor] = await Promise.all([
            requestToPromise(settingsStore.get(MANUAL_GAME_ID_CURSOR_KEY)),
            requestToPromise(settingsStore.get(PLAYTHROUGH_ID_CURSOR_KEY))
        ]);
        const cursorSettings = new Map([
            [MANUAL_GAME_ID_CURSOR_KEY, manualGameCursor],
            [PLAYTHROUGH_ID_CURSOR_KEY, playthroughCursor]
        ]);
        const cursorRecords = getIdCursorRecords(games, playthroughs, cursorSettings);

        gamesStore.clear();
        playthroughsStore.clear();
        games.forEach(record => gamesStore.put(record));
        playthroughs.forEach(record => playthroughsStore.put(record));
        cursorRecords.forEach(record => settingsStore.put(record));
        await transactionDone;
        return cursorRecords;
    } catch (error) {
        await abortFailedTransaction(transaction, transactionDone);
        throw error;
    }
}

function removeTrackedGameFromMemory(games, playthroughs, gameId) {
    let didChange = games.delete(gameId);
    playthroughs.forEach((playthrough, playthroughId) => {
        if (playthrough.game_id !== gameId) return;
        playthroughs.delete(playthroughId);
        didChange = true;
    });
    return didChange;
}

function normalizeGameRecord(record) {
    const id = Number(record.id);
    if (!Number.isSafeInteger(id)) {
        throw new Error(`Invalid game ID: ${record.id}`);
    }

    return {
        id,
        title: record.title || 'Loading...',
        cover_url: record.cover_url ?? null,
        screenshot_url: record.screenshot_url ?? null,
        summary: record.summary ?? null,
        first_release_date: record.first_release_date ?? null,
        section: record.section,
        genres: normalizeJsonText(record.genres),
        developers: normalizeJsonText(record.developers),
        last_metadata_refresh: record.last_metadata_refresh ?? 0,
        platforms: normalizeJsonText(record.platforms),
        trailer_youtube_id: record.trailer_youtube_id ?? null,
        user_rating: record.user_rating ?? null,
        critic_rating: record.critic_rating ?? null,
        store_links: normalizeJsonText(record.store_links),
        is_hidden: record.is_hidden ?? 0,
        is_playing: record.is_playing ?? 0,
        notes: record.notes ?? null,
        dlcs: normalizeJsonText(record.dlcs),
        themes: normalizeJsonText(record.themes),
        game_modes: normalizeJsonText(record.game_modes),
        alternative_names: normalizeJsonText(record.alternative_names),
        igdb_unavailable: record.igdb_unavailable === 1 ? 1 : 0
    };
}

function parseBackupId(value, { positive = false } = {}) {
    // Version 1 accepts decimal strings for backup compatibility.
    if (
        typeof value !== 'number' &&
        !(typeof value === 'string' && /^-?[1-9]\d*$/.test(value))
    ) {
        throw new Error('Backup contains an invalid record ID');
    }
    const id = Number(value);
    if (!Number.isSafeInteger(id) || id === 0 || (positive && id < 0)) {
        throw new Error('Backup contains an invalid record ID');
    }
    return id;
}

function prepareTrackedDataRestore(games, playthroughs) {
    const nextGames = new Map();
    const nextPlaythroughs = new Map();
    const playthroughIdentities = new Set();

    games.forEach(game => {
        const record = normalizeGameRecord({ ...game, id: parseBackupId(game?.id) });
        if (nextGames.has(record.id)) {
            throw new Error(`Backup contains duplicate game ID ${record.id}`);
        }
        nextGames.set(record.id, record);
    });
    playthroughs.forEach(playthrough => {
        const record = {
            id: parseBackupId(playthrough?.id, { positive: true }),
            game_id: parseBackupId(playthrough?.game_id),
            date_finished: normalizePlaythroughFinishDate(playthrough.date_finished),
            platform: playthrough.platform
        };
        if (
            !Number.isSafeInteger(record.id) ||
            !Number.isSafeInteger(record.game_id) ||
            (record.date_finished !== null && !Number.isFinite(record.date_finished))
        ) {
            throw new Error('Backup contains an invalid playthrough record');
        }
        if (!nextGames.has(record.game_id)) {
            throw new Error(`Backup playthrough references unknown game ${record.game_id}`);
        }

        const playthroughIdentity = getPlaythroughIdentity(record);
        if (nextPlaythroughs.has(record.id)) {
            throw new Error(`Backup contains duplicate playthrough ID ${record.id}`);
        }
        if (playthroughIdentities.has(playthroughIdentity)) {
            throw new Error('Backup contains duplicate playthrough records');
        }

        nextPlaythroughs.set(record.id, record);
        playthroughIdentities.add(playthroughIdentity);
    });

    return {
        games: Array.from(nextGames.values()),
        playthroughs: Array.from(nextPlaythroughs.values())
    };
}

function getGameMetadataFields(game) {
    return {
        title: game.title,
        cover_url: game.cover_url ?? null,
        screenshot_url: game.screenshot_url ?? null,
        summary: game.summary ?? null,
        first_release_date: game.first_release_date ?? null,
        genres: JSON.stringify(game.genres || []),
        developers: JSON.stringify(game.developers || []),
        platforms: JSON.stringify(game.platforms || []),
        trailer_youtube_id: game.trailer_youtube_id ?? null,
        user_rating: game.user_rating ?? null,
        critic_rating: game.critic_rating ?? null,
        store_links: JSON.stringify(game.store_links || []),
        dlcs: JSON.stringify(game.dlcs || []),
        themes: JSON.stringify(game.themes || []),
        game_modes: JSON.stringify(game.game_modes || []),
        alternative_names: JSON.stringify(game.alternative_names || [])
    };
}

export class DatabaseManager {
    constructor() {
        this.db = null;
        this.initialized = false;
        this.storageUsed = 'IndexedDB';
        this.isDeleting = false;
        this.onBlockedHandler = null;

        this.games = new Map();
        this.playthroughs = new Map();
        this.settings = new Map();
        this.metadataCache = new Map();
        this.trackedDataRevision = 0;
        this.activeWrites = new Set();
    }

    async init() {
        if (this.initialized) return;

        this.db = await openDatabase(() => {
            if (this.onBlockedHandler) this.onBlockedHandler();
        });
        this.db.onversionchange = () => {
            this.db?.close();
            this.db = null;
            this.initialized = false;
        };

        await this.reload();
        this.initialized = true;
    }

    async reload() {
        if (!this.db || this.isDeleting) return false;
        await this.flush();
        const [games, playthroughs, settings, metadata] = await runTransaction(
            this.requireDatabase(), ALL_STORES, 'readonly', getStore => Promise.all(
                ALL_STORES.map(name => requestToPromise(getStore(name).getAll()))
            )
        );
        this.games = new Map(games.map(game => [game.id, game]));
        this.playthroughs = new Map(playthroughs.map(playthrough => [playthrough.id, playthrough]));
        this.settings = new Map(settings.map(setting => [setting.key, setting]));
        this.metadataCache = new Map(metadata.map(entry => [entry.id, entry]));
        this.trackedDataRevision += 1;
        return true;
    }

    requireDatabase() {
        if (!this.db) {
            throw new Error('Failed to execute IndexedDB operation: database is not open.');
        }
        return this.db;
    }

    trackWrite(operation) {
        if (this.isDeleting) {
            return Promise.reject(new Error('The local database is being deleted.'));
        }
        const write = Promise.resolve().then(operation);
        this.activeWrites.add(write);
        write.then(
            () => this.activeWrites.delete(write),
            error => {
                this.activeWrites.delete(write);
                this.reportWriteError(error);
            }
        );
        return write;
    }

    hasTrackedGame(id) {
        return this.games.has(Number(id));
    }

    hasTrackedGames() {
        for (const game of this.games.values()) {
            if (game.section === 'library' || game.section === 'wishlist') return true;
        }
        return false;
    }

    getTrackedDataRevision() {
        return this.trackedDataRevision;
    }

    hasPlayingGames() {
        for (const game of this.games.values()) {
            if (game.section === 'library' && game.is_hidden === 0 && game.is_playing === 1) {
                return true;
            }
        }
        return false;
    }

    getTrackedGame(id) {
        return cloneRecord(this.games.get(Number(id)));
    }

    getAllTrackedGames() {
        return Array.from(this.games.values(), cloneRecord);
    }

    getTrackedGamesBySection(section) {
        return Array.from(this.games.values())
            .filter(game => game.section === section)
            .map(cloneRecord);
    }

    getTrackedGameSections() {
        return Array.from(this.games.values())
            .filter(game => game.section === 'library' || game.section === 'wishlist')
            .map(game => ({ id: game.id, section: game.section }));
    }

    getLibraryGamesWithPlaythroughStatus() {
        const beatenGameIds = new Set(
            Array.from(this.playthroughs.values(), playthrough => playthrough.game_id)
        );
        return this.getTrackedGamesBySection('library').map(game => ({
            ...game,
            has_playthroughs: beatenGameIds.has(game.id) ? 1 : 0
        }));
    }

    getLibraryPlaythroughs() {
        return Array.from(this.playthroughs.values())
            .filter(playthrough => {
                const game = this.games.get(playthrough.game_id);
                return game?.section === 'library' && game.is_hidden === 0;
            })
            .map(playthrough => ({
                game_id: playthrough.game_id,
                date_finished: playthrough.date_finished,
                platform: playthrough.platform
            }));
    }

    getLibraryGames(tab) {
        const visibleGames = Array.from(this.games.values())
            .filter(game => game.section === 'library' && game.is_hidden === 0);

        if (tab === 'playing') {
            return visibleGames
                .filter(game => game.is_playing === 1)
                .sort(compareTitles)
                .map(cloneRecord);
        }

        if (tab === 'backlog') {
            const beatenGameIds = new Set(
                Array.from(this.playthroughs.values(), playthrough => playthrough.game_id)
            );
            return visibleGames
                .filter(game => !beatenGameIds.has(game.id))
                .sort(compareTitles)
                .map(cloneRecord);
        }

        if (tab === 'beaten') {
            const playthroughStats = new Map();
            this.playthroughs.forEach(playthrough => {
                const current = playthroughStats.get(playthrough.game_id);
                const dateFinished = normalizePlaythroughFinishDate(playthrough.date_finished);
                let firstPlaythrough = current?.firstPlaythrough ?? null;
                if (
                    hasKnownPlaythroughDate(dateFinished) &&
                    (!hasKnownPlaythroughDate(firstPlaythrough) || dateFinished < firstPlaythrough)
                ) {
                    firstPlaythrough = dateFinished;
                }
                playthroughStats.set(playthrough.game_id, {
                    count: (current?.count || 0) + 1,
                    firstPlaythrough
                });
            });

            return visibleGames
                .filter(game => playthroughStats.has(game.id))
                .map(game => {
                    const stats = playthroughStats.get(game.id);
                    return {
                        ...game,
                        playthrough_count: stats.count,
                        first_playthrough: stats.firstPlaythrough
                    };
                })
                .sort((a, b) => (
                    comparePlaythroughDatesDescending(a.first_playthrough, b.first_playthrough) ||
                    compareTitles(a, b)
                ));
        }

        if (tab === 'hidden') {
            return Array.from(this.games.values())
                .filter(game => game.section === 'library' && game.is_hidden === 1)
                .sort(compareTitles)
                .map(cloneRecord);
        }

        return [];
    }

    getWishlistGames(tab = null, nowSeconds = Math.floor(Date.now() / 1000)) {
        const games = Array.from(this.games.values())
            .filter(game => game.section === 'wishlist');

        if (tab === 'upcoming') {
            return games
                .filter(game => (
                    game.id >= 0 &&
                    !isIgdbUnavailableGame(game) &&
                    (game.first_release_date === null || game.first_release_date > nowSeconds)
                ))
                .sort((a, b) => {
                    if (a.first_release_date === null && b.first_release_date !== null) return 1;
                    if (a.first_release_date !== null && b.first_release_date === null) return -1;
                    return (a.first_release_date ?? 0) - (b.first_release_date ?? 0) || compareTitles(a, b);
                })
                .map(cloneRecord);
        }

        if (tab === 'released') {
            return games
                .filter(game => (
                    game.id < 0 ||
                    isIgdbUnavailableGame(game) ||
                    (game.first_release_date !== null && game.first_release_date <= nowSeconds)
                ))
                .sort((a, b) => {
                    const aHasNoReleaseMetadata = a.id < 0 || isIgdbUnavailableGame(a);
                    const bHasNoReleaseMetadata = b.id < 0 || isIgdbUnavailableGame(b);
                    if (aHasNoReleaseMetadata !== bHasNoReleaseMetadata) {
                        return aHasNoReleaseMetadata ? 1 : -1;
                    }
                    if (aHasNoReleaseMetadata) return compareTitles(a, b);
                    return b.first_release_date - a.first_release_date || compareTitles(a, b);
                })
                .map(cloneRecord);
        }

        return games.map(cloneRecord);
    }

    getNotes(section = null) {
        return Array.from(this.games.values())
            .filter(game => section ? game.section === section : Boolean(game.notes))
            .map(game => ({ notes: game.notes }));
    }

    getAllPlaythroughs() {
        return Array.from(this.playthroughs.values(), cloneRecord);
    }

    getPlaythroughsForGame(gameId) {
        const numericGameId = Number(gameId);
        return Array.from(this.playthroughs.values())
            .filter(playthrough => playthrough.game_id === numericGameId)
            .sort((a, b) => {
                const dateOrder = comparePlaythroughDatesDescending(
                    a.date_finished,
                    b.date_finished
                );
                if (dateOrder !== 0) return dateOrder;
                return Number(b.id) - Number(a.id);
            })
            .map(cloneRecord);
    }

    getMatchingPlaythrough(gameId, dateFinished, platform) {
        const normalizedDateFinished = normalizePlaythroughFinishDate(dateFinished);
        if (normalizedDateFinished !== null && !Number.isFinite(normalizedDateFinished)) {
            return null;
        }

        const identity = getPlaythroughIdentity({
            game_id: gameId,
            date_finished: normalizedDateFinished,
            platform
        });
        const match = Array.from(this.playthroughs.values())
            .find(playthrough => getPlaythroughIdentity(playthrough) === identity);
        return cloneRecord(match);
    }

    getSetting(key) {
        return this.settings.get(key)?.value ?? null;
    }

    getMetadataEntry(id) {
        return cloneRecord(this.metadataCache.get(Number(id)));
    }

    saveTrackedGame(game, section, metadataRefreshedAt = Math.floor(Date.now() / 1000)) {
        return this.trackWrite(async () => {
            const record = await saveTrackedGameRecord(
                this.requireDatabase(),
                game,
                section,
                metadataRefreshedAt
            );
            this.games.set(record.id, record);
            this.trackedDataRevision += 1;
            return cloneRecord(record);
        });
    }

    async createManualGame(title) {
        const normalizedTitle = String(title ?? '').trim();
        if (!normalizedTitle) {
            throw new Error('A manual game must have a title');
        }
        if (normalizedTitle.length > MANUAL_GAME_TITLE_MAX_LENGTH) {
            throw new Error(`A manual game title cannot exceed ${MANUAL_GAME_TITLE_MAX_LENGTH} characters`);
        }

        return this.trackWrite(async () => {
            const record = await insertManualGameRecord(
                this.requireDatabase(),
                normalizedTitle
            );
            this.games.set(record.id, record);
            this.settings.set(MANUAL_GAME_ID_CURSOR_KEY, {
                key: MANUAL_GAME_ID_CURSOR_KEY,
                value: record.id
            });
            this.trackedDataRevision += 1;
            return cloneRecord(record);
        });
    }

    updateTrackedGame(id, changes) {
        const numericId = Number(id);
        return this.trackWrite(async () => {
            const updated = await updateTrackedGameRecord(
                this.requireDatabase(),
                numericId,
                changes
            );
            if (!updated) {
                if (this.games.delete(numericId)) this.trackedDataRevision += 1;
                return false;
            }
            this.games.set(numericId, updated);
            this.trackedDataRevision += 1;
            return true;
        });
    }

    updateTrackedGameMetadata(game, metadataRefreshedAt = Math.floor(Date.now() / 1000)) {
        return this.updateTrackedGame(game.id, {
            ...getGameMetadataFields(game),
            last_metadata_refresh: metadataRefreshedAt,
            igdb_unavailable: 0
        });
    }

    markTrackedGameIgdbUnavailable(id, metadataRefreshedAt = Math.floor(Date.now() / 1000)) {
        const numericId = Number(id);
        const changes = {
            title: 'Loading...',
            cover_url: null,
            screenshot_url: null,
            summary: null,
            first_release_date: null,
            genres: [],
            developers: [],
            platforms: [],
            trailer_youtube_id: null,
            user_rating: null,
            critic_rating: null,
            store_links: [],
            dlcs: [],
            themes: [],
            game_modes: [],
            alternative_names: [],
            last_metadata_refresh: metadataRefreshedAt,
            igdb_unavailable: 1
        };
        return this.trackWrite(async () => {
            const updated = await updateTrackedGameRecord(
                this.requireDatabase(),
                numericId,
                changes,
                { deleteMetadata: true }
            );
            if (!updated) {
                this.games.delete(numericId);
                this.metadataCache.delete(numericId);
                return false;
            }
            this.games.set(numericId, updated);
            this.metadataCache.delete(numericId);
            this.trackedDataRevision += 1;
            return true;
        });
    }

    async deleteTrackedGame(id) {
        const numericId = Number(id);
        return this.trackWrite(async () => {
            const deletedPlaythroughIds = await deleteTrackedGameRecord(
                this.requireDatabase(),
                numericId
            );
            if (removeTrackedGameFromMemory(this.games, this.playthroughs, numericId)) {
                this.trackedDataRevision += 1;
            }
            return deletedPlaythroughIds;
        });
    }

    async addPlaythrough(gameId, dateFinished, platform) {
        const numericGameId = Number(gameId);
        const normalizedDateFinished = normalizePlaythroughFinishDate(dateFinished);
        if (normalizedDateFinished !== null && !Number.isFinite(normalizedDateFinished)) {
            throw new Error(`Invalid finish date: ${dateFinished}`);
        }

        return this.trackWrite(async () => {
            const result = await insertPlaythroughRecord(
                this.requireDatabase(),
                numericGameId,
                normalizedDateFinished,
                platform
            );

            if (result.status === 'missing-game') {
                if (removeTrackedGameFromMemory(this.games, this.playthroughs, numericGameId)) {
                    this.trackedDataRevision += 1;
                }
                return null;
            }

            const previous = this.playthroughs.get(result.record.id);
            this.playthroughs.set(result.record.id, result.record);
            const currentCursor = getPlaythroughIdCursor(
                [],
                this.settings.get(PLAYTHROUGH_ID_CURSOR_KEY)?.value
            );
            if (result.record.id > currentCursor) {
                this.settings.set(PLAYTHROUGH_ID_CURSOR_KEY, {
                    key: PLAYTHROUGH_ID_CURSOR_KEY,
                    value: result.record.id
                });
            }
            if (result.status === 'existing') {
                if (!previous) this.trackedDataRevision += 1;
                return null;
            }
            this.trackedDataRevision += 1;
            return result.record.id;
        });
    }

    deletePlaythrough(id) {
        const numericId = Number(id);
        return this.trackWrite(async () => {
            const deleted = await deletePlaythroughRecord(
                this.requireDatabase(),
                numericId
            );
            if (!deleted) {
                if (this.playthroughs.delete(numericId)) this.trackedDataRevision += 1;
                return false;
            }
            this.playthroughs.delete(numericId);
            this.trackedDataRevision += 1;
            return true;
        });
    }

    setSetting(key, value) {
        const setting = { key, value };
        this.settings.set(key, setting);
        return this.trackWrite(async () => {
            await putSettingRecords(this.requireDatabase(), [setting]);
            this.settings.set(key, setting);
        });
    }

    setSettings(entries) {
        const settings = Object.entries(entries).map(([key, value]) => ({ key, value }));
        settings.forEach(setting => this.settings.set(setting.key, setting));
        return this.trackWrite(async () => {
            await putSettingRecords(this.requireDatabase(), settings);
            settings.forEach(setting => this.settings.set(setting.key, setting));
        });
    }

    cacheGameDetails(games, fetchedAt) {
        const entries = games.flatMap(game => {
            if (!game || !Number.isSafeInteger(game.id) || game.id <= 0) return [];
            return [{
                id: game.id,
                metadata: JSON.stringify(game),
                fetched_at: fetchedAt
            }];
        });
        return this.trackWrite(async () => {
            await putMetadataRecords(this.requireDatabase(), entries);
            entries.forEach(entry => this.metadataCache.set(entry.id, entry));
        });
    }

    deleteMetadataEntry(id) {
        const numericId = Number(id);
        return this.trackWrite(async () => {
            await deleteMetadataRecords(this.requireDatabase(), [numericId]);
            this.metadataCache.delete(numericId);
        });
    }

    pruneMetadataBefore(cutoff) {
        const expiredIds = Array.from(this.metadataCache)
            .filter(([, entry]) => entry.fetched_at < cutoff)
            .map(([id]) => id);
        return this.trackWrite(async () => {
            await deleteMetadataRecords(this.requireDatabase(), expiredIds);
            expiredIds.forEach(id => this.metadataCache.delete(id));
        });
    }

    async restoreTrackedData(games, playthroughs) {
        await this.flush();
        const prepared = prepareTrackedDataRestore(games, playthroughs);
        const cursorRecords = await this.persistTrackedDataRestore(
            prepared.games,
            prepared.playthroughs
        );
        this.games = new Map(prepared.games.map(record => [record.id, record]));
        this.playthroughs = new Map(prepared.playthroughs.map(record => [record.id, record]));
        cursorRecords.forEach(record => this.settings.set(record.key, record));
        this.trackedDataRevision += 1;
    }

    async persistTrackedDataRestore(games, playthroughs) {
        if (!this.db) {
            throw new Error('Failed to execute IndexedDB operation: database is not open.');
        }
        return replaceTrackedDataRecords(this.db, games, playthroughs);
    }

    async flush() {
        while (this.activeWrites.size > 0) {
            await Promise.all(Array.from(this.activeWrites));
        }
    }

    reportWriteError(error) {
        console.error('Failed to save data to IndexedDB:', error);
        if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
            window.dispatchEvent(new CustomEvent('database-save-error', { detail: error }));
        }
    }

    async deleteDatabase() {
        this.isDeleting = true;
        await this.flush().catch(() => {});

        if (this.db) {
            this.db.close();
            this.db = null;
        }

        try {
            await new Promise((resolve, reject) => {
                const request = indexedDB.deleteDatabase(DB_NAME);
                request.onsuccess = () => resolve();
                request.onerror = () => reject(
                    request.error || new Error('Failed to delete IndexedDB')
                );
                request.onblocked = () => {
                    console.warn('IndexedDB deletion is blocked by another GameTracker tab or window.');
                    if (this.onBlockedHandler) this.onBlockedHandler();
                };
            });
            this.games.clear();
            this.playthroughs.clear();
            this.settings.clear();
            this.metadataCache.clear();
            this.trackedDataRevision += 1;
            this.initialized = false;
            this.isDeleting = false;
        } catch (error) {
            this.isDeleting = false;
            this.initialized = false;
            await this.init();
            throw error;
        }
    }
}

export const dbManager = new DatabaseManager();
export {
    DB_VERSION,
    MANUAL_GAME_TITLE_MAX_LENGTH,
    comparePlaythroughDatesDescending,
    compareTitles,
    getGameDisplayTitle,
    hasKnownPlaythroughDate,
    isIgdbUnavailableGame,
    parseBackupId,
    prepareTrackedDataRestore
};
