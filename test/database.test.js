import assert from "node:assert/strict";
import test from "node:test";

import {
    DB_VERSION,
    DatabaseManager,
    getGameDisplayTitle,
    prepareTrackedDataRestore
} from "../js/database.js";

test("uses the version 1 IndexedDB schema", () => {
    assert.equal(DB_VERSION, 1);
});

function createTestEnvironment({ deleteError = null, putError = null } = {}) {
    const stores = Object.fromEntries(
        ["games", "playthroughs", "settings", "game-metadata-cache"]
            .map(name => [name, new Map()])
    );
    let transactionCount = 0;
    const persistedOperations = [];
    let transactionTail = Promise.resolve();

    const database = {
        transaction(storeNames) {
            transactionCount += 1;
            const names = Array.isArray(storeNames) ? storeNames : [storeNames];
            const previousTransaction = transactionTail;
            let releaseTransaction;
            transactionTail = new Promise(resolve => {
                releaseTransaction = resolve;
            });

            const queuedRequests = [];
            let isActive = false;
            let isFinished = false;
            let isProcessing = false;

            const finishTransaction = callback => {
                if (isFinished) return;
                isFinished = true;
                queueMicrotask(() => {
                    callback?.();
                    releaseTransaction();
                });
            };

            const processNextRequest = () => {
                if (!isActive || isFinished || isProcessing) return;
                const queued = queuedRequests.shift();
                if (!queued) {
                    finishTransaction(() => transaction.oncomplete?.());
                    return;
                }

                isProcessing = true;
                queueMicrotask(() => {
                    try {
                        queued.request.result = queued.operation();
                        queued.request.onsuccess?.();
                    } catch (error) {
                        queued.request.error = error;
                        transaction.error = error;
                        queued.request.onerror?.();
                        finishTransaction(() => transaction.onabort?.());
                        return;
                    }
                    isProcessing = false;
                    queueMicrotask(() => queueMicrotask(processNextRequest));
                });
            };

            const enqueueRequest = operation => {
                const request = { error: null, result: undefined };
                queuedRequests.push({ operation, request });
                processNextRequest();
                return request;
            };

            const transaction = {
                error: null,
                objectStore(name) {
                    return {
                        put(value) {
                            return enqueueRequest(() => {
                                if (putError) throw putError;
                                persistedOperations.push({ store: name, type: "put" });
                                const key = value.id ?? value.key;
                                stores[name].set(key, structuredClone(value));
                                return key;
                            });
                        },
                        add(value) {
                            return enqueueRequest(() => {
                                const key = value.id ?? value.key;
                                if (stores[name].has(key)) {
                                    throw new Error(`Record ${key} already exists`);
                                }
                                persistedOperations.push({ store: name, type: "add" });
                                stores[name].set(key, structuredClone(value));
                                return key;
                            });
                        },
                        delete(key) {
                            return enqueueRequest(() => {
                                if (deleteError) throw deleteError;
                                return stores[name].delete(key);
                            });
                        },
                        clear() {
                            return enqueueRequest(() => stores[name].clear());
                        },
                        getAll() {
                            return enqueueRequest(() => Array.from(stores[name])
                                .sort(([a], [b]) => Number(a) - Number(b))
                                .map(([, value]) => structuredClone(value)));
                        },
                        get(key) {
                            return enqueueRequest(() => {
                                const value = stores[name].get(key);
                                return value === undefined ? undefined : structuredClone(value);
                            });
                        },
                        getAllKeys() {
                            return enqueueRequest(() => Array.from(stores[name].keys())
                                .sort((a, b) => Number(a) - Number(b)));
                        }
                    };
                },
                abort() {
                    finishTransaction(() => transaction.onabort?.());
                }
            };

            previousTransaction.then(() => {
                isActive = true;
                processNextRequest();
            });
            return transaction;
        }
    };

    return {
        database,
        stores,
        persistedOperations,
        getTransactionCount: () => transactionCount
    };
}

function createManager(environment = createTestEnvironment()) {
    const manager = new DatabaseManager();
    manager.db = environment.database;
    manager.initialized = true;

    return {
        manager,
        ...environment
    };
}

