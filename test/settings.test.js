import assert from "node:assert/strict";
import test from "node:test";

globalThis.window = {
    addEventListener() {}
};
globalThis.document = {
    getElementById() {
        return null;
    },
    querySelectorAll() {
        return [];
    }
};

const {
    BACKUP_VERSION,
    BACKUP_ERROR_CATEGORIES,
    clearGameTrackerBrowserData,
    createBackupData,
    getBackupErrorPresentation,
    parseBackupFileText,
    parseBackupPlaythroughs,
    restoreBackupData,
    setupBackupRestoreHandler,
    setupBackupSaveHandler,
    showBackupFailure
} = await import("../js/settings.js");
const { appFeatures, elements } = await import("../js/core.js");

function createEventTarget() {
    const listeners = new Map();
    return {
        files: [],
        value: "",
        addEventListener(type, listener) {
            listeners.set(type, listener);
        },
        click() {},
        dispatch(type, event = { target: this }) {
            return listeners.get(type)?.(event);
        }
    };
}

function getBackupErrorCategory(action) {
    try {
        action();
        assert.fail("Expected backup validation to fail");
    } catch (error) {
        return error.category;
    }
}

test("clears only GameTracker-owned storage values and media caches", async () => {
    const removedKeys = [];
    const deletedCaches = [];

    await clearGameTrackerBrowserData({
        storage: {
            removeItem(key) {
                removedKeys.push(key);
            }
        },
        cacheStorage: {
            async delete(cacheName) {
                deletedCaches.push(cacheName);
            }
        }
    });

    assert.deepEqual(removedKeys, [
        "deku_deals_notice_seen",
        "discover_cache",
        "last_playthrough_platform",
        "last_manual_metadata_refresh"
    ]);
    assert.deepEqual(deletedCaches, [
        "game-covers-cache",
        "game-banners-cache",
        "tracked-game-covers-cache",
        "tracked-game-banners-cache"
    ]);
});

test("continues clearing browser data when localStorage removal fails", async () => {
    const attemptedKeys = [];
    const deletedCaches = [];

    await clearGameTrackerBrowserData({
        storage: {
            removeItem(key) {
                attemptedKeys.push(key);
                throw new Error("localStorage is unavailable");
            }
        },
        cacheStorage: {
            async delete(cacheName) {
                deletedCaches.push(cacheName);
            }
        }
    });

    assert.equal(attemptedKeys.length, 4);
    assert.deepEqual(deletedCaches, [
        "game-covers-cache",
        "game-banners-cache",
        "tracked-game-covers-cache",
        "tracked-game-banners-cache"
    ]);
});

test("exports backups with playthrough terminology", () => {
    assert.equal(BACKUP_VERSION, 1);

    const exportedAt = new Date("2026-08-04T12:00:00.000Z");
    const backup = createBackupData(
        [{
            id: 42,
            section: "library",
            is_hidden: 0,
            is_playing: 0,
            notes: "Finished twice"
        }],
        [{
            id: 7,
            game_id: 42,
            date_finished: Date.UTC(2026, 7, 4) / 1000,
            platform: "PC / Mac"
        }],
        exportedAt
    );

    assert.deepEqual(backup, {
        version: BACKUP_VERSION,
        exported_at: exportedAt.toISOString(),
        games: [{
            id: 42,
            section: "library",
            is_hidden: 0,
            is_playing: 0,
            notes: "Finished twice"
        }],
        playthroughs: [{
            id: 7,
            game_id: 42,
            date_finished: "20260804",
            platform: "PC / Mac"
        }]
    });
});

test("maps backup playthrough dates into the current database shape", () => {
    assert.deepEqual(parseBackupPlaythroughs([{
        id: 7,
        game_id: 42,
        date_finished: "20260804",
        platform: "PC / Mac"
    }]), [{
        id: 7,
        game_id: 42,
        date_finished: Date.UTC(2026, 7, 4) / 1000,
        platform: "PC / Mac"
    }]);
});

test("preserves unavailable IGDB state in backups", () => {
    const backup = createBackupData([{
        id: 42,
        section: "library",
        igdb_unavailable: 1
    }], []);

    assert.equal(backup.games[0].igdb_unavailable, 1);
    assert.equal(
        parseBackupFileText(JSON.stringify(backup)).games[0].igdb_unavailable,
        1
    );
});

