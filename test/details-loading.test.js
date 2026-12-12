import assert from 'node:assert/strict';
import test from 'node:test';

class Element extends EventTarget {
    constructor() {
        super();
        const classes = new Set();
        this.classList = {
            add: (...values) => values.forEach(value => classes.add(value)),
            remove: (...values) => values.forEach(value => classes.delete(value)),
            contains: value => classes.has(value),
            toggle: (value, enabled) => enabled ? classes.add(value) : classes.delete(value)
        };
        this.style = {};
        this.children = [];
        this.dataset = {};
    }
    querySelector() { return null; }
    querySelectorAll() { return []; }
    contains() { return false; }
    focus() {}
    setAttribute() {}
    removeAttribute() {}
    appendChild(child) { this.children.push(child); return child; }
    insertBefore(child, reference) {
        const index = reference ? this.children.indexOf(reference) : this.children.length;
        this.children.splice(index, 0, child);
        return child;
    }
    replaceChildren(...children) { this.children = children; }
    click() { this.dispatchEvent(new Event('click')); }
}

const nodes = new Map();
function getNode(id) {
    if (!nodes.has(id)) nodes.set(id, new Element());
    return nodes.get(id);
}
globalThis.window = {
    addEventListener() {},
    matchMedia: () => ({ matches: true }),
    location: { origin: 'https://gametracker.example' }
};
globalThis.history = { pushState() {}, replaceState() {}, go() {} };
globalThis.document = Object.assign(new EventTarget(), {
    body: {}, activeElement: null,
    getElementById: getNode,
    querySelector: () => null,
    querySelectorAll: () => [],
    createElement: () => new Element(),
    createDocumentFragment: () => new Element()
});

const { appFeatures, elements, state } = await import('../js/core.js');
const { dbManager } = await import('../js/database.js');
const navigation = await import('../js/navigation.js');
const details = await import('../js/details.js');
Object.assign(appFeatures, navigation, details, { getDiscoverCache: () => null });
elements.detailTrailerIframe = null;
details.setupDetailsModal();

for (const outcome of ['success', 'failure']) {
    test(`Close works during a details request and ignores its late ${outcome}`, async t => {
        t.mock.timers.enable({ apis: ['setTimeout'] });
        t.mock.method(dbManager, 'cacheGameDetails', async () => {});
        const errors = t.mock.method(console, 'error', () => {});
        let finishRequest;
        t.mock.method(globalThis, 'fetch', () => new Promise((resolve, reject) => {
            finishRequest = () => outcome === 'success'
                ? resolve(new Response(JSON.stringify([{ id: 42, name: 'Late game' }])))
                : reject(new TypeError('Failed to fetch'));
        }));
        Object.assign(appFeatures.routerState, { gameId: null, depth: 0, routeLevel: 0 });
        state.activeGameDetails = { id: 10, notes: 'Previous game note' };
        const back = t.mock.method(appFeatures, 'safeHistoryBack', async () => {
            appFeatures.routerState.gameId = null;
            details.closeGameDetails({ immediate: true });
        });
        let openingFinished = false;
        const opening = details.openGameDetails(42).then(() => { openingFinished = true; });

        assert.equal(elements.detailTitle.textContent, 'Loading...');
        assert.equal(state.activeGameDetails, null);
        assert.equal(elements.detailNotesSection.classList.contains('hidden'), true);
        elements.btnCloseDetails.click();
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(back.mock.callCount(), 1);
        assert.equal(openingFinished, false);
        assert.equal(elements.modalDetails.classList.contains('hidden'), true);

        elements.detailTitle.textContent = 'Current screen';
        finishRequest();
        await opening;
        assert.equal(elements.detailTitle.textContent, 'Current screen');
        assert.equal(elements.modalDetails.classList.contains('hidden'), true);
        assert.equal(state.activeGameDetails, null);
        assert.equal(errors.mock.callCount(), 0);
    });
}

test('closing invalidates a pending load even if its game ID still matches the route', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let finishRequest;
    t.mock.method(globalThis, 'fetch', () => new Promise(resolve => {
        finishRequest = () => resolve(new Response('[]'));
    }));
    Object.assign(appFeatures.routerState, { gameId: null, depth: 0, routeLevel: 0 });
    const opening = details.openGameDetails(99);
    details.closeGameDetails({ immediate: true });
    elements.detailTitle.textContent = 'Closed';
    finishRequest();
    await opening;
    assert.equal(appFeatures.routerState.gameId, 99);
    assert.equal(elements.detailTitle.textContent, 'Closed');
    assert.equal(elements.modalDetails.classList.contains('hidden'), true);
});

