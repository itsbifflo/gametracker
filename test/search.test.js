import assert from "node:assert/strict";
import test from "node:test";

globalThis.window = {
    location: { hostname: "localhost" },
    addEventListener() {}
};
globalThis.document = {
    activeElement: null,
    addEventListener() {},
    createElement() {
        return createElement();
    },
    getElementById() {
        return null;
    },
    querySelectorAll() {
        return [];
    }
};

function createElement(initialClasses = []) {
    const classes = new Set(initialClasses);
    const listeners = new Map();
    const element = {
        children: [],
        dataset: {},
        value: "",
        selectionStart: 0,
        classList: {
            add(...tokens) {
                tokens.forEach(token => classes.add(token));
            },
            contains(token) {
                return classes.has(token);
            },
            remove(...tokens) {
                tokens.forEach(token => classes.delete(token));
            },
            toggle(token, force) {
                const shouldAdd = force === undefined ? !classes.has(token) : force;
                if (shouldAdd) classes.add(token);
                else classes.delete(token);
                return shouldAdd;
            }
        },
        addEventListener(type, listener) {
            if (!listeners.has(type)) listeners.set(type, []);
            listeners.get(type).push(listener);
        },
        appendChild(child) {
            child.remove?.();
            child.parentElement = this;
            this.children.push(child);
            return child;
        },
        insertBefore(child, reference) {
            child.remove?.();
            child.parentElement = this;
            if (!reference) {
                this.children.push(child);
                return child;
            }
            const index = this.children.indexOf(reference);
            this.children.splice(index === -1 ? this.children.length : index, 0, child);
            return child;
        },
        replaceChildren(...children) {
            this.children.forEach(child => {
                child.parentElement = null;
            });
            this.children = [];
            children.forEach(child => this.appendChild(child));
        },
        remove() {
            if (!this.parentElement) return;
            const index = this.parentElement.children.indexOf(this);
            if (index !== -1) this.parentElement.children.splice(index, 1);
            this.parentElement = null;
        },
        contains(target) {
            return target === this || this.children.includes(target) ||
                this.children.some(child => child.contains?.(target));
        },
        closest(selector) {
            if (!selector.startsWith('.')) return null;
            const className = selector.slice(1);
            let current = this;
            while (current) {
                if (current.className?.split(/\s+/).includes(className)) return current;
                current = current.parentElement;
            }
            return null;
        },
        dispatch(type, event = {}) {
            for (const listener of listeners.get(type) || []) listener(event);
        },
        listenerCount(type) {
            return listeners.get(type)?.length || 0;
        },
        focus() {
            this.focusCount = (this.focusCount || 0) + 1;
            document.activeElement = this;
        }
    };

    Object.defineProperty(element, "innerHTML", {
        get() {
            return "";
        },
        set(value) {
            if (value === "") this.children = [];
        }
    });

    return element;
}

const {
    filterAndScoreGames,
    renderHashtagSuggestions,
    setupMobileSearchKeyboardDismissal,
    setupLocalSearch
} = await import("../js/search.js");
const { dbManager } = await import("../js/database.js");
const {
    appFeatures,
    elements,
    hideSearchSuggestions,
    resetSearchSuggestionScroll,
    state
} = await import("../js/core.js");

test("resets a suggestion dropdown to the top whenever it closes", () => {
    const suggestions = createElement();
    suggestions.scrollTop = 144;

    hideSearchSuggestions(suggestions);

    assert.equal(suggestions.classList.contains("hidden"), true);
    assert.equal(suggestions.scrollTop, 0);
});

test("resets a visible suggestion dropdown after it is populated", () => {
    const suggestions = createElement();
    suggestions.scrollTop = 144;

    resetSearchSuggestionScroll(suggestions);

    assert.equal(suggestions.scrollTop, 0);
});

test("does not double-count canonical and alternative title matches", () => {
    const dateSortedGames = [
        {
            id: 2,
            title: "Vampire Survivors: Example DLC",
            alternative_names: []
        },
        {
            id: 1,
            title: "Vampire Survivors",
            alternative_names: ["VampireSurvivors.exe"]
        }
    ];

    assert.deepEqual(
        filterAndScoreGames(dateSortedGames, "vampire survivors").map(game => game.id),
        [2, 1]
    );
});