test("round-trips playthroughs whose finish date was not recorded", () => {
    const backup = createBackupData(
        [{ id: 42, section: "library" }],
        [{ id: 7, game_id: 42, date_finished: null, platform: "PC / Mac" }]
    );

    assert.equal(backup.playthroughs[0].date_finished, null);
    assert.equal(parseBackupPlaythroughs(backup.playthroughs)[0].date_finished, null);
    assert.equal(
        parseBackupFileText(JSON.stringify(backup)).playthroughs[0].date_finished,
        null
    );
});

test("classifies malformed, unsupported, and invalid backup data", () => {
    assert.equal(
        getBackupErrorCategory(() => parseBackupFileText("not JSON")),
        BACKUP_ERROR_CATEGORIES.INVALID_FILE
    );
    assert.equal(
        getBackupErrorCategory(() => parseBackupFileText(JSON.stringify({ version: BACKUP_VERSION }))),
        BACKUP_ERROR_CATEGORIES.INVALID_FILE
    );
    assert.equal(
        getBackupErrorCategory(() => parseBackupFileText(JSON.stringify({
            version: BACKUP_VERSION - 1,
            games: [],
            playthroughs: []
        }))),
        BACKUP_ERROR_CATEGORIES.UNSUPPORTED_VERSION
    );
    assert.equal(
        getBackupErrorCategory(() => parseBackupFileText(JSON.stringify({
            version: BACKUP_VERSION + 1,
            games: [],
            playthroughs: []
        }))),
        BACKUP_ERROR_CATEGORIES.UNSUPPORTED_VERSION
    );
    assert.equal(
        getBackupErrorCategory(() => parseBackupFileText(JSON.stringify({
            version: BACKUP_VERSION,
            games: [{ id: "not-an-ID", section: "library" }],
            playthroughs: []
        }))),
        BACKUP_ERROR_CATEGORIES.INVALID_DATA
    );
    assert.equal(
        getBackupErrorCategory(() => parseBackupFileText(JSON.stringify({
            version: BACKUP_VERSION,
            games: [{ id: 42, section: "library" }],
            playthroughs: [{
                id: 1,
                game_id: 42,
                date_finished: "20260230",
                platform: "PC / Mac"
            }]
        }))),
        BACKUP_ERROR_CATEGORIES.INVALID_DATA
    );
    assert.equal(
        getBackupErrorCategory(() => parseBackupFileText(JSON.stringify({
            version: BACKUP_VERSION,
            games: [{ id: 42, section: "library" }],
            playthroughs: [{
                id: 1,
                game_id: 99,
                date_finished: "20260804",
                platform: "PC / Mac"
            }]
        }))),
        BACKUP_ERROR_CATEGORIES.INVALID_DATA
    );
});

test("rejects backup records that could be hidden or silently overwritten", () => {
    const invalidBackups = [
        {
            games: [{ id: 42, section: "archive" }],
            playthroughs: []
        },
        {
            games: [
                { id: 42, section: "library" },
                { id: "42", section: "wishlist" }
            ],
            playthroughs: []
        },
        {
            games: [{ id: -1, section: "library" }],
            playthroughs: []
        },
        {
            games: [{ id: 42, section: "library", notes: ["not text"] }],
            playthroughs: []
        },
        {
            games: [{ id: 42, section: "library" }],
            playthroughs: [
                { id: 7, game_id: 42, date_finished: null, platform: "PC / Mac" },
                { id: "7", game_id: 42, date_finished: null, platform: "Other" }
            ]
        },
        {
            games: [{ id: 42, section: "library" }],
            playthroughs: [{ id: 7, game_id: 42, date_finished: null, platform: 6 }]
        }
    ];

    invalidBackups.forEach(backup => {
        assert.equal(
            getBackupErrorCategory(() => parseBackupFileText(JSON.stringify({
                version: BACKUP_VERSION,
                ...backup
            }))),
            BACKUP_ERROR_CATEGORIES.INVALID_DATA
        );
    });
});

test("keeps version 1 restore tolerant of extra fields and custom platforms", () => {
    const prepared = parseBackupFileText(JSON.stringify({
        version: BACKUP_VERSION,
        future_field: true,
        games: [{
            id: "42",
            section: "library",
            notes: null,
            future_game_field: "kept compatible"
        }],
        playthroughs: [{
            id: "7",
            game_id: "42",
            date_finished: null,
            platform: "Steam Deck",
            future_playthrough_field: true
        }]
    }));

    assert.equal(prepared.games[0].id, 42);
    assert.equal(prepared.playthroughs[0].id, 7);
    assert.equal(prepared.playthroughs[0].platform, "Steam Deck");
});

