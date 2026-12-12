import assert from 'node:assert/strict';
import test from 'node:test';

function createElement(section, active = false) {
    const classes = new Set(active ? ['active'] : []);
    const attributes = new Map();
    const listeners = new Map();
    return {
        id: `section-${section}`,
        dataset: { section },
        classList: {
            contains: name => classes.has(name),
            toggle(name, enabled) {
                if (enabled) classes.add(name);
                else classes.delete(name);
            }
        },
        addEventListener: (type, listener) => listeners.set(type, listener),
        click: () => listeners.get('click')(),
        getAttribute: name => attributes.get(name) ?? null,
        setAttribute: (name, value) => attributes.set(name, value),
        removeAttribute: name => attributes.delete(name),
        querySelector: () => null,
        querySelectorAll: () => []
    };
}

const sectionNames = ['library', 'wishlist', 'discover', 'settings'];
const sections = sectionNames.map(name => createElement(name, name === 'library'));
const buttons = [0, 1].flatMap(() =>
    sectionNames.map(name => createElement(name, name === 'library'))
);
const windowListeners = new Map();
const frames = new Map();
let nextFrame = 0;
let historyEntries = [];
let historyIndex = 0;
let pendingHistoryIndex = null;

globalThis.history = {
    get state() { return historyEntries[historyIndex] ?? null; },
    replaceState(value) { historyEntries[historyIndex] = value; },
    pushState(value) {
        historyEntries.splice(++historyIndex, Infinity, value);
    },
    go(steps) { pendingHistoryIndex = historyIndex + steps; }
};
globalThis.window = {
    location: { hostname: 'localhost' },
    addEventListener: (type, listener) => windowListeners.set(type, listener),
    matchMedia: () => ({ matches: false })
};
globalThis.document = {
    documentElement: { classList: { add() {} } },
    addEventListener() {},
    getElementById: id => sections.find(section => section.id === id) ?? null,
    querySelector: () => null,
    querySelectorAll(selector) {
        if (selector === '.nav-btn, .bottom-nav-btn') return buttons;
        if (selector === '.screen-section') return sections;
        return [];
    }
};
globalThis.requestAnimationFrame = callback => {
    frames.set(++nextFrame, callback);
    return nextFrame;
};
globalThis.cancelAnimationFrame = id => frames.delete(id);

await import('../js/app.js');
const { appFeatures, state } = await import('../js/core.js');
const { dbManager } = await import('../js/database.js');

test.before(async () => {
    dbManager.init = async () => {};
    for (const name of [
        'pruneExpiredGameDetailsCache', 'setupTabControls', 'setupDiscoverSearch',
        'setupLocalSearch', 'setupMobileSearchKeyboardDismissal', 'setupDetailsModal',
        'setupPlaythroughForm', 'setupSettingsPanel', 'setupDiscoverLoadMore',
        'setupSwipeNavigation', 'populatePlatformDropdown',
        'setupContinuousOpenMetadataRefresh', 'updateDiscoverSearchButton',
        'clearInactiveSwipePreviews', 'scheduleSwipePreviewWarmup',
        'renderLibraryGrid', 'renderWishlistGrid', 'loadDiscoverFeed'
    ]) {
        appFeatures[name] = () => {};
    }
    await windowListeners.get('DOMContentLoaded')();
});

test.beforeEach(() => {
    const baseState = {
        section: 'library', tab: 'backlog', gameId: null, depth: 0, routeLevel: 0
    };
    historyEntries = [{ ...baseState }];
    historyIndex = 0;
    pendingHistoryIndex = null;
    Object.assign(appFeatures.routerState, baseState);
    appFeatures.applyNavigationState(baseState, true);
    frames.clear();
});

test.afterEach(async () => {
    if (pendingHistoryIndex !== null) finishHistoryTraversal();
    await appFeatures.executeNavAction(() => {});
    frames.clear();
});

function finishHistoryTraversal() {
    assert.notEqual(pendingHistoryIndex, null);
    historyIndex = pendingHistoryIndex;
    pendingHistoryIndex = null;
    windowListeners.get('popstate')({ state: history.state });
}

function assertSelected(sectionName) {
    assert.equal(state.currentSection, sectionName);
    assert.deepEqual(
        sections.filter(section => section.classList.contains('active')).map(section => section.dataset.section),
        [sectionName]
    );
    for (const button of buttons) {
        assert.equal(button.classList.contains('active'), button.dataset.section === sectionName);
        assert.equal(button.getAttribute('aria-current'), button.dataset.section === sectionName ? 'page' : null);
    }
}

function flushFrames() {
    while (frames.size) {
        const callbacks = [...frames.values()];
        frames.clear();
        callbacks.forEach(callback => callback());
    }
}

test('rapid menu clicks keep the latest section selected during delayed history traversal', async () => {
    await appFeatures.navigateTo('wishlist');
    const returningToLibrary = appFeatures.navigateTo('library');
    assert.notEqual(pendingHistoryIndex, null);

    buttons.find(button => button.dataset.section === 'discover').click();
    buttons.find(button => button.dataset.section === 'settings').click();
    assertSelected('settings');
    flushFrames();
    assertSelected('settings');

    finishHistoryTraversal();
    assertSelected('settings');
    await returningToLibrary;
    await appFeatures.executeNavAction(() => {});
    flushFrames();
    assertSelected('settings');
    assert.equal(history.state.section, 'settings');
    assert.equal(historyEntries.length, 2);

    history.go(-1);
    finishHistoryTraversal();
    assertSelected('library');
    history.go(1);
    finishHistoryTraversal();
    assertSelected('settings');
});

test('returning to the starting menu item supersedes the pending Library request', async () => {
    await appFeatures.navigateTo('wishlist');
    const returningToLibrary = appFeatures.navigateTo('library');
    const returningToWishlist = appFeatures.navigateTo('wishlist');

    finishHistoryTraversal();
    assertSelected('wishlist');
    await Promise.all([returningToLibrary, returningToWishlist]);
    assertSelected('wishlist');
    assert.equal(history.state.section, 'wishlist');
    assert.equal(historyEntries.length, 2);
});

test('a tab chosen while history is pending remains selected after it settles', async () => {
    await appFeatures.navigateTo('settings');
    const returningToLibrary = appFeatures.navigateTo('library');
    const returningToSettings = appFeatures.navigateTo('settings');
    const openingAbout = appFeatures.navigateTo('settings', 'about');

    finishHistoryTraversal();
    assertSelected('settings');
    assert.equal(state.currentTab.settings, 'about');
    await Promise.all([returningToLibrary, returningToSettings, openingAbout]);
    assert.equal(history.state.tab, 'about');
    assert.equal(state.currentTab.settings, 'about');
    assert.equal(historyEntries.length, 2);
});

test('unwinding game details does not restore a superseded section', async () => {
    await appFeatures.navigateTo('wishlist');
    appFeatures.pushRouterState({ gameId: 42, depth: 1 });
    const openingDiscover = appFeatures.navigateTo('discover');
    const openingSettings = appFeatures.navigateTo('settings');

    finishHistoryTraversal();
    assertSelected('settings');
    await Promise.all([openingDiscover, openingSettings]);
    assertSelected('settings');
    assert.deepEqual(history.state, {
        section: 'settings', tab: 'general', gameId: null, depth: 0, routeLevel: 1
    });
    history.go(-1);
    finishHistoryTraversal();
    assertSelected('library');
});
