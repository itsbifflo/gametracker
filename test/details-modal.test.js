import assert from "node:assert/strict";
import test from "node:test";

function createClassList(initialClasses = []) {
    const classes = new Set(initialClasses);
    return {
        add(...tokens) {
            tokens.forEach(token => classes.add(token));
        },
        contains(token) {
            return classes.has(token);
        },
        remove(...tokens) {
            tokens.forEach(token => classes.delete(token));
        },
        reset(...tokens) {
            classes.clear();
            tokens.forEach(token => classes.add(token));
        }
    };
}

function createElement(initialClasses = []) {
    const attributes = new Map();
    const listeners = new Map();
    return {
        attributes,
        classList: createClassList(initialClasses),
        inert: false,
        addEventListener(type, listener) {
            if (!listeners.has(type)) listeners.set(type, []);
            listeners.get(type).push(listener);
        },
        dispatch(type, event = {}) {
            for (const listener of listeners.get(type) || []) {
                listener({ type, ...event });
            }
        },
        focus() {
            document.activeElement = this;
        },
        removeAttribute(name) {
            attributes.delete(name);
        },
        setAttribute(name, value) {
            attributes.set(name, value);
        }
    };
}

const appContainer = createElement();
const detailModal = createElement(["hidden"]);
const detailCard = createElement(["detail-modal"]);
const detailCloseButton = createElement();
const detailScrollableContent = createElement();
detailScrollableContent.scrollTop = 0;
detailModal.contains = element => (
    element === detailCard || element === detailCloseButton
);

const windowListeners = new Map();
globalThis.window = {
    location: { hostname: "localhost" },
    addEventListener(type, listener) {
        windowListeners.set(type, listener);
    },
    matchMedia() {
        return { matches: false };
    }
};

const documentListeners = new Map();
globalThis.document = {
    activeElement: null,
    body: {},
    visibilityState: "visible",
    addEventListener(type, listener) {
        documentListeners.set(type, listener);
    },
    getElementById(id) {
        if (id === "modal-game-details") return detailModal;
        if (id === "btn-close-details") return detailCloseButton;
        if (id === "detail-scrollable-content") return detailScrollableContent;
        return null;
    },
    querySelector(selector) {
        return selector === ".app-container" ? appContainer : null;
    },
    querySelectorAll(selector) {
        return selector === ".modal-backdrop" ? [detailModal] : [];
    }
};

const { appFeatures, state, syncModalIsolation } = await import("../js/core.js");
const {
    closeGameDetails,
    reconcileGameDetailsModal,
    setupDetailModalLifecycleReconciliation
} = await import("../js/details.js");

setupDetailModalLifecycleReconciliation();

function resetOpenModal() {
    detailModal.classList.reset();
    detailModal.inert = false;
    detailModal.attributes.clear();
    detailScrollableContent.scrollTop = 96;
    appContainer.inert = false;
    appContainer.attributes.clear();
    document.activeElement = null;
    state.activeGameDetails = { id: 42 };
    appFeatures.routerState = { gameId: 42 };
    syncModalIsolation();
}

function installFakeTimers(t) {
    const originalSetTimeout = globalThis.setTimeout;
    const originalClearTimeout = globalThis.clearTimeout;
    const timers = new Map();
    let nextTimerId = 1;

    globalThis.setTimeout = (callback, delay) => {
        const timerId = nextTimerId;
        nextTimerId += 1;
        timers.set(timerId, { callback, delay });
        return timerId;
    };
    globalThis.clearTimeout = timerId => {
        timers.delete(timerId);
    };
    t.after(() => {
        globalThis.setTimeout = originalSetTimeout;
        globalThis.clearTimeout = originalClearTimeout;
    });

    return timers;
}

test("releases the app while the detail modal animates out", t => {
    const timers = installFakeTimers(t);
    resetOpenModal();

    closeGameDetails();

    assert.equal(detailModal.classList.contains("is-closing"), true);
    assert.equal(detailModal.classList.contains("hidden"), false);
    assert.equal(detailModal.inert, true);
    assert.equal(detailModal.attributes.get("aria-hidden"), "true");
    assert.equal(appContainer.inert, false);
    assert.equal(appContainer.attributes.has("aria-hidden"), false);
    assert.deepEqual([...timers.values()].map(timer => timer.delay), [400]);

    detailModal.dispatch("animationend", {
        animationName: "detailSlideInFromBottom",
        target: detailCard
    });
    assert.equal(detailModal.classList.contains("hidden"), false);

    detailModal.dispatch("animationend", {
        animationName: "detailSlideOutToBottom",
        target: detailCard
    });

    assert.equal(detailModal.classList.contains("hidden"), true);
    assert.equal(detailModal.classList.contains("is-closing"), false);
    assert.equal(detailScrollableContent.scrollTop, 0);
    assert.equal(timers.size, 0);
});

