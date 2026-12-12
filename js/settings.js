import { dbManager, parseBackupId, prepareTrackedDataRestore } from './database.js';
import {
    appFeatures,
    customAlert,
    customConfirm,
    elements,
    isMobileDevice,
    MANUAL_METADATA_REFRESH_STORAGE_KEY
} from './core.js';

const BACKUP_VERSION = 1;
const GAME_TRACKER_LOCAL_STORAGE_KEYS = Object.freeze([
    'deku_deals_notice_seen',
    'discover_cache',
    'last_playthrough_platform',
    MANUAL_METADATA_REFRESH_STORAGE_KEY
]);
const GAME_TRACKER_DATA_CACHE_NAMES = Object.freeze([
    'game-covers-cache',
    'game-banners-cache',
    'tracked-game-covers-cache',
    'tracked-game-banners-cache'
]);
const TRACKED_GAME_SECTIONS = new Set(['library', 'wishlist']);
const BACKUP_ERROR_CATEGORIES = Object.freeze({
    SAVE_FAILED: 'SAVE_FAILED',
    FILE_READ_FAILED: 'FILE_READ_FAILED',
    INVALID_FILE: 'INVALID_FILE',
    UNSUPPORTED_VERSION: 'UNSUPPORTED_VERSION',
    INVALID_DATA: 'INVALID_DATA',
    RESTORE_FAILED: 'RESTORE_FAILED'
});
const BACKUP_ERROR_MESSAGES = Object.freeze({
    [BACKUP_ERROR_CATEGORIES.SAVE_FAILED]: "Couldn't save the backup. Keep GameTracker open and try again.",
    [BACKUP_ERROR_CATEGORIES.FILE_READ_FAILED]: "Couldn't read the backup file. Try selecting it again.",
    [BACKUP_ERROR_CATEGORIES.INVALID_FILE]: "The file doesn't look like a valid GameTracker backup.",
    [BACKUP_ERROR_CATEGORIES.UNSUPPORTED_VERSION]: 'The backup uses an unsupported GameTracker format.',
    [BACKUP_ERROR_CATEGORIES.INVALID_DATA]: 'The backup contains invalid or incomplete data.',
    [BACKUP_ERROR_CATEGORIES.RESTORE_FAILED]: "Couldn't restore the backup. Try again."
});
const BACKUP_COUNTER_SETTING_KEYS = Object.freeze({
    added_games: 'backup_added_game_ids',
    added_playthroughs: 'backup_added_playthrough_ids'
});
const BACKUP_REMINDER_THRESHOLD = 5;

class BackupOperationError extends Error {
    constructor(category, cause) {
        super(BACKUP_ERROR_MESSAGES[category]);
        this.name = 'BackupOperationError';
        this.category = category;
        if (cause !== undefined) this.cause = cause;
    }
}

function createBackupOperationError(category, cause) {
    return cause instanceof BackupOperationError
        ? cause
        : new BackupOperationError(category, cause);
}

function normalizeBackupOperationError(error, fallbackCategory) {
    return error instanceof BackupOperationError
        ? error
        : createBackupOperationError(fallbackCategory, error);
}

function getBackupErrorPresentation(error, fallbackCategory) {
    const backupError = normalizeBackupOperationError(error, fallbackCategory);
    return {
        category: backupError.category,
        title: backupError.category === BACKUP_ERROR_CATEGORIES.SAVE_FAILED
            ? 'Backup Save Failed'
            : 'Restore Failed',
        message: BACKUP_ERROR_MESSAGES[backupError.category],
        cause: backupError.cause ?? backupError
    };
}

async function showBackupFailure(
    error,
    fallbackCategory,
    { showAlert = customAlert, logError = console.error } = {}
) {
    const presentation = getBackupErrorPresentation(error, fallbackCategory);
    logError(
        `Backup operation failed (${presentation.category}):`,
        presentation.cause
    );
    await showAlert(presentation.message, {
        title: presentation.title,
        icon: 'error',
        type: 'error'
    });
}