test("commits direct record writes and reproduces library views", async () => {
    const { manager, stores, getTransactionCount } = createManager();

    await manager.saveTrackedGame({ id: 1, title: "Playing" }, "library", 10);
    await manager.saveTrackedGame({ id: 2, title: "Backlog" }, "library", 10);
    await manager.saveTrackedGame({ id: 3, title: "Beaten" }, "library", 10);
    await manager.saveTrackedGame({ id: 4, title: "Hidden" }, "library", 10);
    await manager.updateTrackedGame(1, { is_playing: 1 });
    await manager.updateTrackedGame(4, { is_hidden: 1 });
    const playthroughId = await manager.addPlaythrough(3, 100, "PC");

    await manager.flush();

    assert.equal(getTransactionCount(), 7);
    assert.equal(stores.games.size, 4);
    assert.deepEqual(manager.getLibraryGames("playing").map(game => game.id), [1]);
    assert.deepEqual(manager.getLibraryGames("backlog").map(game => game.id), [2, 1]);
    assert.deepEqual(manager.getLibraryGames("beaten").map(game => game.id), [3]);
    assert.deepEqual(manager.getLibraryGames("hidden").map(game => game.id), [4]);
    assert.equal(manager.getLibraryGames("beaten")[0].playthrough_count, 1);

    await manager.deleteTrackedGame(3);

    assert.equal(manager.getPlaythroughsForGame(3).length, 0);
    assert.equal(stores.playthroughs.has(playthroughId), false);
});

test("sorts game titles consistently instead of using the device locale", async () => {
    const { manager } = createManager();

    await manager.saveTrackedGame({ id: 1, title: "Halo" }, "library", 10);
    await manager.saveTrackedGame({ id: 2, title: "Chameleon Run" }, "library", 10);
    await manager.saveTrackedGame({ id: 3, title: "Call of Duty" }, "library", 10);

    assert.deepEqual(
        manager.getLibraryGames("backlog").map(game => game.title),
        ["Call of Duty", "Chameleon Run", "Halo"]
    );
});

test("sorts unavailable IGDB games last and orders them numerically by ID", async () => {
    const { manager } = createManager();

    await manager.saveTrackedGame({ id: 1, title: "Zelda" }, "library", 10);
    await manager.saveTrackedGame({
        id: 100,
        title: "Loading...",
        igdb_unavailable: 1
    }, "library", 10);
    await manager.saveTrackedGame({ id: 2, title: "Alpha" }, "library", 10);
    await manager.saveTrackedGame({
        id: 20,
        title: "Loading...",
        igdb_unavailable: 1
    }, "library", 10);

    assert.deepEqual(
        manager.getLibraryGames("backlog").map(game => game.id),
        [2, 1, 20, 100]
    );
});

test("orders wishlist release groups like the previous queries", async () => {
    const { manager } = createManager();
    const now = 1_000;

    await manager.saveTrackedGame({ id: 1, title: "TBD" }, "wishlist", 10);
    await manager.saveTrackedGame({ id: 2, title: "Later", first_release_date: 2_000 }, "wishlist", 10);
    await manager.saveTrackedGame({ id: 3, title: "Sooner", first_release_date: 1_500 }, "wishlist", 10);
    await manager.saveTrackedGame({ id: 4, title: "Old", first_release_date: 500 }, "wishlist", 10);
    await manager.saveTrackedGame({ id: 5, title: "New", first_release_date: 900 }, "wishlist", 10);
    await manager.saveTrackedGame({ id: -1, title: "Zebra Manual" }, "wishlist", 0);
    await manager.saveTrackedGame({ id: -2, title: "Alpha Manual" }, "wishlist", 0);

    assert.deepEqual(
        manager.getWishlistGames("upcoming", now).map(game => game.id),
        [3, 2, 1]
    );
    assert.deepEqual(
        manager.getWishlistGames("released", now).map(game => game.id),
        [5, 4, -2, -1]
    );

    await manager.flush();
});

test("creates manual games with sequential negative IDs", async () => {
    const { manager, stores, persistedOperations } = createManager();

    const first = await manager.createManualGame("  Unlisted Game  ");
    const second = await manager.createManualGame("Another Unlisted Game");

    assert.equal(first.title, "Unlisted Game");
    assert.equal(first.section, "library");
    assert.equal(first.last_metadata_refresh, 0);
    assert.equal(first.id, -1);
    assert.equal(second.id, -2);

    await manager.flush();

    assert.equal(stores.games.get(first.id).title, "Unlisted Game");
    assert.equal(stores.games.get(second.id).section, "library");
    assert.deepEqual(
        persistedOperations.filter(operation => operation.store === "games"),
        [
            { store: "games", type: "add" },
            { store: "games", type: "add" }
        ]
    );

    await manager.deleteTrackedGame(second.id);
    const third = await manager.createManualGame("After deletion");
    assert.equal(third.id, -3);
});

