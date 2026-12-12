import assert from "node:assert/strict";
import test from "node:test";

globalThis.window = {
    location: { hostname: "localhost" },
    addEventListener() {}
};

function createElement(initialClasses = []) {
    const classes = new Set(initialClasses);
    return {
        innerHTML: "",
        value: "",
        listeners: new Map(),
        addEventListener(type, listener) {
            this.listeners.set(type, listener);
        },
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
                if (shouldAdd) {
                    classes.add(token);
                } else {
                    classes.delete(token);
                }
                return shouldAdd;
            }
        }
    };
}

const detailElements = {
    "detail-notes-section": createElement(),
    "notes-view-mode": createElement(["hidden"]),
    "notes-empty-mode": createElement(["hidden"]),
    "notes-edit-mode": createElement(),
    "notes-display-text": createElement(),
    "detail-notes-input": createElement(),
    "notes-char-counter": createElement(),
    "form-add-playthrough": createElement(),
    "playthrough-platform": createElement(),
    "playthrough-date": createElement(),
    "playthrough-date-display": createElement(),
    "btn-playthrough-no-date": Object.assign(createElement(["hidden"]), {
        textContent: "No Date?"
    }),
    "btn-add-playthrough": createElement(["hidden"]),
    "btn-cancel-playthrough": createElement()
};

globalThis.document = {
    addEventListener() {},
    getElementById(id) {
        return detailElements[id] || null;
    },
    querySelectorAll() {
        return [];
    }
};

const {
    clearPlaythroughDate,
    configureActionButton,
    getLocalDateInputValue,
    getPlaythroughFinishDateLabel,
    isPickerActivationKey,
    openNativePicker,
    parsePlaythroughDateInputValue,
    refreshOpenGameDetails,
    renderPlaythroughEditor,
    renderGameNotes,
    saveGameNotes,
    setupPlaythroughForm,
    restartDetailModalOpeningAnimation,
    shouldOpenPlaythroughDatePickerOnClick,
    shouldOpenPlaythroughDatePickerOnPointerDown,
    updatePlaythroughDateDisplay
} = await import("../js/details.js");
const { appFeatures, state } = await import("../js/core.js");
const { dbManager } = await import("../js/database.js");

for (const switchGame of [false, true]) {
    test(`a pending note save preserves ${switchGame ? "another game's editor" : "a newer draft"}`, async t => {
        let finishSave;
        const originalDetails = state.activeGameDetails;
        t.after(() => { state.activeGameDetails = originalDetails; });
        t.mock.method(dbManager, "getTrackedGame", () => ({ notes: "Previously saved" }));
        t.mock.method(dbManager, "updateTrackedGame", () => new Promise(resolve => {
            finishSave = () => resolve(true);
        }));

        state.activeGameDetails = { id: 42, notes: "Previously saved" };
        detailElements["detail-notes-input"].value = "Submitted note";
        const saving = saveGameNotes(42);

        if (switchGame) state.activeGameDetails = { id: 43, notes: "Other game's note" };
        detailElements["detail-notes-input"].value = "New unsaved draft";
        detailElements["notes-edit-mode"].classList.remove("hidden");
        detailElements["notes-display-text"].innerHTML = "Current view";
        finishSave();
        await saving;

        assert.equal(detailElements["notes-edit-mode"].classList.contains("hidden"), false);
        assert.equal(detailElements["detail-notes-input"].value, "New unsaved draft");
        assert.equal(detailElements["notes-display-text"].innerHTML, "Current view");
        if (switchGame) assert.equal(state.activeGameDetails.notes, "Other game's note");
    });
}

test("a pending playthrough save does not close an editor reopened during its final write", async t => {
    let finishWrite;
    let writeStarted;
    const started = new Promise(resolve => { writeStarted = resolve; });
    t.mock.method(dbManager, "addPlaythrough", async () => null);
    t.mock.method(dbManager, "getMatchingPlaythrough", () => ({ id: 1 }));
    t.mock.method(dbManager, "updateTrackedGame", () => new Promise(resolve => {
        finishWrite = () => resolve(true);
        writeStarted();
    }));
    const previousDetails = state.activeGameDetails;
    const previousSection = state.currentSection;
    const previousNavigation = appFeatures.executeNavAction;
    let navigationCalls = 0;
    appFeatures.executeNavAction = async () => { navigationCalls += 1; };
    t.after(() => {
        state.activeGameDetails = previousDetails;
        state.currentSection = previousSection;
        appFeatures.executeNavAction = previousNavigation;
    });
    state.activeGameDetails = { id: 42 };
    state.currentSection = "settings";
    detailElements["playthrough-platform"].value = "PC";
    detailElements["playthrough-date"].value = "";
    const form = detailElements["form-add-playthrough"];
    form.classList.remove("hidden");
    setupPlaythroughForm();

    const saving = form.listeners.get("submit")({ preventDefault() {}, submitter: {} });
    await started;
    detailElements["btn-cancel-playthrough"].listeners.get("click")();
    form.classList.remove("hidden"); // A new editor is opened while the old save finishes.
    detailElements["btn-add-playthrough"].classList.add("hidden");
    finishWrite();
    await saving;

    assert.equal(form.classList.contains("hidden"), false);
    assert.equal(navigationCalls, 0);
});