for (const section of ['library', 'wishlist']) {
    test(`removing a DLC from ${section} keeps its loaded metadata without refetching`, async t => {
        t.mock.timers.enable({ apis: ['setTimeout'] });
        const game = {
            id: 44,
            title: 'Complete DLC',
            summary: 'The full DLC description.',
            developers: ['DLC Studio'],
            platforms: ['PC (Microsoft Windows)'],
            genres: ['Role-playing (RPG)'],
            themes: ['Fantasy'],
            game_modes: ['Single player'],
            user_rating: 85,
            critic_rating: 90,
            section,
            notes: 'Saved note',
            dlcs: []
        };
        let trackedGame = game;
        t.mock.method(dbManager, 'getTrackedGame', id => id === game.id ? trackedGame : null);
        t.mock.method(dbManager, 'getAllTrackedGames', () => [{
            id: 12,
            dlcs: JSON.stringify([{ id: game.id, title: game.title }])
        }]);
        t.mock.method(dbManager, 'getMetadataEntry', () => null);
        const request = t.mock.method(globalThis, 'fetch', async () => new Response('[]'));
        Object.assign(appFeatures.routerState, { gameId: null, depth: 0, routeLevel: 0 });
        state.activeGameDetails = null;
        state.discoverSearchResults = [];

        await details.openGameDetails(game.id);
        assert.equal(state.activeGameDetails.id, game.id);
        assert.equal(elements.detailSummary.textContent, game.summary);
        assert.equal(elements.detailNotesSection.classList.contains('hidden'), false);
        elements.detailScrollableContent.scrollTop = 240;
        const loadedGame = state.activeGameDetails;

        trackedGame = null;
        await details.refreshOpenGameDetails(game.id);

        assert.equal(elements.detailSummary.textContent, game.summary);
        assert.equal(elements.detailDeveloper.textContent, game.developers[0]);
        assert.equal(elements.detailDeveloper.classList.contains('hidden'), false);
        for (const name of ['Platforms', 'Genres', 'Themes', 'GameModes', 'Ratings']) {
            assert.equal(elements[`detail${name}Section`].classList.contains('hidden'), false);
        }
        assert.equal(elements.detailUserRating.textContent, '85%');
        assert.equal(elements.detailCriticRating.textContent, '90%');
        assert.equal(state.activeGameDetails, loadedGame);
        assert.equal(elements.detailScrollableContent.scrollTop, 240);
        assert.equal(elements.detailNotesSection.classList.contains('hidden'), true);
        assert.equal(elements.playthroughsSection.classList.contains('hidden'), true);
        assert.equal(elements.btnLibraryToggle.children[1].textContent, 'Add to Library');
        assert.equal(elements.btnWishlistToggle.title, 'Add to Wishlist');
        assert.equal(request.mock.callCount(), 0);
    });
}

test('a different DLC still opens from its parent and replaces partial details when fetched', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let cachedEntry = null;
    t.mock.method(dbManager, 'getTrackedGame', () => null);
    t.mock.method(dbManager, 'getAllTrackedGames', () => [{
        id: 12,
        dlcs: [{ id: 45, title: 'Another DLC' }]
    }]);
    t.mock.method(dbManager, 'getMetadataEntry', () => cachedEntry);
    t.mock.method(dbManager, 'cacheGameDetails', async games => {
        cachedEntry = {
            id: 45,
            fetched_at: Math.floor(Date.now() / 1000),
            metadata: JSON.stringify(games[0])
        };
    });
    let finishRequest;
    const request = t.mock.method(globalThis, 'fetch', () => new Promise(resolve => {
        finishRequest = () => resolve(new Response(JSON.stringify([{
            id: 45,
            name: 'Another DLC',
            summary: 'The newly fetched description.'
        }])));
    }));
    Object.assign(appFeatures.routerState, { gameId: 44, depth: 1, routeLevel: 0 });
    state.activeGameDetails = { id: 44, summary: 'Previous DLC description.' };
    state.discoverSearchResults = [];
    elements.detailStoreLinks.replaceChildren();

    await details.openGameDetails(45);
    assert.equal(state.activeGameDetails.id, 45);
    assert.equal(elements.detailTitle.textContent, 'Another DLC');
    assert.equal(elements.detailSummary.textContent, 'No description available.');
    assert.equal(request.mock.callCount(), 1);

    await details.refreshOpenGameDetails(45);
    finishRequest();
    await new Promise(resolve => setImmediate(resolve));

    assert.equal(state.activeGameDetails.id, 45);
    assert.equal(elements.detailSummary.textContent, 'The newly fetched description.');
    assert.equal(request.mock.callCount(), 1);
});