test("rejects invalid manual game titles", async () => {
    const { manager } = createManager();

    await assert.rejects(manager.createManualGame("   "), /must have a title/);
    await assert.rejects(
        manager.createManualGame("x".repeat(81)),
        /cannot exceed 80 characters/
    );
});

test("allocates distinct manual game IDs across serialized tab transactions", async () => {
    const environment = createTestEnvironment();
    const firstManager = createManager(environment).manager;
    const secondManager = createManager(environment).manager;

    const [first, second] = await Promise.all([
        firstManager.createManualGame("First tab"),
        secondManager.createManualGame("Second tab")
    ]);

    assert.deepEqual([first.id, second.id].sort((a, b) => a - b), [-2, -1]);
    assert.equal(environment.stores.games.size, 2);
});

test("merges independent game changes against current cross-tab state", async () => {
    const environment = createTestEnvironment();
    const notesManager = createManager(environment).manager;
    const playingManager = createManager(environment).manager;

    await notesManager.saveTrackedGame({ id: 42, title: "Portal" }, "library", 10);
    await Promise.all([
        notesManager.updateTrackedGame(42, { notes: "Keep this note" }),
        playingManager.updateTrackedGame(42, { is_playing: 1 })
    ]);

    const stored = environment.stores.games.get(42);
    assert.equal(stored.notes, "Keep this note");
    assert.equal(stored.is_playing, 1);

    await notesManager.saveTrackedGame(
        { id: 42, title: "Stale title" },
        "wishlist",
        0
    );
    assert.equal(environment.stores.games.get(42).title, "Portal");
    assert.equal(environment.stores.games.get(42).notes, "Keep this note");
    assert.equal(environment.stores.games.get(42).is_playing, 1);
    assert.equal(environment.stores.games.get(42).section, "wishlist");

    await notesManager.reload();
    await playingManager.reload();
    assert.equal(notesManager.getTrackedGame(42).is_playing, 1);
    assert.equal(playingManager.getTrackedGame(42).notes, "Keep this note");
});

test("reloads a consistent saved snapshot from another tab", async () => {
    const environment = createTestEnvironment();
    const firstManager = createManager(environment).manager;
    const secondManager = createManager(environment).manager;

    await firstManager.saveTrackedGame({ id: 42, title: "Portal" }, "library", 10);
    const playthroughId = await firstManager.addPlaythrough(42, 100, "PC");
    await firstManager.setSetting("theme", "dark");

    assert.equal(secondManager.getTrackedGame(42), null);
    await secondManager.reload();
    assert.equal(secondManager.getTrackedGame(42).title, "Portal");
    assert.equal(secondManager.getAllPlaythroughs()[0].id, playthroughId);
    assert.equal(secondManager.getSetting("theme"), "dark");

    await firstManager.deleteTrackedGame(42);
    await secondManager.reload();
    assert.equal(secondManager.getTrackedGame(42), null);
    assert.deepEqual(secondManager.getAllPlaythroughs(), []);
});

test("finishes local writes before reloading the saved snapshot", async () => {
    const { manager } = createManager();
    const write = manager.saveTrackedGame({ id: 42, title: "Portal" }, "library");
    await manager.reload();
    await write;
    assert.equal(manager.getTrackedGame(42).title, "Portal");
});