test("keeps icon-only game actions named as their state changes", () => {
    const attributes = new Map();
    const button = createElement();
    button.setAttribute = (name, value) => attributes.set(name, value);
    button.removeAttribute = name => attributes.delete(name);
    button.replaceChildren = (...children) => {
        button.children = children;
    };
    document.createElement = () => ({
        setAttribute(name, value) {
            this[name] = value;
        }
    });

    configureActionButton(button, {
        className: 'btn btn-secondary',
        icon: 'bookmark_remove',
        title: 'Remove from Wishlist'
    });

    assert.equal(attributes.get('aria-label'), 'Remove from Wishlist');
    assert.equal(button.children[0]['aria-hidden'], 'true');
    assert.equal(button.disabled, false);
    assert.equal(button.tabIndex, 0);
});

test("removes hidden game actions from the tab order", () => {
    const button = createElement();
    button.setAttribute = () => {};
    button.removeAttribute = () => {};
    button.replaceChildren = (...children) => {
        button.children = children;
    };
    document.createElement = () => ({
        setAttribute() {}
    });

    configureActionButton(button, {
        className: 'btn btn-secondary',
        icon: 'bookmark_add',
        visible: false
    });

    assert.equal(button.disabled, true);
    assert.equal(button.tabIndex, -1);
});

test("keeps an unsaved note editor open during a tracked-game refresh", () => {
    const draft = "Unsaved thoughts about the ending";
    detailElements["detail-notes-input"].value = draft;

    renderGameNotes(
        { notes: "Previously saved note" },
        "library",
        { preserveEditor: true }
    );

    assert.equal(detailElements["detail-notes-section"].classList.contains("hidden"), false);
    assert.equal(detailElements["notes-edit-mode"].classList.contains("hidden"), false);
    assert.equal(detailElements["notes-view-mode"].classList.contains("hidden"), true);
    assert.equal(detailElements["detail-notes-input"].value, draft);
});

test("hides and resets the note editor when the game is no longer tracked", () => {
    renderGameNotes(
        { notes: "Previously saved note" },
        null,
        { preserveEditor: true }
    );

    assert.equal(detailElements["detail-notes-section"].classList.contains("hidden"), true);
    assert.equal(detailElements["notes-edit-mode"].classList.contains("hidden"), true);
    assert.equal(detailElements["notes-empty-mode"].classList.contains("hidden"), false);
});

test("keeps playthrough fields open during a library-game refresh", () => {
    detailElements["playthrough-platform"].value = "Nintendo Switch";
    detailElements["playthrough-date"].value = "2026-08-02";

    renderPlaythroughEditor("library", { preserveEditor: true });

    assert.equal(detailElements["form-add-playthrough"].classList.contains("hidden"), false);
    assert.equal(detailElements["btn-add-playthrough"].classList.contains("hidden"), true);
    assert.equal(detailElements["playthrough-platform"].value, "Nintendo Switch");
    assert.equal(detailElements["playthrough-date"].value, "2026-08-02");
});

test("keeps the playthrough date field and action in sync", () => {
    const dateInput = detailElements["playthrough-date"];
    const dateDisplay = detailElements["playthrough-date-display"];
    const noDateAction = detailElements["btn-playthrough-no-date"];

    dateInput.value = "";
    updatePlaythroughDateDisplay();
    assert.equal(dateDisplay.textContent, "No Date");
    assert.equal(noDateAction.classList.contains("hidden"), true);
    assert.equal(parsePlaythroughDateInputValue(dateInput.value), null);
    assert.equal(getPlaythroughFinishDateLabel(null), "No Date");

    const localDate = new Date(2026, 7, 11);
    assert.equal(getLocalDateInputValue(localDate), "2026-08-11");
    dateInput.value = getLocalDateInputValue(localDate);
    updatePlaythroughDateDisplay();
    assert.equal(
        parsePlaythroughDateInputValue(dateInput.value),
        Date.UTC(2026, 7, 11) / 1000
    );
    assert.equal(noDateAction.classList.contains("hidden"), false);
    assert.equal(noDateAction.textContent, "No Date?");

    clearPlaythroughDate();
    assert.equal(dateInput.value, "");
    assert.equal(dateDisplay.textContent, "No Date");
    assert.equal(noDateAction.classList.contains("hidden"), true);
});