test("searches unavailable IGDB games by their displayed ID", () => {
    const games = [{
        id: 123456,
        title: "Loading...",
        igdb_unavailable: 1
    }];

    assert.deepEqual(
        filterAndScoreGames(games, "123456").map(game => game.id),
        [123456]
    );
    assert.deepEqual(filterAndScoreGames(games, "loading"), []);
});

test("matches complete tags containing slashes, percentages, plus signs and ampersands", () => {
    const tags = [
        "#action/adventure", "#9/10", "#100%", "#50%done",
        "#ng+", "#ng++", "#ps+", "#hack&slash"
    ];
    const games = tags.map((tag, index) => ({ id: index + 1, notes: `Played (${tag}).` }));

    tags.forEach((tag, index) => {
        assert.deepEqual(
            filterAndScoreGames(games, tag.toUpperCase()).map(game => game.id),
            [index + 1],
            tag
        );
    });
    for (const prefix of ["#action", "#9", "#100", "#50", "#ng", "#ps", "#hack"]) {
        assert.deepEqual(filterAndScoreGames(games, prefix), [], prefix);
    }
    assert.deepEqual(filterAndScoreGames(games, "#untagged"), []);
});

test("preserves Unicode tags and whitespace and sentence punctuation boundaries", () => {
    const tags = ["#café", "#cafe\u0301", "#日本語", "#must_play", "#co-op", "#🎮", "#🇨🇿", "#👍🏽", "#👨‍👩‍👧‍👦"];
    const games = tags.map((tag, index) => ({ id: index + 1, notes: tag }));

    tags.forEach((tag, index) => {
        assert.deepEqual(
            filterAndScoreGames(games, tag).map(game => game.id),
            [index + 1],
            tag
        );
    });
    for (const separator of [" ", "\n", ".", ",", "!", "?", "(", ")", ":", ";", "'", "\"", "@"]) {
        const separatedGames = [{ id: 1, notes: `#ng++${separator}extra` }];
        assert.deepEqual(
            filterAndScoreGames(separatedGames, "#ng++").map(game => game.id),
            [1],
            JSON.stringify(separator)
        );
        assert.deepEqual(filterAndScoreGames(separatedGames, "#ng++extra"), []);
    }
});

test("suggests, counts and inserts complete tags containing the added symbols", () => {
    const originalGames = dbManager.games;
    const originalInput = elements.detailNotesInput;
    const originalSuggestions = elements.notesSearchSuggestions;
    const input = createElement();
    const suggestions = createElement(["hidden"]);
    const tags = ["#action/adventure", "#100%", "#ng++", "#hack&slash"];
    const notes = tags.join(" ");

    input.value = "#";
    input.selectionStart = 1;
    elements.detailNotesInput = input;
    elements.notesSearchSuggestions = suggestions;
    dbManager.games = new Map([
        [1, { id: 1, section: "library", notes: `${notes} ${notes}` }],
        [2, { id: 2, section: "wishlist", notes: notes.toUpperCase() }]
    ]);

    try {
        renderHashtagSuggestions("notes");
        assert.deepEqual(new Set(suggestions.children.map(chip => chip.title)), new Set(tags));
        assert.ok(suggestions.children.every(chip => chip.children[2].textContent === 2));

        ["#action/", "#100%", "#ng+", "#hack&"].forEach((prefix, index) => {
            input.value = `Played ${prefix}`;
            input.selectionStart = input.value.length;
            renderHashtagSuggestions("notes");
            assert.deepEqual(suggestions.children.map(chip => chip.title), [tags[index]]);
            suggestions.dispatch("click", {
                target: suggestions.children[0],
                detail: 1,
                stopPropagation() {}
            });
            assert.equal(input.value, `Played ${tags[index]} `);
            assert.equal(input.selectionStart, input.value.length);
        });
    } finally {
        dbManager.games = originalGames;
        elements.detailNotesInput = originalInput;
        elements.notesSearchSuggestions = originalSuggestions;
    }
});