test("marks missing IGDB games unavailable while preserving tracking data", async () => {
    const { manager } = createManager();

    await manager.saveTrackedGame({
        id: 42,
        title: "Removed game",
        cover_url: "https://images.igdb.com/cover.jpg",
        screenshot_url: "https://images.igdb.com/banner.jpg",
        summary: "Old metadata",
        first_release_date: 900,
        genres: ["Adventure"],
        store_links: [{ url: "https://example.com", label: "Website" }]
    }, "library", 100);
    await manager.updateTrackedGame(42, {
        is_playing: 1,
        notes: "Keep this note"
    });
    await manager.cacheGameDetails([{ id: 42, title: "Cached title" }], 100);

    assert.equal(await manager.markTrackedGameIgdbUnavailable(42, 200), true);

    const unavailableGame = manager.getTrackedGame(42);
    assert.equal(unavailableGame.igdb_unavailable, 1);
    assert.equal(unavailableGame.last_metadata_refresh, 200);
    assert.equal(unavailableGame.title, "Loading...");
    assert.equal(getGameDisplayTitle(unavailableGame), "ID: 42");
    assert.equal(unavailableGame.cover_url, null);
    assert.equal(unavailableGame.summary, null);
    assert.equal(unavailableGame.first_release_date, null);
    assert.equal(unavailableGame.genres, "[]");
    assert.equal(unavailableGame.store_links, "[]");
    assert.equal(unavailableGame.section, "library");
    assert.equal(unavailableGame.is_playing, 1);
    assert.equal(unavailableGame.notes, "Keep this note");
    assert.equal(manager.getMetadataEntry(42), null);

    await manager.updateTrackedGameMetadata({ id: 42, title: "Returned game" }, 300);
    assert.equal(manager.getTrackedGame(42).igdb_unavailable, 0);
    assert.equal(manager.getTrackedGame(42).title, "Returned game");
});

test("groups unavailable IGDB wishlist entries with games lacking release metadata", async () => {
    const { manager } = createManager();
    const now = 1_000;

    await manager.saveTrackedGame({
        id: 42,
        title: "Removed wishlist game",
        first_release_date: 2_000
    }, "wishlist", 100);
    await manager.markTrackedGameIgdbUnavailable(42, 200);

    assert.deepEqual(manager.getWishlistGames("upcoming", now), []);
    assert.deepEqual(
        manager.getWishlistGames("released", now).map(game => game.id),
        [42]
    );
});

test("creates playthroughs with sequential IDs and insert-only writes", async () => {
    const { manager, stores, persistedOperations } = createManager();

    await manager.saveTrackedGame({ id: 1, title: "Cross-play" }, "library", 10);
    const firstId = await manager.addPlaythrough(1, 100, "PC / Mac");
    const duplicateId = await manager.addPlaythrough(1, 100, " pc / mac ");
    const crossPlayId = await manager.addPlaythrough(1, 100, "PlayStation");
    const matchingPlaythrough = manager.getMatchingPlaythrough(1, 100, " pc / MAC ");

    await manager.flush();

    assert.equal(firstId, 1);
    assert.equal(duplicateId, null);
    assert.equal(crossPlayId, 2);
    assert.equal(matchingPlaythrough.id, firstId);
    assert.equal(manager.getMatchingPlaythrough(1, 101, "PC / Mac"), null);
    assert.equal(manager.getPlaythroughsForGame(1).length, 2);
    assert.equal(stores.playthroughs.size, 2);
    assert.deepEqual(
        persistedOperations.filter(operation => operation.store === "playthroughs"),
        [
            { store: "playthroughs", type: "add" },
            { store: "playthroughs", type: "add" }
        ]
    );
});

test("does not recycle a deleted playthrough ID visible in another tab", async () => {
    const environment = createTestEnvironment();
    const firstManager = createManager(environment).manager;
    const staleManager = createManager(environment).manager;
    await firstManager.saveTrackedGame({ id: 1, title: "Shared" }, "library", 10);
    await staleManager.reload();

    const oldId = await firstManager.addPlaythrough(1, 100, "PC / Mac");
    staleManager.playthroughs.set(oldId, environment.stores.playthroughs.get(oldId));
    await firstManager.deletePlaythrough(oldId);

    const newId = await firstManager.addPlaythrough(1, 200, "PlayStation");
    await staleManager.deletePlaythrough(oldId);

    assert.equal(newId, 2);
    assert.equal(environment.stores.playthroughs.has(newId), true);
    assert.equal(environment.stores.playthroughs.get(newId).platform, "PlayStation");
});