function createBackupData(games, playthroughs, exportedAt = new Date()) {
    const exportedGames = games.map(g => {
        const gameData = {
            id: g.id,
            section: g.section,
            is_hidden: g.is_hidden,
            is_playing: g.is_playing,
            notes: g.notes
        };
        if (g.igdb_unavailable === 1) gameData.igdb_unavailable = 1;
        if (g.id < 0) {
            gameData.title = g.title;
        }
        return gameData;
    });

    const exportedPlaythroughs = playthroughs.map(playthrough => ({
        id: playthrough.id,
        game_id: playthrough.game_id,
        date_finished: formatBackupPlaythroughDate(playthrough.date_finished),
        platform: playthrough.platform
    }));

    return {
        version: BACKUP_VERSION,
        exported_at: exportedAt.toISOString(),
        games: exportedGames,
        playthroughs: exportedPlaythroughs
    };
}

function hasBackupFileShape(data) {
    return data !== null &&
        typeof data === 'object' &&
        !Array.isArray(data) &&
        Object.hasOwn(data, 'version') &&
        Array.isArray(data.games) &&
        Array.isArray(data.playthroughs);
}

function isOptionalBackupString(value) {
    return value === undefined || value === null || typeof value === 'string';
}

function isOptionalBackupFlag(value) {
    return value === undefined || value === null || value === 0 || value === 1;
}

function parseBackupPlaythroughs(playthroughs) {
    const playthroughIds = new Set();
    return playthroughs.map(playthrough => {
        const id = parseBackupId(playthrough?.id, { positive: true });
        const gameId = parseBackupId(playthrough?.game_id);
        if (
            playthrough === null ||
            typeof playthrough !== 'object' ||
            Array.isArray(playthrough) ||
            typeof playthrough.platform !== 'string'
        ) {
            throw new Error('Backup contains an invalid playthrough record');
        }
        if (playthroughIds.has(id)) {
            throw new Error(`Backup contains duplicate playthrough ID ${id}`);
        }
        playthroughIds.add(id);

        return {
            id,
            game_id: gameId,
            date_finished: parseBackupPlaythroughDate(playthrough.date_finished),
            platform: playthrough.platform
        };
    });
}

function createRestoreGameRecords(games) {
    const gameIds = new Set();
    return games.map(game => {
        const id = parseBackupId(game?.id);
        if (
            game === null ||
            typeof game !== 'object' ||
            Array.isArray(game) ||
            !TRACKED_GAME_SECTIONS.has(game.section) ||
            !isOptionalBackupString(game.title) ||
            !isOptionalBackupString(game.notes) ||
            !isOptionalBackupFlag(game.is_hidden) ||
            !isOptionalBackupFlag(game.is_playing) ||
            !isOptionalBackupFlag(game.igdb_unavailable) ||
            (id < 0 && (typeof game.title !== 'string' || !game.title.trim()))
        ) {
            throw new Error('Backup contains an invalid game record');
        }
        if (gameIds.has(id)) {
            throw new Error(`Backup contains duplicate game ID ${id}`);
        }
        gameIds.add(id);

        return {
            id,
            title: game.title || 'Loading...',
            section: game.section,
            is_hidden: game.is_hidden,
            is_playing: game.is_playing,
            notes: game.notes,
            ...(game.igdb_unavailable === 1 ? { igdb_unavailable: 1 } : {})
        };
    });
}

function prepareBackupRestoreData(data) {
    if (!hasBackupFileShape(data)) {
        throw createBackupOperationError(
            BACKUP_ERROR_CATEGORIES.INVALID_FILE,
            new Error('Invalid backup format.')
        );
    }
    if (data.version !== BACKUP_VERSION) {
        throw createBackupOperationError(
            BACKUP_ERROR_CATEGORIES.UNSUPPORTED_VERSION,
            new Error(`Unsupported backup version: ${data.version}`)
        );
    }

    try {
        return prepareTrackedDataRestore(
            createRestoreGameRecords(data.games),
            parseBackupPlaythroughs(data.playthroughs)
        );
    } catch (error) {
        throw createBackupOperationError(BACKUP_ERROR_CATEGORIES.INVALID_DATA, error);
    }
}

function parseBackupFileText(contents) {
    let data;
    try {
        data = JSON.parse(contents);
    } catch (error) {
        throw createBackupOperationError(BACKUP_ERROR_CATEGORIES.INVALID_FILE, error);
    }
    return prepareBackupRestoreData(data);
}

