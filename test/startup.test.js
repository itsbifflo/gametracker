import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const startupSource = readFileSync(new URL("../js/startup.js", import.meta.url), "utf8");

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
        toggle(token, force) {
            const shouldAdd = force ?? !classes.has(token);
            if (shouldAdd) {
                classes.add(token);
            } else {
                classes.delete(token);
            }
            return shouldAdd;
        }
    };
}

function runStartupMonitor({ fontApi = true } = {}) {
    const root = { classList: createClassList() };
    const fallback = { classList: createClassList(['hidden']) };
    const listeners = new Map();
    const clearedTimeouts = [];
    const fontRequests = [];
    let resolveFontLoad;
    let timeoutCallback = null;
    let timeoutDelay = null;
    const fontLoadPromise = new Promise(resolve => {
        resolveFontLoad = resolve;
    });
    const document = {
        documentElement: root,
        getElementById(id) {
            return id === 'app-startup-error' ? fallback : null;
        }
    };

    if (fontApi) {
        document.fonts = {
            load(...args) {
                fontRequests.push(args);
                return fontLoadPromise;
            }
        };
    }

    const context = {
        document,
        addEventListener(type, listener) {
            listeners.set(type, listener);
        },
        clearTimeout(id) {
            clearedTimeouts.push(id);
        },
        removeEventListener(type, listener) {
            if (listeners.get(type) === listener) listeners.delete(type);
        },
        setTimeout(callback, delay) {
            timeoutCallback = callback;
            timeoutDelay = delay;
            return 7;
        }
    };

    vm.runInNewContext(startupSource, context);

    return {
        clearedTimeouts,
        context,
        fallback,
        fontLoadPromise,
        fontRequests,
        listeners,
        resolveFontLoad,
        root,
        get timeoutCallback() {
            return timeoutCallback;
        },
        get timeoutDelay() {
            return timeoutDelay;
        }
    };
}

test("starts recovery monitoring before requesting the icon font", async () => {
    const startup = runStartupMonitor();

    assert.equal(startup.timeoutDelay, 15_000);
    assert.equal(startup.listeners.has('error'), true);
    assert.equal(startup.root.classList.contains('js'), true);
    assert.equal(startup.root.classList.contains('app-shell-monitored'), true);
    assert.equal(startup.root.classList.contains('material-symbols-loading'), true);
    assert.deepEqual(startup.fontRequests, [
        ['500 24px "Material Symbols Rounded"', 'search']
    ]);

    startup.resolveFontLoad([{}]);
    await startup.fontLoadPromise;
    assert.equal(startup.root.classList.contains('material-symbols-loading'), false);
});

test("does not hold icons when the Font Loading API is unavailable", () => {
    const startup = runStartupMonitor({ fontApi: false });

    assert.equal(startup.root.classList.contains('js'), true);
    assert.equal(startup.root.classList.contains('material-symbols-loading'), false);
});

test("successful startup cancels failure monitoring", () => {
    const startup = runStartupMonitor();
    startup.root.classList.add('app-shell-failed');
    startup.fallback.classList.remove('hidden');

    startup.context.gameTrackerStartup.complete();

    assert.deepEqual(startup.clearedTimeouts, [7]);
    assert.equal(startup.listeners.size, 0);
    assert.equal(startup.fallback.classList.contains('hidden'), true);
    startup.timeoutCallback();
    assert.equal(startup.root.classList.contains('app-shell-failed'), false);
});

test("module loading errors show the static startup fallback", () => {
    const startup = runStartupMonitor();

    startup.listeners.get('error')({ target: { id: 'app-module' } });

    assert.equal(startup.root.classList.contains('app-shell-failed'), true);
    assert.equal(startup.fallback.classList.contains('hidden'), false);
    assert.deepEqual(startup.clearedTimeouts, [7]);
    assert.equal(startup.listeners.size, 0);
});

test("the watchdog shows the fallback without automatically reloading", () => {
    const startup = runStartupMonitor();

    startup.timeoutCallback();

    assert.equal(startup.root.classList.contains('app-shell-failed'), true);
    assert.equal(startup.fallback.classList.contains('hidden'), false);
    assert.deepEqual(startup.clearedTimeouts, [7]);
});

test("keeps monitoring after unrelated script errors", () => {
    const startup = runStartupMonitor();

    startup.listeners.get('error')({ target: { id: 'unrelated-script' } });

    assert.equal(startup.root.classList.contains('app-shell-failed'), false);
    assert.equal(startup.listeners.has('error'), true);
});

test("reveals the app only after its initial navigation state is rendered", () => {
    const indexSource = readFileSync(new URL("../index.html", import.meta.url), "utf8");
    const stylesheet = readFileSync(new URL("../style.css", import.meta.url), "utf8");
    const appSource = readFileSync(new URL("../js/app.js", import.meta.url), "utf8");
    const startupCallbackSource = appSource.slice(
        appSource.indexOf("window.addEventListener('DOMContentLoaded'")
    );
    const renderIndex = startupCallbackSource.indexOf(
        'appFeatures.applyNavigationState(startState, true)'
    );
    const revealIndex = startupCallbackSource.indexOf(
        "document.documentElement.classList.add('app-shell-ready')"
    );

    assert.doesNotMatch(indexSource, /font-loader\.js/);
    assert.match(indexSource, /<script src="js\/startup\.js"><\/script>/);
    assert.match(
        indexSource,
        /<div id="app-startup-error" class="error-state startup-error hidden" role="alert">/
    );
    assert.match(
        stylesheet,
        /\.js\.app-shell-monitored:not\(\.app-shell-ready\) \.app-container\s*\{\s*display:\s*none;/
    );
    assert.ok(renderIndex !== -1 && renderIndex < revealIndex);
});