test("deduplicates matching playthroughs across serialized tab transactions", async () => {
    const environment = createTestEnvironment();
    const firstManager = createManager(environment).manager;
    const secondManager = createManager(environment).manager;
    await firstManager.saveTrackedGame({ id: 1, title: "Shared" }, "library", 10);
    await secondManager.reload();

    const results = await Promise.all([
        firstManager.addPlaythrough(1, 100, "PC / Mac"),
        secondManager.addPlaythrough(1, 100, " pc / mac ")
    ]);

    assert.deepEqual(results.sort((a, b) => (a ?? 0) - (b ?? 0)), [null, 1]);
    assert.equal(environment.stores.playthroughs.size, 1);
    assert.equal(firstManager.getMatchingPlaythrough(1, 100, "PC / Mac").id, 1);
    assert.equal(secondManager.getMatchingPlaythrough(1, 100, "PC / Mac").id, 1);
});

test("deletes a playthrough that commits while its game removal is pending", async () => {
    const { manager, stores } = createManager();
    await manager.saveTrackedGame({ id: 1, title: "Pending removal" }, "library", 10);

    const playthroughPromise = manager.addPlaythrough(1, 100, "PC / Mac");
    const deletionPromise = manager.deleteTrackedGame(1);
    const repeatedDeletionPromise = manager.deleteTrackedGame(1);
    const playthroughId = await playthroughPromise;
    assert.equal(await manager.updateTrackedGame(1, { is_playing: 0 }), false);
    const [deletedPlaythroughIds, repeatedDeletedPlaythroughIds] = await Promise.all([
        deletionPromise,
        repeatedDeletionPromise
    ]);

    assert.equal(playthroughId, 1);
    assert.deepEqual(deletedPlaythroughIds, [1]);
    assert.deepEqual(repeatedDeletedPlaythroughIds, []);
    assert.equal(stores.games.has(1), false);
    assert.equal(stores.playthroughs.size, 0);
    assert.equal(manager.getTrackedGame(1), null);
    assert.deepEqual(manager.getAllPlaythroughs(), []);
});

test("leaves memory unchanged when concurrent game deletions fail", async () => {
    const deleteError = new Error("Simulated deletion failure");
    const { manager } = createManager(createTestEnvironment({ deleteError }));
    manager.reportWriteError = () => {};
    await manager.saveTrackedGame({ id: 1, title: "Still tracked" }, "library", 10);

    const deletionPromise = manager.deleteTrackedGame(1);
    const repeatedDeletionPromise = manager.deleteTrackedGame(1);

    await assert.rejects(deletionPromise, deleteError);
    await assert.rejects(repeatedDeletionPromise, deleteError);
    assert.equal(manager.getTrackedGame(1).title, "Still tracked");
});

test("waits for direct additions when flushing", async () => {
    const { manager, stores } = createManager();
    await manager.saveTrackedGame({ id: 1, title: "Tracked" }, "library", 10);

    const playthroughPromise = manager.addPlaythrough(1, 100, "PC / Mac");
    await manager.flush();

    assert.equal(await playthroughPromise, 1);
    assert.equal(stores.playthroughs.has(1), true);
    assert.equal(manager.getAllPlaythroughs().length, 1);

    const manualGamePromise = manager.createManualGame("Manual");
    await manager.flush();

    const manualGame = await manualGamePromise;
    assert.equal(stores.games.has(manualGame.id), true);
    assert.equal(manager.getTrackedGame(manualGame.id).title, "Manual");
});

test("does not expose an uncommitted game after a direct write failure", async () => {
    const writeError = new Error("Simulated direct write failure");
    const { manager } = createManager(createTestEnvironment({ putError: writeError }));
    manager.reportWriteError = () => {};

    await assert.rejects(
        manager.saveTrackedGame({ id: 1, title: "Uncommitted" }, "library", 10),
        writeError
    );

    assert.equal(manager.getTrackedGame(1), null);
});

test("reports direct writes attempted after the database closes", async () => {
    const { manager } = createManager();
    const reportedErrors = [];
    manager.games.set(1, { id: 1, section: "library" });
    manager.db = null;
    manager.reportWriteError = error => reportedErrors.push(error);

    await assert.rejects(
        manager.createManualGame("Closed database"),
        /database is not open/
    );
    await assert.rejects(
        manager.addPlaythrough(1, 100, "PC / Mac"),
        /database is not open/
    );

    assert.equal(reportedErrors.length, 2);
});