test("finishes detail cleanup through the buffered timeout", t => {
    const timers = installFakeTimers(t);
    resetOpenModal();

    closeGameDetails();
    const [timerId, timer] = [...timers.entries()][0];
    timers.delete(timerId);
    timer.callback();

    assert.equal(detailModal.classList.contains("hidden"), true);
    assert.equal(detailModal.classList.contains("is-closing"), false);
    assert.equal(appContainer.inert, false);
});

test("reconciles a stale open detail modal after an iOS-style page resume", () => {
    resetOpenModal();
    appFeatures.routerState.gameId = null;

    windowListeners.get("pageshow")();

    assert.equal(detailModal.classList.contains("hidden"), true);
    assert.equal(state.activeGameDetails, null);
    assert.equal(appContainer.inert, false);
});

test("restores the detail modal when the active route still owns it", t => {
    const timers = installFakeTimers(t);
    resetOpenModal();
    detailModal.classList.add("is-closing");
    syncModalIsolation();

    reconcileGameDetailsModal();

    assert.equal(detailModal.classList.contains("hidden"), false);
    assert.equal(detailModal.classList.contains("is-closing"), false);
    assert.equal(appContainer.inert, true);
    assert.deepEqual([...timers.values()].map(timer => timer.delay), [50]);
    timers.clear();
});

test("rehydrates route-owned details before reopening stale closing DOM", async t => {
    const timers = installFakeTimers(t);
    const originalOpenGameDetails = appFeatures.openGameDetails;
    let finishRehydration = null;
    const calls = [];

    t.after(() => {
        appFeatures.openGameDetails = originalOpenGameDetails;
    });

    resetOpenModal();
    closeGameDetails();
    appFeatures.routerState.gameId = 42;
    appFeatures.openGameDetails = (gameId, isBack) => {
        calls.push({ gameId, isBack });
        return new Promise(resolve => {
            finishRehydration = () => {
                state.activeGameDetails = { id: gameId, title: "Rehydrated" };
                detailModal.classList.remove("hidden");
                syncModalIsolation();
                resolve();
            };
        });
    };

    const reconciliation = reconcileGameDetailsModal();

    assert.deepEqual(calls, [{ gameId: 42, isBack: true }]);
    assert.equal(detailModal.classList.contains("hidden"), true);
    assert.equal(detailModal.classList.contains("is-closing"), false);
    assert.equal(state.activeGameDetails, null);
    assert.equal(appContainer.inert, false);
    assert.equal(timers.size, 0);

    finishRehydration();
    await reconciliation;

    assert.equal(state.activeGameDetails.id, 42);
    assert.equal(detailModal.classList.contains("hidden"), false);
    assert.equal(appContainer.inert, true);
});

test("does not steal focus selected while the detail modal closes", t => {
    const timers = installFakeTimers(t);
    const opener = createElement();
    const laterTarget = createElement();

    resetOpenModal();
    detailModal.classList.add("hidden");
    document.activeElement = opener;
    reconcileGameDetailsModal();

    const focusTimerEntry = [...timers.entries()]
        .find(([, timer]) => timer.delay === 50);
    assert.ok(focusTimerEntry);
    timers.delete(focusTimerEntry[0]);
    focusTimerEntry[1].callback();
    assert.equal(document.activeElement, detailCloseButton);

    closeGameDetails();
    assert.equal(document.activeElement, opener);

    laterTarget.focus();
    detailModal.dispatch("animationend", {
        animationName: "detailSlideOutToBottom",
        target: detailCard
    });

    assert.equal(document.activeElement, laterTarget);
});

test("reconciles only after a hidden document becomes visible", () => {
    resetOpenModal();
    appFeatures.routerState.gameId = null;
    document.visibilityState = "hidden";

    documentListeners.get("visibilitychange")();
    assert.equal(detailModal.classList.contains("hidden"), false);

    document.visibilityState = "visible";
    documentListeners.get("visibilitychange")();
    assert.equal(detailModal.classList.contains("hidden"), true);
});