test("omits the untagged utility filter from note-editor suggestions", () => {
    const originalGames = dbManager.games;
    const originalInput = elements.detailNotesInput;
    const originalSuggestions = elements.notesSearchSuggestions;
    const input = createElement();
    const suggestions = createElement(["hidden"]);

    input.value = "#";
    input.selectionStart = 1;
    suggestions.scrollTop = 144;
    elements.detailNotesInput = input;
    elements.notesSearchSuggestions = suggestions;
    dbManager.games = new Map([
        [1, { id: 1, section: "library", notes: "Loved it #cozy" }],
        [2, { id: 2, section: "library", notes: "No hashtags here" }]
    ]);

    try {
        renderHashtagSuggestions("notes");
        assert.deepEqual(suggestions.children.map(child => child.title), ["#cozy"]);
        assert.equal(suggestions.classList.contains("hidden"), false);
        assert.equal(suggestions.scrollTop, 0);
    } finally {
        dbManager.games = originalGames;
        elements.detailNotesInput = originalInput;
        elements.notesSearchSuggestions = originalSuggestions;
    }
});

test("activates suggestion buttons through their native keyboard click", () => {
    const originalGames = dbManager.games;
    const originalInput = elements.detailNotesInput;
    const originalSuggestions = elements.notesSearchSuggestions;
    const originalCounter = elements.notesCharCounter;
    const input = createElement();
    const suggestions = createElement(["hidden"]);
    const counter = createElement();
    let mouseDownPrevented = false;
    let clickStopped = false;

    input.value = "#co";
    input.selectionStart = 3;
    elements.detailNotesInput = input;
    elements.notesSearchSuggestions = suggestions;
    elements.notesCharCounter = counter;
    dbManager.games = new Map([
        [1, { id: 1, section: "library", notes: "Loved it #cozy" }]
    ]);

    try {
        renderHashtagSuggestions("notes");
        const chip = suggestions.children[0];

        assert.equal(chip.type, "button");
        suggestions.dispatch("mousedown", {
            target: chip,
            preventDefault() {
                mouseDownPrevented = true;
            }
        });
        assert.equal(input.value, "#co");

        suggestions.dispatch("click", {
            target: chip,
            stopPropagation() {
                clickStopped = true;
            }
        });

        assert.equal(mouseDownPrevented, true);
        assert.equal(clickStopped, true);
        assert.equal(input.value, "#cozy ");
        assert.equal(input.selectionStart, 6);
        assert.equal(input.selectionEnd, 6);
        assert.equal(input.focusCount, 1);
        assert.equal(suggestions.classList.contains("hidden"), true);
        assert.equal(counter.textContent, "6 / 2000");
    } finally {
        dbManager.games = originalGames;
        elements.detailNotesInput = originalInput;
        elements.notesSearchSuggestions = originalSuggestions;
        elements.notesCharCounter = originalCounter;
    }
});

test("advances keyboard focus and closes suggestions after the final chip", () => {
    const originalGames = dbManager.games;
    const originalInput = elements.librarySearchInput;
    const originalSuggestions = elements.librarySearchSuggestions;
    const originalClearButton = elements.librarySearchClearBtn;
    const originalRender = appFeatures.renderLibraryGrid;
    const originalQuery = state.librarySearchQuery;
    const input = createElement();
    const suggestions = createElement(["hidden"]);
    const clearButton = createElement(["hidden"]);
    let renderCount = 0;

    input.value = "#";
    input.selectionStart = 1;
    elements.librarySearchInput = input;
    elements.librarySearchSuggestions = suggestions;
    elements.librarySearchClearBtn = clearButton;
    appFeatures.renderLibraryGrid = () => {
        renderCount++;
    };
    dbManager.games = new Map([
        [1, { id: 1, section: "library", notes: "Relaxing #cozy" }],
        [2, { id: 2, section: "library", notes: "Long journey #rpg" }]
    ]);

    try {
        renderHashtagSuggestions("library");
        const firstChip = suggestions.children[0];
        suggestions.dispatch("click", {
            target: firstChip,
            detail: 0,
            stopPropagation() {}
        });

        const focusedNextChip = suggestions.children.find(chip => chip.focusCount === 1);
        assert.equal(input.value, "#cozy ");
        assert.equal(focusedNextChip.title, "#rpg");

        suggestions.dispatch("click", {
            target: focusedNextChip,
            detail: 0,
            stopPropagation() {}
        });

        assert.equal(input.value, "#cozy #rpg ");
        assert.equal(renderCount, 2);
        assert.equal(input.focusCount, 2);
        assert.equal(suggestions.classList.contains("hidden"), true);
    } finally {
        dbManager.games = originalGames;
        elements.librarySearchInput = originalInput;
        elements.librarySearchSuggestions = originalSuggestions;
        elements.librarySearchClearBtn = originalClearButton;
        appFeatures.renderLibraryGrid = originalRender;
        state.librarySearchQuery = originalQuery;
    }
});