test("closes playthrough fields when the game leaves the library", () => {
    renderPlaythroughEditor(null, { preserveEditor: true });

    assert.equal(detailElements["form-add-playthrough"].classList.contains("hidden"), true);
    assert.equal(detailElements["btn-add-playthrough"].classList.contains("hidden"), false);
});

test("programmatically opens the transparent native date input only in Firefox", () => {
    const dateInput = { showPicker() {} };

    assert.equal(shouldOpenPlaythroughDatePickerOnClick(dateInput, {
        userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:147.0) Gecko/20100101 Firefox/147.0"
    }), true);
    assert.equal(shouldOpenPlaythroughDatePickerOnClick(dateInput, {
        userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/26.0 Safari/605.1.15",
        vendor: "Apple Computer, Inc.",
        platform: "MacIntel",
        maxTouchPoints: 0
    }), false);
    assert.equal(shouldOpenPlaythroughDatePickerOnClick(dateInput, {
        userAgent: "Mozilla/5.0 Chrome/140.0.0.0 Safari/537.36"
    }), false);
});

test("opens desktop Safari date inputs before pointer focus can select a date segment", () => {
    const dateInput = { showPicker() {} };

    assert.equal(shouldOpenPlaythroughDatePickerOnPointerDown(dateInput, {
        userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/26.0 Safari/605.1.15"
    }), true);
    assert.equal(shouldOpenPlaythroughDatePickerOnPointerDown(dateInput, {
        userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:147.0) Gecko/20100101 Firefox/147.0"
    }), false);
    assert.equal(shouldOpenPlaythroughDatePickerOnPointerDown(dateInput, {
        userAgent: "Mozilla/5.0 Chrome/140.0.0.0 Safari/537.36"
    }), false);
    assert.equal(shouldOpenPlaythroughDatePickerOnPointerDown(dateInput, {
        userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 Version/18.6 Mobile/15E148 Safari/604.1",
        platform: "iPhone",
        maxTouchPoints: 5
    }), false);
    assert.equal(shouldOpenPlaythroughDatePickerOnPointerDown(dateInput, {
        userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15) AppleWebKit/605.1.15 Version/18.6 Mobile/15E148 Safari/604.1",
        platform: "MacIntel",
        maxTouchPoints: 5
    }), false);
});

test("recognizes only Enter and Space as picker activation keys", () => {
    assert.equal(isPickerActivationKey({ key: "Enter" }), true);
    assert.equal(isPickerActivationKey({ key: " " }), true);
    assert.equal(isPickerActivationKey({ key: "Tab" }), false);
});

test("opens a native picker with a click fallback", () => {
    const calls = [];

    openNativePicker({
        showPicker() {
            calls.push("showPicker");
        },
        click() {
            calls.push("unexpected-click");
        }
    });
    openNativePicker({
        click() {
            calls.push("click");
        }
    });

    assert.deepEqual(calls, ["showPicker", "click"]);
});

test("restarts the detail opening animation every time", () => {
    const modal = createElement(["is-opening"]);
    let layoutReads = 0;
    Object.defineProperty(modal, "offsetWidth", {
        get() {
            layoutReads += 1;
            return 320;
        }
    });

    restartDetailModalOpeningAnimation(modal, false);
    restartDetailModalOpeningAnimation(modal, false);

    assert.equal(modal.classList.contains("is-opening"), true);
    assert.equal(layoutReads, 2);
});

test("drops a queued detail refresh after the user closes the game", async () => {
    const originalExecuteNavAction = appFeatures.executeNavAction;
    const originalRouterState = appFeatures.routerState;
    const originalActiveGameDetails = state.activeGameDetails;
    let queuedAction = null;

    try {
        appFeatures.routerState = { gameId: 42 };
        appFeatures.executeNavAction = action => {
            queuedAction = action;
            return Promise.resolve();
        };
        state.activeGameDetails = { id: 42 };

        await refreshOpenGameDetails(42);
        appFeatures.routerState.gameId = null;
        state.activeGameDetails = null;

        assert.equal(await queuedAction(), false);
    } finally {
        if (originalExecuteNavAction === undefined) {
            delete appFeatures.executeNavAction;
        } else {
            appFeatures.executeNavAction = originalExecuteNavAction;
        }
        if (originalRouterState === undefined) {
            delete appFeatures.routerState;
        } else {
            appFeatures.routerState = originalRouterState;
        }
        state.activeGameDetails = originalActiveGameDetails;
    }
});