test("keeps equal-date and undated playthrough order stable after reload", async () => {
    const { manager, stores } = createManager();
    await manager.saveTrackedGame({ id: 1, title: "Ordered" }, "library", 10);

    await manager.addPlaythrough(1, 100, "PC / Mac");
    await manager.addPlaythrough(1, 100, "PlayStation");
    await manager.addPlaythrough(1, null, "Xbox");
    await manager.addPlaythrough(1, null, "Nintendo Switch");

    const expectedOrder = [2, 1, 4, 3];
    assert.deepEqual(
        manager.getPlaythroughsForGame(1).map(playthrough => playthrough.id),
        expectedOrder
    );

    const reloadedManager = new DatabaseManager();
    reloadedManager.playthroughs = new Map(
        Array.from(stores.playthroughs).sort(([a], [b]) => a - b)
    );
    assert.deepEqual(
        reloadedManager.getPlaythroughsForGame(1).map(playthrough => playthrough.id),
        expectedOrder
    );
});

test("stores undated playthroughs and sorts them after dated history", async () => {
    const { manager, stores } = createManager();

    await manager.saveTrackedGame({ id: 1, title: "Mixed" }, "library", 10);
    await manager.saveTrackedGame({ id: 2, title: "Alpha Undated" }, "library", 10);
    await manager.saveTrackedGame({ id: 3, title: "Zulu Undated" }, "library", 10);
    const undatedId = await manager.addPlaythrough(1, null, "PC / Mac");
    const datedId = await manager.addPlaythrough(1, 200, "PlayStation");
    await manager.addPlaythrough(2, null, "PC / Mac");
    await manager.addPlaythrough(3, null, "PC / Mac");

    const repeatedUndatedId = await manager.addPlaythrough(1, null, " pc / mac ");
    await assert.rejects(
        manager.addPlaythrough(1, undefined, "Other"),
        /Invalid finish date/
    );

    await manager.flush();

    assert.equal(repeatedUndatedId, null);
    assert.equal(manager.getMatchingPlaythrough(1, undefined, "PC / Mac"), null);
    assert.equal(stores.playthroughs.get(undatedId).date_finished, null);
    assert.deepEqual(
        manager.getPlaythroughsForGame(1).map(playthrough => playthrough.id),
        [datedId, undatedId]
    );
    assert.deepEqual(
        manager.getLibraryGames("beaten").map(game => game.title),
        ["Mixed", "Alpha Undated", "Zulu Undated"]
    );
});

test("increments the tracked-data revision only after successful tracked mutations", async () => {
    const { manager } = createManager();

    assert.equal(manager.getTrackedDataRevision(), 0);
    await manager.setSetting("theme", "dark");
    assert.equal(manager.getTrackedDataRevision(), 0);

    await manager.saveTrackedGame({ id: 1, title: "Tracked" }, "library", 10);
    assert.equal(manager.getTrackedDataRevision(), 1);
    assert.equal(await manager.updateTrackedGame(999, { title: "Missing" }), false);
    assert.equal(manager.getTrackedDataRevision(), 1);

    await manager.addPlaythrough(1, 100, "PC");
    assert.equal(manager.getTrackedDataRevision(), 2);
    assert.equal(await manager.addPlaythrough(1, 100, " pc "), null);
    assert.equal(manager.getTrackedDataRevision(), 2);

    await manager.deleteTrackedGame(1);
    assert.equal(manager.getTrackedDataRevision(), 3);
    await manager.flush();
});

test("replaces tracked data atomically and rejects orphan playthroughs", async () => {
    const { manager, stores } = createManager();

    await manager.saveTrackedGame({ id: 1, title: "Existing" }, "library", 10);
    await manager.addPlaythrough(1, 100, "PC / Mac");
    await manager.flush();

    await manager.restoreTrackedData(
        [{ id: -1, title: "Manual", section: "library" }],
        [{ id: 7, game_id: -1, date_finished: 200, platform: "Other" }]
    );

    assert.deepEqual(manager.getAllTrackedGames().map(game => game.id), [-1]);
    assert.equal(manager.getTrackedGame(1), null);
    assert.equal(manager.getPlaythroughsForGame(-1)[0].id, 7);
    assert.equal(stores.games.size, 1);
    assert.equal(stores.playthroughs.size, 1);

    await assert.rejects(
        manager.restoreTrackedData(
            [{ id: 2, title: "Valid", section: "library" }],
            [{ id: 8, game_id: 999, date_finished: 300, platform: "PC" }]
        ),
        /references unknown game/
    );

    assert.deepEqual(manager.getAllTrackedGames().map(game => game.id), [-1]);
    assert.equal(stores.games.size, 1);
});

