import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const indexSource = readFileSync(new URL("../index.html", import.meta.url), "utf8");

test("exposes persistent names and dialog relationships in the application shell", () => {
    for (const fragment of [
        'aria-label="Sidebar navigation"',
        'aria-label="Bottom navigation"',
        'aria-label="Search library"',
        'aria-label="Search wishlist"',
        'aria-label="Search games"',
        'aria-label="Playthrough date filters"',
        'aria-label="Close game details"',
        '<main class="main-content" tabindex="-1">',
        'id="detail-scrollable-content" tabindex="-1"',
        'role="dialog" aria-modal="true" aria-labelledby="detail-title"',
        'aria-labelledby="custom-dialog-title" aria-describedby="custom-dialog-message"',
        '<label for="playthrough-platform">Platform</label>',
        'id="playthrough-date-label">Finish Date</span>',
        'aria-labelledby="playthrough-date-label"',
        'id="btn-playthrough-no-date"',
        'aria-controls="playthrough-date"',
        '>No Date?</button>',
        'id="manual-game-title-label">Game Title</span>',
        'aria-labelledby="manual-game-title-label"',
        'aria-labelledby="detail-notes-title"'
    ]) {
        assert.ok(indexSource.includes(fragment), `missing ${fragment}`);
    }

    assert.equal(indexSource.includes('<label for="manual-game-title">'), false);

    const settingsAboutPanel = indexSource.match(
        /<div id="settings-about-panel"[^>]*>/
    )?.[0];
    assert.ok(settingsAboutPanel);
    assert.equal(/\btabindex=/.test(settingsAboutPanel), false);

    const playthroughDateInput = indexSource.match(
        /<input type="date" id="playthrough-date"[^>]*>/
    )?.[0];
    assert.ok(playthroughDateInput);
    assert.equal(/\brequired\b/.test(playthroughDateInput), false);

    const playthroughForm = indexSource.match(
        /<form id="form-add-playthrough"[^>]*>/
    )?.[0];
    assert.ok(playthroughForm);
    assert.equal(/\bnovalidate\b/.test(playthroughForm), true);
});

test("hides every static Material Symbol from the accessibility tree", () => {
    const symbolTags = indexSource.match(/<span\b[^>]*material-symbols-rounded[^>]*>/g) || [];

    assert.ok(symbolTags.length > 0);
    assert.equal(
        symbolTags.every(tag => tag.includes('aria-hidden="true"')),
        true
    );
});

globalThis.window = {
    addEventListener() {}
};

let querySelectorResult = null;
let querySelectorAllResult = [];
globalThis.document = {
    getElementById() {
        return null;
    },
    querySelector() {
        return querySelectorResult;
    },
    querySelectorAll() {
        return querySelectorAllResult;
    }
};

const { syncModalIsolation } = await import("../js/core.js");

function createIsolationElement({ hidden = false, closing = false } = {}) {
    const attributes = new Map();
    return {
        attributes,
        inert: false,
        classList: {
            contains(token) {
                if (token === 'hidden') return hidden;
                if (token === 'is-closing') return closing;
                return false;
            }
        },
        removeAttribute(name) {
            attributes.delete(name);
        },
        setAttribute(name, value) {
            attributes.set(name, value);
        },
        setHidden(value) {
            hidden = value;
        },
        setClosing(value) {
            closing = value;
        }
    };
}

test("isolates the app and any background dialog while preserving a modal stack", () => {
    const appContainer = createIsolationElement();
    const detailsBackdrop = createIsolationElement();
    const customDialogBackdrop = createIsolationElement();
    querySelectorResult = appContainer;
    querySelectorAllResult = [detailsBackdrop, customDialogBackdrop];

    syncModalIsolation();

    assert.equal(appContainer.inert, true);
    assert.equal(appContainer.attributes.get('aria-hidden'), 'true');
    assert.equal(detailsBackdrop.inert, true);
    assert.equal(detailsBackdrop.attributes.get('aria-hidden'), 'true');
    assert.equal(customDialogBackdrop.inert, false);

    customDialogBackdrop.setHidden(true);
    detailsBackdrop.setClosing(true);
    syncModalIsolation();

    assert.equal(detailsBackdrop.inert, true);
    assert.equal(detailsBackdrop.attributes.get('aria-hidden'), 'true');
    assert.equal(appContainer.inert, false);
    assert.equal(appContainer.attributes.has('aria-hidden'), false);

    detailsBackdrop.setHidden(true);
    detailsBackdrop.setClosing(false);
    syncModalIsolation();

    assert.equal(appContainer.inert, false);
    assert.equal(appContainer.attributes.has('aria-hidden'), false);
});