test("closes pointer suggestions before newly inserted tags can inherit hover", () => {
    const originalGames = dbManager.games;
    const originalInput = elements.librarySearchInput;
    const originalSuggestions = elements.librarySearchSuggestions;
    const originalClearButton = elements.librarySearchClearBtn;
    const originalRender = appFeatures.renderLibraryGrid;
    const originalQuery = state.librarySearchQuery;
    const input = createElement();
    const suggestions = createElement(["hidden"]);
    const clearButton = createElement(["hidden"]);

    input.value = "#rp";
    input.selectionStart = 3;
    elements.librarySearchInput = input;
    elements.librarySearchSuggestions = suggestions;
    elements.librarySearchClearBtn = clearButton;
    appFeatures.renderLibraryGrid = () => {};
    dbManager.games = new Map([
        [1, { id: 1, section: "library", notes: "Relaxing #cozy" }],
        [2, { id: 2, section: "library", notes: "Long journey #rpg" }]
    ]);

    try {
        renderHashtagSuggestions("library");
        const rpgChip = suggestions.children[0];
        assert.equal(rpgChip.title, "#rpg");

        suggestions.dispatch("click", {
            target: rpgChip,
            detail: 1,
            stopPropagation() {}
        });

        assert.equal(input.value, "#rpg ");
        assert.deepEqual(suggestions.children.map(chip => chip.title), ["#cozy", "#rpg"]);
        assert.equal(suggestions.children[1], rpgChip);
        assert.equal(suggestions.classList.contains("hidden"), true);
    } finally {
        dbManager.games = originalGames;
        elements.librarySearchInput = originalInput;
        elements.librarySearchSuggestions = originalSuggestions;
        elements.librarySearchClearBtn = originalClearButton;
        appFeatures.renderLibraryGrid = originalRender;
        state.librarySearchQuery = originalQuery;
    }
});

test("cancels a pending debounced render when a suggestion is selected", () => {
    const originalInput = elements.librarySearchInput;
    const originalSuggestions = elements.librarySearchSuggestions;
    const originalClearButton = elements.librarySearchClearBtn;
    const originalContainer = elements.librarySearchBarContainer;
    const originalRender = appFeatures.renderLibraryGrid;
    const originalGames = dbManager.games;
    const originalQuery = state.librarySearchQuery;
    const originalSetTimeout = globalThis.setTimeout;
    const originalClearTimeout = globalThis.clearTimeout;
    const input = createElement();
    const suggestions = createElement(["hidden"]);
    const clearButton = createElement(["hidden"]);
    const container = createElement();
    const timers = new Map();
    let nextTimerId = 1;

    input.value = "#rp";
    input.selectionStart = 3;
    container.appendChild(input);
    container.appendChild(clearButton);
    container.appendChild(suggestions);
    elements.librarySearchInput = input;
    elements.librarySearchSuggestions = suggestions;
    elements.librarySearchClearBtn = clearButton;
    elements.librarySearchBarContainer = container;
    appFeatures.renderLibraryGrid = () => {};
    dbManager.games = new Map([
        [1, { id: 1, section: "library", notes: "Relaxing #cozy" }],
        [2, { id: 2, section: "library", notes: "Long journey #rpg" }]
    ]);
    globalThis.setTimeout = callback => {
        const timerId = nextTimerId++;
        timers.set(timerId, { callback, canceled: false });
        return timerId;
    };
    globalThis.clearTimeout = timerId => {
        const timer = timers.get(timerId);
        if (timer) timer.canceled = true;
    };

    try {
        setupLocalSearch();
        input.dispatch("input", { target: input });
        renderHashtagSuggestions("library");
        const rpgChip = suggestions.children[0];

        suggestions.dispatch("click", {
            target: rpgChip,
            detail: 1,
            stopPropagation() {}
        });

        assert.equal(timers.size, 1);
        assert.equal(timers.get(1).canceled, true);
        for (const timer of timers.values()) {
            if (!timer.canceled) timer.callback();
        }
        assert.equal(input.value, "#rpg ");
        assert.equal(suggestions.classList.contains("hidden"), true);
    } finally {
        globalThis.setTimeout = originalSetTimeout;
        globalThis.clearTimeout = originalClearTimeout;
        elements.librarySearchInput = originalInput;
        elements.librarySearchSuggestions = originalSuggestions;
        elements.librarySearchClearBtn = originalClearButton;
        elements.librarySearchBarContainer = originalContainer;
        appFeatures.renderLibraryGrid = originalRender;
        dbManager.games = originalGames;
        state.librarySearchQuery = originalQuery;
    }
});