function setupDiscoverPlatformSettings() {
    const savedPlatforms = loadDiscoverPlatformsSetting();
    const checkboxes = document.querySelectorAll('input[name="discover_platform"]');

    checkboxes.forEach(cb => {
        if (savedPlatforms.includes(cb.value)) {
            cb.checked = true;
        }
        cb.addEventListener('change', () => {
            const selected = Array.from(checkboxes)
                .filter(c => c.checked)
                .map(c => c.value);
            saveDiscoverPlatformsSetting(selected);

            try {
                localStorage.removeItem('discover_cache');
            } catch {}
        });
        cb.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                cb.checked = !cb.checked;
                cb.dispatchEvent(new Event('change'));
            }
        });
    });
}

function setupManualMetadataRefreshButton() {
    const refreshButton = document.getElementById('btn-refresh-game-data');
    if (!refreshButton) return;

    const btnText = document.getElementById('refresh-game-data-btn-text');
    let lastRefresh = null;
    try {
        lastRefresh = localStorage.getItem(MANUAL_METADATA_REFRESH_STORAGE_KEY);
    } catch {}
    appFeatures.applyManualMetadataRefreshCooldown(
        refreshButton,
        btnText,
        lastRefresh
    );

    refreshButton.addEventListener('click', () => {
        appFeatures.refreshTrackedGameMetadata(true);
    });
}

function setupBackupSaveHandler({
    waitForWrites = () => dbManager.flush(),
    hasBackupData = hasTrackedGames,
    getTrackedGames = () => dbManager.getAllTrackedGames(),
    getPlaythroughs = () => dbManager.getAllPlaythroughs(),
    saveFile = shareOrDownloadFile,
    onSaved = resetBackupCounters,
    showFailure = showBackupFailure
} = {}) {
    elements.btnSaveBackup.addEventListener('click', async () => {
        try {
            await waitForWrites();
            if (!hasBackupData()) {
                updateSaveBackupButtonState();
                return;
            }

            const trackedGames = getTrackedGames();
            const playthroughs = getPlaythroughs();

            const exportedAt = new Date();
            const backupData = createBackupData(trackedGames, playthroughs, exportedAt);

            const dataStr = JSON.stringify(backupData, null, 2);
            const backupSaved = await saveFile(
                dataStr,
                'text/plain',
                getBackupFileName(exportedAt)
            );
            if (backupSaved) {
                onSaved();
            }
        } catch (e) {
            await showFailure(e, BACKUP_ERROR_CATEGORIES.SAVE_FAILED);
        }
    });
}

function setupBackupRestoreHandler({
    createFileReader = () => new FileReader(),
    parseFile = parseBackupFileText,
    restoreData = restoreBackupData,
    hasBackupData = hasTrackedGames,
    confirmOverwrite = customConfirm,
    showFailure = showBackupFailure
} = {}) {
    elements.btnRestoreBackup.addEventListener('click', () => elements.restoreBackupFile.click());
    elements.restoreBackupFile.addEventListener('change', (e) => {
        const file = e.target.files?.[0];
        if (!file) return;

        const clearFileSelection = () => {
            elements.restoreBackupFile.value = '';
        };
        const reader = createFileReader();
        reader.onload = async (event) => {
            try {
                const prepared = parseFile(event.target.result);

                const shouldRestore = !hasBackupData() || await confirmOverwrite(
                    'WARNING: Restoring this backup will overwrite your current library, wishlist, playthroughs, and notes. This cannot be undone!',
                    {
                        title: 'Overwrite Existing Data?',
                        icon: 'warning',
                        type: 'warning',
                        confirmText: 'Overwrite',
                        cancelText: 'Cancel'
                    }
                );
                if (shouldRestore) {
                    await restoreData(prepared);
                }
            } catch (err) {
                await showFailure(err, BACKUP_ERROR_CATEGORIES.RESTORE_FAILED);
            } finally {
                clearFileSelection();
            }
        };
        reader.onerror = async () => {
            try {
                await showFailure(
                    reader.error || new Error('FileReader failed without an error.'),
                    BACKUP_ERROR_CATEGORIES.FILE_READ_FAILED
                );
            } finally {
                clearFileSelection();
            }
        };
        reader.onabort = clearFileSelection;
        try {
            reader.readAsText(file);
        } catch (error) {
            clearFileSelection();
            void showFailure(error, BACKUP_ERROR_CATEGORIES.FILE_READ_FAILED);
        }
    });
}