test("rejects coerced, zero, malformed, and out-of-range backup IDs", () => {
    const invalidIds = [
        null, undefined, true, false, '', ' ', ' 42 ', [], [42], {},
        0, -0, '0', '-0', 1.5, '1.5', '+42', '042', '4.2e1', '0x2a',
        Number.MAX_SAFE_INTEGER + 1, '9007199254740992', '-9007199254740992'
    ];
    for (const value of invalidIds) {
        for (const field of ['game.id', 'playthrough.id', 'playthrough.game_id']) {
            const backup = {
                version: BACKUP_VERSION,
                games: [{ id: 42, section: 'library' }],
                playthroughs: [{ id: 7, game_id: 42, date_finished: null, platform: 'Other' }]
            };
            if (field === 'game.id') backup.games[0].id = value;
            if (field === 'playthrough.id') backup.playthroughs[0].id = value;
            if (field === 'playthrough.game_id') backup.playthroughs[0].game_id = value;
            assert.equal(
                getBackupErrorCategory(() => parseBackupFileText(JSON.stringify(backup))),
                BACKUP_ERROR_CATEGORIES.INVALID_DATA,
                `${field}: ${JSON.stringify(value)}`
            );
        }
    }
});

test("requires positive playthrough IDs and matching normalized game references", () => {
    const backup = {
        version: BACKUP_VERSION,
        games: [
            { id: '-42', title: 'Manual', section: 'library' },
            { id: 42, section: 'wishlist' }
        ],
        playthroughs: [
            { id: '7', game_id: -42, date_finished: null, platform: 'Other' },
            { id: 8, game_id: '42', date_finished: null, platform: 'PC / Mac' }
        ]
    };
    const prepared = parseBackupFileText(JSON.stringify(backup));
    assert.deepEqual(prepared.games.map(game => game.id), [-42, 42]);
    assert.deepEqual(prepared.playthroughs.map(row => [row.id, row.game_id]), [[7, -42], [8, 42]]);

    for (const id of [-7, '-7']) {
        backup.playthroughs[0].id = id;
        assert.equal(
            getBackupErrorCategory(() => parseBackupFileText(JSON.stringify(backup))),
            BACKUP_ERROR_CATEGORIES.INVALID_DATA
        );
    }
    backup.playthroughs[0].id = 7;
    backup.playthroughs[0].game_id = '-99';
    assert.equal(
        getBackupErrorCategory(() => parseBackupFileText(JSON.stringify(backup))),
        BACKUP_ERROR_CATEGORIES.INVALID_DATA
    );
});

test("prepares the complete backup before a restore is attempted", () => {
    const prepared = parseBackupFileText(JSON.stringify({
        version: BACKUP_VERSION,
        games: [{ id: -1, title: "Manual", section: "library" }],
        playthroughs: [{
            id: 7,
            game_id: -1,
            date_finished: "20260804",
            platform: "PC / Mac"
        }]
    }));

    assert.equal(prepared.games[0].title, "Manual");
    assert.equal(prepared.playthroughs[0].date_finished, Date.UTC(2026, 7, 4) / 1000);
});

test("shows stable backup failure copy while logging the original cause", async () => {
    const cause = new Error("Sensitive browser detail");
    const alerts = [];
    const logs = [];

    await showBackupFailure(cause, BACKUP_ERROR_CATEGORIES.SAVE_FAILED, {
        showAlert(message, options) {
            alerts.push({ message, options });
        },
        logError(...args) {
            logs.push(args);
        }
    });

    assert.deepEqual(alerts, [{
        message: "Couldn't save the backup. Keep GameTracker open and try again.",
        options: {
            title: "Backup Save Failed",
            icon: "error",
            type: "error"
        }
    }]);
    assert.equal(logs[0][0], "Backup operation failed (SAVE_FAILED):");
    assert.equal(logs[0][1], cause);
    assert.equal(alerts[0].message.includes(cause.message), false);
});