test("reconciles hashtag suggestions by tag without accumulating listeners", () => {
    const originalGames = dbManager.games;
    const originalInput = elements.librarySearchInput;
    const originalSuggestions = elements.librarySearchSuggestions;
    const originalClearButton = elements.librarySearchClearBtn;
    const originalRender = appFeatures.renderLibraryGrid;
    const originalQuery = state.librarySearchQuery;
    const input = createElement();
    const suggestions = createElement(["hidden"]);
    const clearButton = createElement(["hidden"]);

    input.value = "#";
    input.selectionStart = 1;
    elements.librarySearchInput = input;
    elements.librarySearchSuggestions = suggestions;
    elements.librarySearchClearBtn = clearButton;
    appFeatures.renderLibraryGrid = () => {};
    dbManager.games = new Map([
        [1, { id: 1, section: "library", notes: "Relaxing #cozy #rpg" }],
        [2, { id: 2, section: "library", notes: "No tags yet" }]
    ]);

    try {
        renderHashtagSuggestions("library");
        const cozyChip = suggestions.children.find(chip => chip.title === "#cozy");
        cozyChip.focus();
        suggestions.scrollTop = 84;

        dbManager.games = new Map([
            [1, { id: 1, section: "library", notes: "Relaxing #cozy #rpg" }],
            [2, { id: 2, section: "library", notes: "Another #cozy game" }]
        ]);
        renderHashtagSuggestions("library");

        const refreshedCozyChip = suggestions.children.find(chip => chip.title === "#cozy");
        assert.equal(refreshedCozyChip, cozyChip);
        assert.equal(document.activeElement, cozyChip);
        assert.equal(refreshedCozyChip.children[2].textContent, 2);
        assert.equal(suggestions.scrollTop, 0);
        assert.equal(suggestions.listenerCount("mousedown"), 1);
        assert.equal(suggestions.listenerCount("click"), 1);

        suggestions.dispatch("click", {
            target: cozyChip,
            detail: 1,
            stopPropagation() {}
        });
        assert.equal(
            suggestions.children.find(chip => chip.title === "#cozy"),
            cozyChip
        );
        assert.equal(input.value, "#cozy ");
        assert.equal(suggestions.classList.contains("hidden"), true);
    } finally {
        dbManager.games = originalGames;
        elements.librarySearchInput = originalInput;
        elements.librarySearchSuggestions = originalSuggestions;
        elements.librarySearchClearBtn = originalClearButton;
        appFeatures.renderLibraryGrid = originalRender;
        state.librarySearchQuery = originalQuery;
    }
});