test("does not lower ID cursors when restoring older records", async () => {
    const { manager } = createManager();
    await manager.saveTrackedGame({ id: 1, title: "Tracked" }, "library", 10);
    await manager.createManualGame("First manual");
    await manager.createManualGame("Second manual");
    await manager.addPlaythrough(1, 100, "PC / Mac");
    await manager.addPlaythrough(1, 200, "PlayStation");

    await manager.restoreTrackedData(
        [
            { id: 1, title: "Tracked", section: "library" },
            { id: -1, title: "Restored manual", section: "library" }
        ],
        [{ id: 1, game_id: 1, date_finished: 100, platform: "PC / Mac" }]
    );
    await manager.deleteTrackedGame(-1);
    await manager.deletePlaythrough(1);

    const manualGame = await manager.createManualGame("After restore");
    const playthroughId = await manager.addPlaythrough(1, 300, "Xbox");

    assert.equal(manualGame.id, -3);
    assert.equal(playthroughId, 3);
});

test("accepts null and rejects duplicate or missing dates during restore", () => {
    const games = [{ id: 1, title: "Tracked", section: "library" }];
    const playthrough = {
        id: 1,
        game_id: 1,
        date_finished: null,
        platform: "PC / Mac"
    };
    const prepared = prepareTrackedDataRestore(games, [playthrough]);

    assert.deepEqual(
        prepared.playthroughs.map(playthrough => playthrough.date_finished),
        [null]
    );
    assert.throws(
        () => prepareTrackedDataRestore(games, [
            playthrough,
            { ...playthrough, id: 2 }
        ]),
        /duplicate playthrough records/
    );
    assert.throws(
        () => prepareTrackedDataRestore(games, [{
            id: 2,
            game_id: 1,
            platform: "PC / Mac"
        }]),
        /invalid playthrough record/
    );
});

test("preserves tracked data when the restore transaction fails", async () => {
    const { manager, stores } = createManager();

    await manager.saveTrackedGame({ id: 1, title: "Existing" }, "library", 10);
    await manager.addPlaythrough(1, 100, "PC / Mac");
    await manager.flush();
    const revisionBeforeRestore = manager.getTrackedDataRevision();
    const storedGamesBeforeRestore = structuredClone(Array.from(stores.games.entries()));
    const storedPlaythroughsBeforeRestore = structuredClone(Array.from(stores.playthroughs.entries()));

    manager.persistTrackedDataRestore = async () => {
        throw new Error("Simulated IndexedDB failure");
    };

    await assert.rejects(
        manager.restoreTrackedData(
            [{ id: 2, title: "Replacement", section: "library" }],
            []
        ),
        /Simulated IndexedDB failure/
    );

    assert.deepEqual(manager.getAllTrackedGames().map(game => game.id), [1]);
    assert.equal(manager.getPlaythroughsForGame(1).length, 1);
    assert.equal(manager.getTrackedDataRevision(), revisionBeforeRestore);
    assert.deepEqual(Array.from(stores.games.entries()), storedGamesBeforeRestore);
    assert.deepEqual(Array.from(stores.playthroughs.entries()), storedPlaythroughsBeforeRestore);
});

test("rejects invalid restore IDs before starting a destructive transaction", async () => {
    const { manager, stores, getTransactionCount } = createManager();
    await manager.saveTrackedGame({ id: 42, title: 'Keep me' }, 'library', 10);
    const transactionCount = getTransactionCount();
    const invalidRestores = [
        [[{ id: null, section: 'library' }], []],
        [[{ id: 0, section: 'library' }], []],
        [[{ id: 42, section: 'library' }], [{ id: -1, game_id: 42, date_finished: null, platform: 'Other' }]],
        [[{ id: 42, section: 'library' }], [{ id: 1, game_id: true, date_finished: null, platform: 'Other' }]]
    ];
    for (const [games, playthroughs] of invalidRestores) {
        await assert.rejects(manager.restoreTrackedData(games, playthroughs), /invalid record ID/);
        assert.equal(getTransactionCount(), transactionCount);
        assert.equal(stores.games.get(42).title, 'Keep me');
        assert.equal(manager.getTrackedGame(42).title, 'Keep me');
    }
});
