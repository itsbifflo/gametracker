import assert from "node:assert/strict";
import test from "node:test";

globalThis.window = { location: { hostname: "localhost" }, addEventListener() {} };
globalThis.history = {};
globalThis.document = {
    visibilityState: "visible",
    getElementById: () => null,
    querySelectorAll: () => []
};

const { refreshLocalData } = await import("../js/app.js");
const { appFeatures, state } = await import("../js/core.js");
const { dbManager } = await import("../js/database.js");

test("refreshes the visible library and details only after saved data reloads", async t => {
    let finishReload;
    let reloads = 0;
    const rendered = [];
    t.mock.method(dbManager, "reload", () => {
        reloads += 1;
        return new Promise(resolve => { finishReload = () => resolve(true); });
    });
    for (const name of ["refreshTabIndicators", "updateBackupReminderUI", "renderLibraryGrid", "syncTrackedMediaCache"]) {
        t.mock.method(appFeatures, name, () => rendered.push(name));
    }
    t.mock.method(appFeatures, "refreshOpenGameDetails", async id => rendered.push(id));
    state.currentSection = "library";
    state.activeGameDetails = { id: 42 };

    const refresh = refreshLocalData();
    await refreshLocalData(); // A focus event may follow visibilitychange.
    assert.equal(reloads, 1);
    assert.deepEqual(rendered, []);
    finishReload();
    await refresh;
    assert.deepEqual(rendered, [
        "refreshTabIndicators", "updateBackupReminderUI", "renderLibraryGrid", 42, "syncTrackedMediaCache"
    ]);
});

test("skips hidden tabs and allows another refresh after a read failure", async t => {
    const reload = t.mock.method(dbManager, "reload", async () => { throw new Error("Read failed"); });
    const errors = t.mock.method(console, "error", () => {});
    document.visibilityState = "hidden";
    await refreshLocalData();
    assert.equal(reload.mock.callCount(), 0);

    document.visibilityState = "visible";
    await refreshLocalData();
    await refreshLocalData();
    assert.equal(reload.mock.callCount(), 2);
    assert.equal(errors.mock.callCount(), 2);
});