test("maps restore transaction failures to the stable restore category", async () => {
    const cause = new Error("Quota details");
    const prepared = { games: [], playthroughs: [] };
    let postRestoreTaskRan = false;

    await assert.rejects(
        restoreBackupData(prepared, {
            restoreTrackedData: async () => {
                throw cause;
            },
            syncTrackedMedia: () => {
                postRestoreTaskRan = true;
            }
        }),
        error => {
            const presentation = getBackupErrorPresentation(
                error,
                BACKUP_ERROR_CATEGORIES.RESTORE_FAILED
            );
            assert.equal(error.category, BACKUP_ERROR_CATEGORIES.RESTORE_FAILED);
            assert.equal(error.cause, cause);
            assert.equal(presentation.message, "Couldn't restore the backup. Try again.");
            return true;
        }
    );
    assert.equal(postRestoreTaskRan, false);
});

test("does not turn post-restore task failures into a false restore failure", async () => {
    const logs = [];
    const alerts = [];
    const fail = () => {
        throw new Error("Background task failed");
    };

    await restoreBackupData({ games: [], playthroughs: [] }, {
        restoreTrackedData: async () => {},
        syncTrackedMedia: fail,
        refreshGameMetadata: fail,
        render: fail,
        resetCounters: fail,
        showSuccess(message, options) {
            alerts.push({ message, options });
        },
        logError(...args) {
            logs.push(args);
        }
    });
    await Promise.resolve();

    assert.equal(alerts.length, 1);
    assert.equal(alerts[0].message, "Your backup has been restored.");
    assert.deepEqual(logs.map(entry => entry[0]), [
        "Failed to start tracked-media cache sync:",
        "Failed to refresh game data:",
        "Failed to navigate:",
        "Failed to reset backup-reminder counters:"
    ]);
});

test("queues a due metadata refresh after restoring a backup", async () => {
    const originalRefreshTrackedGameMetadata = appFeatures.refreshTrackedGameMetadata;
    const calls = [];

    try {
        appFeatures.refreshTrackedGameMetadata = (...args) => calls.push(args);
        await restoreBackupData({ games: [], playthroughs: [] }, {
            restoreTrackedData: async () => {},
            syncTrackedMedia: () => {},
            render: () => {},
            resetCounters: () => {},
            showSuccess: async () => {}
        });

        assert.deepEqual(calls, [[false, { queueAfterActive: true }]]);
    } finally {
        if (originalRefreshTrackedGameMetadata === undefined) {
            delete appFeatures.refreshTrackedGameMetadata;
        } else {
            appFeatures.refreshTrackedGameMetadata = originalRefreshTrackedGameMetadata;
        }
    }
});

test("handles file-read failure and cancellation without exposing browser errors", async () => {
    const originalRestoreButton = elements.btnRestoreBackup;
    const originalRestoreFile = elements.restoreBackupFile;
    const restoreButton = createEventTarget();
    const restoreFile = createEventTarget();
    const failures = [];
    const reader = {
        error: new Error("Browser file detail"),
        readAsText() {}
    };

    try {
        elements.btnRestoreBackup = restoreButton;
        elements.restoreBackupFile = restoreFile;
        setupBackupRestoreHandler({
            createFileReader: () => reader,
            showFailure: async (error, category) => {
                failures.push({ error, category });
            }
        });

        restoreFile.files = [{ name: "backup.txt" }];
        restoreFile.value = "selected";
        restoreFile.dispatch("change");
        await reader.onerror();

        assert.equal(failures.length, 1);
        assert.equal(failures[0].error, reader.error);
        assert.equal(failures[0].category, BACKUP_ERROR_CATEGORIES.FILE_READ_FAILED);
        assert.equal(restoreFile.value, "");

        restoreFile.value = "selected";
        reader.onabort();
        assert.equal(failures.length, 1);
        assert.equal(restoreFile.value, "");
    } finally {
        elements.btnRestoreBackup = originalRestoreButton;
        elements.restoreBackupFile = originalRestoreFile;
    }
});

test("validates a backup before asking to overwrite existing data", async () => {
    const originalRestoreButton = elements.btnRestoreBackup;
    const originalRestoreFile = elements.restoreBackupFile;
    const restoreButton = createEventTarget();
    const restoreFile = createEventTarget();
    const reader = { readAsText() {} };
    let confirmations = 0;
    let restores = 0;
    let failureCategory = null;

    try {
        elements.btnRestoreBackup = restoreButton;
        elements.restoreBackupFile = restoreFile;
        setupBackupRestoreHandler({
            createFileReader: () => reader,
            hasBackupData: () => true,
            confirmOverwrite: async () => {
                confirmations += 1;
                return true;
            },
            restoreData: async () => {
                restores += 1;
            },
            showFailure: async error => {
                failureCategory = error.category;
            }
        });

        restoreFile.files = [{ name: "invalid.txt" }];
        restoreFile.value = "selected";
        restoreFile.dispatch("change");
        await reader.onload({ target: { result: "not JSON" } });

        assert.equal(failureCategory, BACKUP_ERROR_CATEGORIES.INVALID_FILE);
        assert.equal(confirmations, 0);
        assert.equal(restores, 0);
        assert.equal(restoreFile.value, "");
    } finally {
        elements.btnRestoreBackup = originalRestoreButton;
        elements.restoreBackupFile = originalRestoreFile;
    }
});