function setupDeleteAllDataHandler() {
    elements.btnDeleteAllData.addEventListener('click', async () => {
        if (await customConfirm(
            'WARNING: This will permanently delete all local data, including games, ' +
                'playthroughs, notes, and settings. This cannot be undone!',
            {
                title: 'Delete All Data?',
                icon: 'delete_forever',
                type: 'error',
                confirmText: 'Delete',
                cancelText: 'Cancel'
            }
        )) {
            try {
                dbManager.onBlockedHandler = async () => {
                    await customAlert(
                        'Data deletion is blocked because the app is open in another tab. ' +
                            'Close all other GameTracker tabs and try again.',
                        {
                            title: 'Deletion Failed',
                            icon: 'warning',
                            type: 'warning'
                        }
                    );
                };

                await dbManager.deleteDatabase();
                await clearGameTrackerBrowserData();

                await customAlert('All local data has been deleted.', {
                    title: 'Deletion Successful',
                    icon: 'check_circle',
                    type: 'success'
                });
                window.location.reload();
            } catch (err) {
                console.error('Failed to delete data:', err);
                await customAlert("Couldn't delete all local data. Try clearing site data in your browser.", {
                    title: 'Deletion Failed',
                    icon: 'error',
                    type: 'error'
                });
            } finally {
                dbManager.onBlockedHandler = null;
            }
        }
    });
}

function getLocalStorageSafely() {
    try {
        return globalThis.localStorage;
    } catch {
        return null;
    }
}

async function clearGameTrackerBrowserData({
    storage = getLocalStorageSafely(),
    cacheStorage = globalThis.caches
} = {}) {
    GAME_TRACKER_LOCAL_STORAGE_KEYS.forEach(key => {
        try {
            storage?.removeItem(key);
        } catch {}
    });

    if (cacheStorage?.delete) {
        await Promise.all(
            GAME_TRACKER_DATA_CACHE_NAMES.map(cacheName => cacheStorage.delete(cacheName))
        );
    }
}

function setupAppVersionDisplay() {
    const versionElement = document.getElementById('app-version');
    if (!versionElement) return;

    const appVersion = globalThis.GAMETRACKER_VERSION;
    versionElement.textContent = typeof appVersion === 'string' && appVersion
        ? appVersion
        : 'Missing';
}

function setupSettingsPanel() {
    setupDiscoverPlatformSettings();
    setupManualMetadataRefreshButton();
    setupBackupSaveHandler();
    setupBackupRestoreHandler();
    setupDeleteAllDataHandler();
    setupAppVersionDisplay();

    updateBackupReminderUI();
}

function getBackupFileName(date = new Date()) {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return `gametracker-backup-${year}-${month}-${day}.txt`;
}

function formatBackupPlaythroughDate(timestampSeconds) {
    if (timestampSeconds === null) return null;

    const date = new Date(Number(timestampSeconds) * 1000);
    if (Number.isNaN(date.getTime())) {
        throw new Error(`Invalid finish date: ${timestampSeconds}`);
    }

    const year = String(date.getUTCFullYear()).padStart(4, '0');
    const month = String(date.getUTCMonth() + 1).padStart(2, '0');
    const day = String(date.getUTCDate()).padStart(2, '0');
    return `${year}${month}${day}`;
}

function parseBackupPlaythroughDate(value) {
    if (value === null) return null;

    if (typeof value !== 'string' || !/^\d{8}$/.test(value)) {
        throw new Error(`Invalid finish date: ${value}. Expected YYYYMMDD.`);
    }

    const year = Number(value.slice(0, 4));
    const month = Number(value.slice(4, 6));
    const day = Number(value.slice(6, 8));
    const date = new Date(Date.UTC(year, month - 1, day));

    if (
        date.getUTCFullYear() !== year ||
        date.getUTCMonth() + 1 !== month ||
        date.getUTCDate() !== day
    ) {
        throw new Error(`Invalid finish date: ${value}`);
    }

    return Math.floor(date.getTime() / 1000);
}