test("hides suggestions when keyboard focus leaves their input and chips", () => {
    const libraryInput = createElement();
    const wishlistInput = createElement();
    const notesInput = createElement();
    const libraryClearButton = createElement();
    const wishlistClearButton = createElement();
    const libraryContainer = createElement();
    const wishlistContainer = createElement();
    const librarySuggestions = createElement();
    const wishlistSuggestions = createElement();
    const notesSuggestions = createElement();
    librarySuggestions.scrollTop = 80;
    wishlistSuggestions.scrollTop = 96;
    notesSuggestions.scrollTop = 112;

    Object.assign(elements, {
        librarySearchInput: libraryInput,
        librarySearchClearBtn: libraryClearButton,
        librarySearchBarContainer: libraryContainer,
        librarySearchSuggestions: librarySuggestions,
        wishlistSearchInput: wishlistInput,
        wishlistSearchClearBtn: wishlistClearButton,
        wishlistSearchBarContainer: wishlistContainer,
        wishlistSearchSuggestions: wishlistSuggestions,
        detailNotesInput: notesInput,
        notesSearchSuggestions: notesSuggestions
    });
    libraryContainer.appendChild(libraryInput);
    libraryContainer.appendChild(libraryClearButton);
    libraryContainer.appendChild(librarySuggestions);
    wishlistContainer.appendChild(wishlistInput);
    wishlistContainer.appendChild(wishlistClearButton);
    wishlistContainer.appendChild(wishlistSuggestions);

    setupLocalSearch();
    const librarySuggestion = createElement();
    const nextLibrarySuggestion = createElement();
    const tab = createElement();
    librarySuggestions.appendChild(librarySuggestion);
    librarySuggestions.appendChild(nextLibrarySuggestion);
    libraryInput.dispatch("blur", { relatedTarget: libraryClearButton });
    libraryContainer.dispatch("focusout", { relatedTarget: libraryClearButton });
    assert.equal(librarySuggestions.classList.contains("hidden"), false);
    assert.equal(librarySuggestions.scrollTop, 80);

    libraryContainer.dispatch("focusout", { relatedTarget: librarySuggestion });
    assert.equal(librarySuggestions.classList.contains("hidden"), false);
    assert.equal(librarySuggestions.scrollTop, 80);

    libraryContainer.dispatch("focusout", { relatedTarget: nextLibrarySuggestion });
    assert.equal(librarySuggestions.classList.contains("hidden"), false);
    libraryContainer.dispatch("focusout", { relatedTarget: libraryInput });
    assert.equal(librarySuggestions.classList.contains("hidden"), false);
    libraryContainer.dispatch("focusout", { relatedTarget: tab });
    assert.equal(librarySuggestions.classList.contains("hidden"), true);
    assert.equal(librarySuggestions.scrollTop, 0);

    libraryInput.dispatch("blur", { relatedTarget: null });
    wishlistInput.dispatch("blur", { relatedTarget: null });
    notesInput.dispatch("blur", { relatedTarget: null });

    assert.equal(librarySuggestions.classList.contains("hidden"), true);
    assert.equal(wishlistSuggestions.classList.contains("hidden"), true);
    assert.equal(notesSuggestions.classList.contains("hidden"), true);
    assert.equal(librarySuggestions.scrollTop, 0);
    assert.equal(wishlistSuggestions.scrollTop, 0);
    assert.equal(notesSuggestions.scrollTop, 0);
});

test("blurs a focused search input when the mobile keyboard closes", () => {
    const documentListeners = new Map();
    const viewportListeners = new Map();
    const documentObject = {
        activeElement: null,
        addEventListener(type, listener) {
            documentListeners.set(type, listener);
        },
        removeEventListener(type) {
            documentListeners.delete(type);
        }
    };
    const viewport = {
        height: 800,
        addEventListener(type, listener) {
            viewportListeners.set(type, listener);
        },
        removeEventListener(type) {
            viewportListeners.delete(type);
        }
    };
    const input = {
        value: "cozy",
        blurCount: 0,
        matches(selector) {
            return selector === 'input[type="search"]';
        },
        blur() {
            this.blurCount++;
            documentObject.activeElement = null;
            documentListeners.get("focusout")?.({ target: this });
        }
    };

    const cleanup = setupMobileSearchKeyboardDismissal({
        viewport,
        documentObject,
        keyboardHeightThreshold: 150,
        mobileDevice: true
    });

    documentObject.activeElement = input;
    documentListeners.get("focusin")({ target: input });

    viewport.height = 500;
    viewportListeners.get("resize")();
    assert.equal(input.blurCount, 0);

    viewport.height = 580;
    viewportListeners.get("resize")();
    assert.equal(input.blurCount, 0);

    viewport.height = 780;
    viewportListeners.get("resize")();
    assert.equal(input.blurCount, 1);
    assert.equal(input.value, "cozy");

    cleanup();
    assert.equal(documentListeners.size, 0);
    assert.equal(viewportListeners.size, 0);
});

