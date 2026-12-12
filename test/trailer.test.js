import assert from "node:assert/strict";
import test from "node:test";

globalThis.window = {
    location: {
        hostname: "localhost",
        origin: "http://localhost"
    },
    addEventListener() {}
};

function createClassList(element) {
    return {
        add(...tokens) {
            const classes = new Set(element.className.split(/\s+/).filter(Boolean));
            tokens.forEach(token => classes.add(token));
            element.className = [...classes].join(" ");
        },
        contains(token) {
            return element.className.split(/\s+/).includes(token);
        },
        remove(...tokens) {
            const removed = new Set(tokens);
            element.className = element.className
                .split(/\s+/)
                .filter(token => token && !removed.has(token))
                .join(" ");
        }
    };
}

function createElement(tagName) {
    const element = {
        tagName,
        className: "",
        listeners: {},
        addEventListener(name, callback) {
            this.listeners[name] = callback;
        }
    };
    element.classList = createClassList(element);
    return element;
}

globalThis.document = {
    getElementById() {
        return null;
    },
    querySelectorAll() {
        return [];
    },
    createElement
};

const { elements } = await import("../js/core.js");
const { setTrailerSrc } = await import("../js/details.js");

function createTrailerElements() {
    const posterImage = createElement("img");
    const oldIframe = createElement("iframe");
    oldIframe.src = "about:blank";

    const parent = createElement("div");
    parent.posterImage = posterImage;
    parent.querySelector = selector => (
        selector === ".trailer-poster-image" ? parent.posterImage : null
    );
    parent.replaceChild = (newChild, oldChild) => {
        assert.equal(oldChild, elements.detailTrailerIframe);
        newChild.parentElement = parent;
    };
    posterImage.replaceWith = newPosterImage => {
        parent.posterImage = newPosterImage;
        newPosterImage.parentElement = parent;
    };
    oldIframe.parentElement = parent;
    elements.detailTrailerIframe = oldIframe;

    return parent;
}

test("keeps the YouTube player hidden until the poster has been shown", t => {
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

    const parent = createTrailerElements();
    setTrailerSrc("https://www.youtube-nocookie.com/embed/video-id", "video-id");

    const iframe = elements.detailTrailerIframe;
    iframe.listeners.load();

    assert.equal(parent.classList.contains("is-player-ready"), false);
    assert.deepEqual([...timers.values()].map(timer => timer.delay), [3000]);

    parent.posterImage.listeners.load();

    assert.equal(parent.posterImage.classList.contains("is-loaded"), true);
    assert.equal(parent.classList.contains("is-player-ready"), false);
    assert.deepEqual([...timers.values()].map(timer => timer.delay), [400]);

    [...timers.values()][0].callback();
    assert.equal(parent.classList.contains("is-player-ready"), true);
});

test("reveals the player when the poster request times out", t => {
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

    const parent = createTrailerElements();
    setTrailerSrc("https://www.youtube-nocookie.com/embed/slow-video", "slow-video");
    elements.detailTrailerIframe.listeners.load();

    const posterTimeout = [...timers.entries()]
        .find(([, timer]) => timer.delay === 3000);
    assert.ok(posterTimeout);

    timers.delete(posterTimeout[0]);
    posterTimeout[1].callback();

    const immediateReveal = [...timers.entries()]
        .find(([, timer]) => timer.delay === 0);
    assert.ok(immediateReveal);

    timers.delete(immediateReveal[0]);
    immediateReveal[1].callback();
    assert.equal(parent.classList.contains("is-player-ready"), true);
});