async function shareOrDownloadFile(content, contentType, fileName) {
    if (
        isMobileDevice() &&
        typeof File === 'function' &&
        typeof navigator.canShare === 'function' &&
        typeof navigator.share === 'function'
    ) {
        const file = new File([content], fileName, { type: contentType });
        let canShareFile = false;

        try {
            canShareFile = navigator.canShare({ files: [file] });
        } catch (error) {
            console.warn('Failed to check native backup sharing support:', error);
        }

        if (canShareFile) {
            try {
                await navigator.share({ files: [file] });
                return true;
            } catch (error) {
                if (error?.name === 'AbortError') {
                    return false;
                }
                console.warn('Failed to share backup natively; downloading instead:', error);
            }
        }
    }

    downloadFile(content, contentType, fileName);
    return true;
}

function downloadFile(content, contentType, fileName) {
    const blob = new Blob([content], { type: contentType });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    document.body.appendChild(a);
    let revocationScheduled = false;
    try {
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        revocationScheduled = true;
    } finally {
        if (!revocationScheduled) URL.revokeObjectURL(url);
        document.body.removeChild(a);
    }
}

function runBestEffort(task, errorMessage, logError = console.error) {
    try {
        const result = task();
        if (result && typeof result.then === 'function') {
            Promise.resolve(result).catch(error => logError(errorMessage, error));
        }
    } catch (error) {
        logError(errorMessage, error);
    }
}

async function restoreBackupData(prepared, {
    restoreTrackedData = (games, playthroughs) => dbManager.restoreTrackedData(games, playthroughs),
    syncTrackedMedia = () => appFeatures.syncTrackedMediaCache?.(),
    refreshGameMetadata = () => appFeatures.refreshTrackedGameMetadata(
        false,
        { queueAfterActive: true }
    ),
    render = () => appFeatures.renderActiveSection(),
    resetCounters = resetBackupCounters,
    showSuccess = customAlert,
    logError = console.error
} = {}) {
    try {
        await restoreTrackedData(prepared.games, prepared.playthroughs);
    } catch (error) {
        throw createBackupOperationError(BACKUP_ERROR_CATEGORIES.RESTORE_FAILED, error);
    }

    runBestEffort(syncTrackedMedia, 'Failed to start tracked-media cache sync:', logError);
    runBestEffort(refreshGameMetadata, 'Failed to refresh game data:', logError);
    runBestEffort(render, 'Failed to navigate:', logError);
    runBestEffort(resetCounters, 'Failed to reset backup-reminder counters:', logError);

    await showSuccess('Your backup has been restored.', {
        title: 'Restore Successful',
        icon: 'check_circle',
        type: 'success'
    });
}

const DISCOVER_PLATFORM_MAP = {
    pc_windows: [6],
    linux: [3],
    mac: [14],
    ps5: [167],
    ps4: [48],
    xbox_series: [169],
    xbox_one: [49],
    switch: [130],
    switch2: [508],
    ios: [39],
    android: [34]
};

function loadDiscoverPlatformsSetting() {
    try {
        const value = dbManager.getSetting('discover_platforms');
        if (value !== null) {
            const platforms = JSON.parse(value || '[]');
            return Array.isArray(platforms) ? platforms : [];
        }
    } catch (e) {
        console.error('Failed to load Discover platform settings:', e);
    }
    return [];
}

function saveDiscoverPlatformsSetting(platforms) {
    try {
        dbManager.setSetting('discover_platforms', JSON.stringify(platforms));
    } catch (e) {
        console.error('Failed to save Discover platform settings:', e);
    }
}

function parseSettingArray(key) {
    try {
        const value = JSON.parse(dbManager.getSetting(key) || '[]');
        return Array.isArray(value) ? value : [];
    } catch {
        return [];
    }
}

function getBackupCounters() {
    try {
        return {
            added_games: parseSettingArray('backup_added_game_ids'),
            added_playthroughs: parseSettingArray('backup_added_playthrough_ids')
        };
    } catch (e) {
        console.error('Failed to load backup-reminder counters:', e);
        return { added_games: [], added_playthroughs: [] };
    }
}