test("categorizes save failures and keeps save cancellation silent", async () => {
    const originalSaveButton = elements.btnSaveBackup;
    const saveButton = createEventTarget();
    const failures = [];
    let savedEvents = 0;

    try {
        elements.btnSaveBackup = saveButton;
        setupBackupSaveHandler({
            hasBackupData: () => true,
            getGames: () => [],
            getPlaythroughs: () => [],
            saveFile: async () => {
                throw new Error("Download failed");
            },
            onSaved: () => {
                savedEvents += 1;
            },
            showFailure: async (error, category) => {
                failures.push({ error, category });
            }
        });

        await saveButton.dispatch("click");
        assert.equal(failures.length, 1);
        assert.equal(failures[0].category, BACKUP_ERROR_CATEGORIES.SAVE_FAILED);
        assert.equal(savedEvents, 0);

        const cancelledSaveButton = createEventTarget();
        elements.btnSaveBackup = cancelledSaveButton;
        setupBackupSaveHandler({
            hasBackupData: () => true,
            getGames: () => [],
            getPlaythroughs: () => [],
            saveFile: async () => false,
            onSaved: () => {
                savedEvents += 1;
            },
            showFailure: async error => {
                failures.push({ error });
            }
        });

        await cancelledSaveButton.dispatch("click");
        assert.equal(failures.length, 1);
        assert.equal(savedEvents, 0);
    } finally {
        elements.btnSaveBackup = originalSaveButton;
    }
});

test("waits for pending writes before reading backup data", async () => {
    const originalSaveButton = elements.btnSaveBackup;
    const saveButton = createEventTarget();
    let releaseWrites;
    const writesFinished = new Promise(resolve => {
        releaseWrites = resolve;
    });
    let dataRead = false;

    try {
        elements.btnSaveBackup = saveButton;
        setupBackupSaveHandler({
            waitForWrites: () => writesFinished,
            hasBackupData: () => {
                dataRead = true;
                return true;
            },
            getTrackedGames: () => [{ id: -1, section: "library" }],
            getPlaythroughs: () => [],
            saveFile: async () => false
        });

        const savePromise = saveButton.dispatch("click");
        await Promise.resolve();
        assert.equal(dataRead, false);

        releaseWrites();
        await savePromise;
        assert.equal(dataRead, true);
    } finally {
        elements.btnSaveBackup = originalSaveButton;
    }
});

for (const throws of [false, true]) {
    test(`backup download ${throws ? 'cleans up immediately when clicking fails' : 'keeps the URL alive until deferred cleanup'}`, async t => {
        const { downloadFile } = await import('../js/settings.js');
        const revoked = [];
        const timers = [];
        const anchor = { click() { if (throws) throw new Error('click failed'); } };
        let removed = false;
        t.mock.method(URL, 'createObjectURL', () => 'blob:backup');
        t.mock.method(URL, 'revokeObjectURL', url => revoked.push(url));
        t.mock.method(globalThis, 'setTimeout', (callback, delay) => timers.push({ callback, delay }));
        const originalDocument = globalThis.document;
        t.after(() => { globalThis.document = originalDocument; });
        globalThis.document = { createElement: () => anchor, body: {
            appendChild(node) { assert.equal(node, anchor); },
            removeChild(node) { assert.equal(node, anchor); removed = true; }
        } };
        const save = () => downloadFile('backup contents', 'text/plain', 'backup.txt');
        if (throws) assert.throws(save, /click failed/);
        else save();
        assert.equal(removed, true);
        assert.equal(anchor.download, 'backup.txt');
        assert.equal(anchor.href, 'blob:backup');
        if (throws) {
            assert.equal(timers.length, 0);
        } else {
            assert.deepEqual(revoked, []);
            assert.equal(timers.length, 1);
            assert.equal(timers[0].delay, 1000);
            timers[0].callback();
        }
        assert.deepEqual(revoked, ['blob:backup']);
    });
}
