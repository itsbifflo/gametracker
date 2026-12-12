import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

function readSource(relativePath) {
    return readFileSync(new URL(relativePath, import.meta.url), "utf8");
}

function readDuration(source, pattern, label) {
    const duration = source.match(pattern)?.[1];
    assert.ok(duration, `${label} is missing`);
    return Number(duration);
}

const stylesheet = readSource("../style.css");

test("keeps swipe settling synchronized between CSS and JavaScript", () => {
    const swipeSource = readSource("../js/swipe.js");
    const cssDuration = readDuration(
        stylesheet,
        /--transition-swipe-settle:\s*(\d+)ms\b/,
        "CSS swipe-settle transition"
    );
    const jsDuration = readDuration(
        swipeSource,
        /const SWIPE_TRANSITION_MS = (\d+);/,
        "JavaScript swipe-settle duration"
    );
    const fallbackBuffer = readDuration(
        swipeSource,
        /const SWIPE_TRANSITION_FALLBACK_BUFFER_MS = (\d+);/,
        "JavaScript swipe-settle fallback buffer"
    );
    const tokenReferences = [
        ...stylesheet.matchAll(/var\(--transition-swipe-settle\)/g)
    ];

    assert.equal(tokenReferences.length, 4);
    assert.equal(cssDuration, jsDuration);
    assert.ok(fallbackBuffer > 0);
    assert.match(
        swipeSource,
        /SWIPE_TRANSITION_MS \+ SWIPE_TRANSITION_FALLBACK_BUFFER_MS/
    );
});

test("keeps detail closing synchronized between CSS and JavaScript", () => {
    const detailsSource = readSource("../js/details.js");
    const cssDuration = readDuration(
        stylesheet,
        /animation:\s*detailSlideOutToBottom\s+(\d+)ms\b/,
        "CSS detail-close animation"
    );
    const jsDuration = readDuration(
        detailsSource,
        /const DETAIL_MODAL_ANIMATION_MS = (\d+);/,
        "JavaScript detail-close duration"
    );
    const fallbackBuffer = readDuration(
        detailsSource,
        /const DETAIL_MODAL_CLOSE_FALLBACK_BUFFER_MS = (\d+);/,
        "JavaScript detail-close fallback buffer"
    );

    assert.equal(cssDuration, jsDuration);
    assert.ok(fallbackBuffer > 0);
    assert.match(
        detailsSource,
        /DETAIL_MODAL_ANIMATION_MS \+ DETAIL_MODAL_CLOSE_FALLBACK_BUFFER_MS/
    );
    assert.match(
        stylesheet,
        /@supports \(-webkit-touch-callout: none\)[\s\S]*#modal-game-details\s*\{[\s\S]*transition-property:\s*background-color;[\s\S]*#modal-game-details\.is-closing\s*\{[\s\S]*backdrop-filter:\s*none;/
    );
});

test("keeps manual-dialog closing synchronized between CSS and JavaScript", () => {
    const discoverSource = readSource("../js/discover.js");
    const cssDuration = readDuration(
        stylesheet,
        /animation:\s*dialogPopOut\s+(\d+)ms\b/,
        "CSS dialog-close animation"
    );
    const jsDuration = readDuration(
        discoverSource,
        /const MANUAL_GAME_DIALOG_ANIMATION_MS = (\d+);/,
        "JavaScript manual-dialog close duration"
    );

    assert.equal(cssDuration, jsDuration);
});

test("keeps the custom-dialog close fallback aligned with its CSS animation", () => {
    const coreSource = readSource("../js/core.js");
    const cssDuration = readDuration(
        stylesheet,
        /animation:\s*dialogPopOut\s+(\d+)ms\b/,
        "CSS dialog-close animation"
    );
    const jsDuration = readDuration(
        coreSource,
        /const CUSTOM_DIALOG_CLOSE_ANIMATION_MS = (\d+);/,
        "JavaScript custom-dialog close duration"
    );
    const fallbackBuffer = readDuration(
        coreSource,
        /const CUSTOM_DIALOG_CLOSE_FALLBACK_BUFFER_MS = (\d+);/,
        "JavaScript custom-dialog close fallback buffer"
    );

    assert.equal(cssDuration, jsDuration);
    assert.ok(fallbackBuffer > 0);
    assert.match(
        coreSource,
        /CUSTOM_DIALOG_CLOSE_ANIMATION_MS \+\s*CUSTOM_DIALOG_CLOSE_FALLBACK_BUFFER_MS/
    );
});