function trackBackupChange(type, action, id) {
    try {
        const counters = getBackupCounters();
        const ids = counters[type];
        const settingKey = BACKUP_COUNTER_SETTING_KEYS[type];
        if (!ids || !settingKey) return;

        if (action === 'add' && !ids.includes(id)) {
            ids.push(id);
        } else if (action === 'remove') {
            const index = ids.indexOf(id);
            if (index !== -1) ids.splice(index, 1);
        }

        dbManager.setSetting(settingKey, JSON.stringify(ids));
        updateBackupReminderUI();
    } catch (e) {
        console.error(`Failed to track backup-reminder change (${type}, ${action}, ${id}):`, e);
    }
}

function resetBackupCounters() {
    try {
        dbManager.setSettings({
            backup_added_game_ids: '[]',
            backup_added_playthrough_ids: '[]'
        });
        updateBackupReminderUI();
    } catch (e) {
        console.error('Failed to reset backup-reminder counters:', e);
    }
}

function hasTrackedGames() {
    try {
        return dbManager.hasTrackedGames();
    } catch (e) {
        console.error('Failed to check whether tracked backup data exists:', e);
        return false;
    }
}

function updateSaveBackupButtonState() {
    if (elements.btnSaveBackup) {
        const hasBackupData = hasTrackedGames();
        elements.btnSaveBackup.disabled = !hasBackupData;
        if (elements.saveBackupBtnText) {
            elements.saveBackupBtnText.textContent = hasBackupData
                ? 'Save Backup'
                : 'Nothing to Back Up';
        }
    }
}

function updateBackupReminderUI() {
    updateSaveBackupButtonState();

    const { added_games, added_playthroughs } = getBackupCounters();
    const gamesCount = added_games.length;
    const playthroughsCount = added_playthroughs.length;
    const totalChanges = gamesCount + playthroughsCount;

    const notificationDots = document.querySelectorAll('.notification-dot');
    const backupNavStatuses = document.querySelectorAll('.backup-nav-status');
    const backupAlertBanner = document.getElementById('backup-alert-banner');
    const backupAlertDesc = document.getElementById('backup-alert-desc');

    if (totalChanges >= BACKUP_REMINDER_THRESHOLD) {
        notificationDots.forEach(dot => dot.classList.remove('hidden'));
        backupNavStatuses.forEach(status => status.classList.remove('hidden'));

        if (backupAlertBanner) {
            backupAlertBanner.classList.remove('hidden');
        }

        if (backupAlertDesc) {
            let desc = 'Since your last backup, you added ';
            const parts = [];
            if (gamesCount > 0) {
                parts.push(`${gamesCount} game${gamesCount === 1 ? '' : 's'}`);
            }
            if (playthroughsCount > 0) {
                parts.push(`${playthroughsCount} playthrough${playthroughsCount === 1 ? '' : 's'}`);
            }
            desc += parts.join(' and ');
            desc += '. Save a new backup to secure these and any other recent changes.';
            backupAlertDesc.textContent = desc;
        }
    } else {
        notificationDots.forEach(dot => dot.classList.add('hidden'));
        backupNavStatuses.forEach(status => status.classList.add('hidden'));

        if (backupAlertBanner) {
            backupAlertBanner.classList.add('hidden');
        }
    }
}

function getPlatformFilterQuery() {
    const selected = loadDiscoverPlatformsSetting();
    if (selected.length === 0) return '';

    const ids = selected.flatMap(p => DISCOVER_PLATFORM_MAP[p] || []);

    if (ids.length === 0) return '';
    return ` & platforms = (${ids.join(',')})`;
}

export {
    BACKUP_VERSION,
    BACKUP_ERROR_CATEGORIES,
    BackupOperationError,
    clearGameTrackerBrowserData,
    createBackupData,
    downloadFile,
    getBackupErrorPresentation,
    parseBackupFileText,
    parseBackupPlaythroughs,
    prepareBackupRestoreData,
    restoreBackupData,
    setupBackupRestoreHandler,
    setupBackupSaveHandler,
    showBackupFailure,
    setupSettingsPanel,
    loadDiscoverPlatformsSetting,
    trackBackupChange,
    updateBackupReminderUI,
    getPlatformFilterQuery
};