test("does not mistake a small mobile viewport resize for keyboard dismissal", () => {
    const documentListeners = new Map();
    const viewportListeners = new Map();
    const documentObject = {
        activeElement: null,
        addEventListener(type, listener) {
            documentListeners.set(type, listener);
        },
        removeEventListener() {}
    };
    const viewport = {
        height: 800,
        addEventListener(type, listener) {
            viewportListeners.set(type, listener);
        },
        removeEventListener() {}
    };
    const input = {
        blurCount: 0,
        matches(selector) {
            return selector === 'input[type="search"]';
        },
        blur() {
            this.blurCount++;
        }
    };

    setupMobileSearchKeyboardDismissal({
        viewport,
        documentObject,
        keyboardHeightThreshold: 150,
        mobileDevice: true
    });

    documentObject.activeElement = input;
    documentListeners.get("focusin")({ target: input });
    viewport.height = 690;
    viewportListeners.get("resize")();
    viewport.height = 800;
    viewportListeners.get("resize")();

    assert.equal(input.blurCount, 0);
});

test("does not monitor desktop visual viewport resizes as keyboard activity", () => {
    const documentListeners = new Map();
    const viewportListeners = new Map();
    const documentObject = {
        addEventListener(type, listener) {
            documentListeners.set(type, listener);
        }
    };
    const viewport = {
        height: 800,
        addEventListener(type, listener) {
            viewportListeners.set(type, listener);
        }
    };

    const cleanup = setupMobileSearchKeyboardDismissal({
        viewport,
        documentObject,
        keyboardHeightThreshold: 150,
        mobileDevice: false
    });

    viewport.height = 500;
    viewport.height = 800;

    assert.equal(documentListeners.size, 0);
    assert.equal(viewportListeners.size, 0);
    assert.doesNotThrow(cleanup);
});

test("resets the mobile keyboard height baseline after orientation changes", () => {
    const documentListeners = new Map();
    const viewportListeners = new Map();
    const documentObject = {
        activeElement: null,
        addEventListener(type, listener) {
            documentListeners.set(type, listener);
        },
        removeEventListener() {}
    };
    const viewport = {
        width: 400,
        height: 800,
        addEventListener(type, listener) {
            viewportListeners.set(type, listener);
        },
        removeEventListener() {}
    };
    const createInput = () => ({
        blurCount: 0,
        matches(selector) {
            return selector === 'input[type="search"]';
        },
        blur() {
            this.blurCount++;
            documentObject.activeElement = null;
            documentListeners.get("focusout")?.({ target: this });
        }
    });

    setupMobileSearchKeyboardDismissal({
        viewport,
        documentObject,
        keyboardHeightThreshold: 150,
        mobileDevice: true
    });

    const portraitInput = createInput();
    documentObject.activeElement = portraitInput;
    documentListeners.get("focusin")({ target: portraitInput });
    viewport.height = 500;
    viewportListeners.get("resize")();

    viewport.width = 800;
    viewport.height = 250;
    viewportListeners.get("resize")();
    assert.equal(portraitInput.blurCount, 0);

    viewport.height = 450;
    viewportListeners.get("resize")();
    assert.equal(portraitInput.blurCount, 1);

    const landscapeInput = createInput();
    documentObject.activeElement = landscapeInput;
    documentListeners.get("focusin")({ target: landscapeInput });
    viewport.height = 250;
    viewportListeners.get("resize")();

    viewport.width = 400;
    viewport.height = 500;
    viewportListeners.get("resize")();
    assert.equal(landscapeInput.blurCount, 0);

    viewport.height = 800;
    viewportListeners.get("resize")();
    assert.equal(landscapeInput.blurCount, 1);
});
