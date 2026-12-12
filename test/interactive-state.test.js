import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const stylesheet = readFileSync(new URL("../style.css", import.meta.url), "utf8");
const coreSource = readFileSync(new URL("../js/core.js", import.meta.url), "utf8");
const detailsSource = readFileSync(new URL("../js/details.js", import.meta.url), "utf8");
const discoverSource = readFileSync(new URL("../js/discover.js", import.meta.url), "utf8");
const trackedGamesSource = readFileSync(
    new URL("../js/tracked-games.js", import.meta.url),
    "utf8"
);
const swipeSource = readFileSync(new URL("../js/swipe.js", import.meta.url), "utf8");

test("switches sidebar and bottom menu backgrounds immediately without trailing highlights", () => {
    assert.match(
        stylesheet,
        /\.nav-btn, \.bottom-nav-btn\s*\{[^}]*transition:\s*color var\(--transition-fast\);/
    );
    assert.match(
        stylesheet,
        /\.bottom-nav-btn span\.material-symbols-rounded\s*\{[^}]*transition:\s*color var\(--transition-fast\);/
    );
});

test("gives bottom navigation matching fine-pointer and touch feedback", () => {
    assert.match(
        stylesheet,
        /@media \(hover: hover\) and \(pointer: fine\)[\s\S]*?\.bottom-nav-btn:not\(\.active\):hover\s*\{\s*color:\s*var\(--color-content-primary\);\s*\}[\s\S]*?\.bottom-nav-btn:not\(\.active\):hover span\.material-symbols-rounded\s*\{\s*background-color:\s*var\(--color-accent-subtle\);\s*color:\s*var\(--color-accent-subtle-foreground\);\s*\}/
    );
    assert.match(
        stylesheet,
        /@media \(hover: none\) and \(pointer: coarse\)[\s\S]*?\.bottom-nav-btn:not\(\.active\):active\s*\{\s*color:\s*var\(--color-content-primary\);\s*\}[\s\S]*?\.bottom-nav-btn:not\(\.active\):active span\.material-symbols-rounded\s*\{\s*background-color:\s*var\(--color-accent-subtle\);\s*color:\s*var\(--color-accent-subtle-foreground\);\s*transition-duration:\s*0ms;\s*\}/
    );
});

test("keeps playthrough-delete hover and pressed feedback aligned", () => {
    assert.match(
        stylesheet,
        /@media \(hover: hover\) and \(pointer: fine\)[\s\S]*?\.playthrough-delete-btn:hover\s*\{\s*background-color:\s*var\(--color-neutral-highlight\);\s*color:\s*var\(--color-content-primary\);\s*\}/
    );
    assert.match(
        stylesheet,
        /\.playthrough-delete-btn:active\s*\{\s*background-color:\s*var\(--color-neutral-highlight\);\s*color:\s*var\(--color-content-primary\);\s*\}/
    );
    assert.equal(
        [...stylesheet.matchAll(/\.playthrough-delete-btn:active\s*\{/g)].length,
        1
    );
});

test("gives actionable selected chips shared hover and pressed feedback", () => {
    assert.match(
        stylesheet,
        /@media \(hover: hover\) and \(pointer: fine\)[\s\S]*?\.filter-chip\.active:not\(\.filter-chip-all\):hover,\s*\.discover-platform-chip:hover input\[type="checkbox"\]:checked \+ \.chip-label\s*\{\s*background-color:\s*var\(--color-accent\);\s*color:\s*var\(--color-accent-foreground\);\s*\}/
    );
    assert.match(
        stylesheet,
        /@media \(hover: none\) and \(pointer: coarse\)[\s\S]*?\.filter-chip\.active:not\(\.filter-chip-all\):active,\s*\.discover-platform-chip:active input\[type="checkbox"\]:checked \+ \.chip-label\s*\{\s*background-color:\s*var\(--color-accent\);\s*color:\s*var\(--color-accent-foreground\);\s*\}/
    );
    assert.match(
        stylesheet,
        /\.filter-chip\.filter-chip-all\.active\s*\{\s*cursor:\s*default;\s*\}/
    );
});

test("gives interactive game cards coarse-pointer feedback", () => {
    assert.match(stylesheet, /--card-interaction-lift:\s*-4px;/);
    assert.match(stylesheet, /--card-cover-interaction-scale:\s*1\.05;/);
    assert.match(stylesheet, /--card-press-intent-delay:\s*100ms;/);
    assert.match(
        stylesheet,
        /--transition-slow:\s*500ms var\(--easing-standard\);/
    );
    assert.match(
        stylesheet,
        /\.dlc-cover-frame\s*\{[^}]*overflow:\s*hidden;[^}]*transition:\s*transform var\(--transition-fast\), border-color var\(--transition-fast\);/
    );
    assert.match(
        stylesheet,
        /img\.dlc-cover\s*\{[^}]*transition:\s*transform var\(--transition-slow\);/
    );
    assert.match(
        stylesheet,
        /@media \(hover: none\) and \(pointer: coarse\)[\s\S]*?\.game-card\[role="button"\]:active\s*\{\s*transform:\s*translateY\(var\(--card-interaction-lift\)\);\s*border-color:\s*var\(--color-accent\);\s*\}/
    );
    assert.match(
        stylesheet,
        /\.dlc-card:not\(\[aria-disabled="true"\]\):active \.dlc-cover-frame\s*\{\s*transform:\s*translateY\(var\(--card-interaction-lift\)\);\s*border-color:\s*var\(--color-accent\);\s*transition-duration:\s*0ms;\s*\}/
    );
    assert.match(
        stylesheet,
        /\.dlc-card:not\(\[aria-disabled="true"\]\):active img\.dlc-cover\s*\{\s*transform:\s*scale\(var\(--card-cover-interaction-scale\)\);\s*transition-duration:\s*0ms;\s*\}/
    );
    assert.equal(
        [...stylesheet.matchAll(/\.dlc-card:not\(\[aria-disabled="true"\]\)(?::focus-visible|:hover|:active) img\.dlc-cover\s*\{\s*transform:\s*scale\(var\(--card-cover-interaction-scale\)\);/g)].length,
        3
    );
    assert.equal(
        [...stylesheet.matchAll(/\.dlc-card:not\(\[aria-disabled="true"\]\)(?::focus-visible|:hover|:active) \.dlc-cover-frame\s*\{\s*transform:\s*translateY\(var\(--card-interaction-lift\)\);/g)].length,
        3
    );
    assert.match(
        stylesheet,
        /\.game-card\[role="button"\]:active \.card-img\s*\{\s*transform:\s*scale\(var\(--card-cover-interaction-scale\)\);\s*transition-duration:\s*0ms;\s*\}/
    );
    assert.equal(
        [...stylesheet.matchAll(/transition:\s*transform var\(--transition-slow\)/g)].length,
        3
    );
});

test("scopes stale game-card hover suppression to each rerendered tracked grid", () => {
    assert.match(
        trackedGamesSource,
        /function renderTrackedGameGrid\([\s\S]*?focusedGameId[\s\S]*?suppressGameCardHoverUntilPointerMoves\(grid\);\s*grid\.replaceChildren\(\);[\s\S]*?card\.dataset\.gameId === focusedGameId[\s\S]*?\.focus\(\{ preventScroll: true \}\);/
    );
    assert.match(
        discoverSource,
        /if \(!canReuseRenderedCards\) \{\s*suppressGameCardHoverUntilPointerMoves\(elements\.discoverGrid\);\s*elements\.discoverGrid\.replaceChildren\(\);[\s\S]*?card\.dataset\.gameId === focusedGameId[\s\S]*?\.focus\(\{ preventScroll: true \}\);/
    );
    assert.match(
        coreSource,
        /function suppressPointerHoverUntilPointerMoves\(surface, className\)[\s\S]*?surface\.classList\.add\(className\);[\s\S]*?document\.addEventListener\('pointermove', restoreGameCardHoverHandler, \{\s*once: true,\s*passive: true/
    );
    assert.match(
        stylesheet,
        /body:not\(\.suppress-game-card-hover\) \.games-grid:not\(\.suppress-game-card-hover\) \.game-card:hover/
    );
});

test("scopes stale DLC hover suppression to detail-slider replacements", () => {
    assert.match(
        detailsSource,
        /function renderGameDlcs\(game, \{ preserveState = false \} = \{\}\)[\s\S]*?previousScrollLeft = preserveState[\s\S]*?focusedCard = preserveState[\s\S]*?suppressDlcCardHoverUntilPointerMoves\(elements\.detailDlcsSlider\);[\s\S]*?elements\.detailDlcsSlider\.replaceChildren\(\);[\s\S]*?scrollLeft = previousScrollLeft;[\s\S]*?card\.dataset\.id === focusedDlcId[\s\S]*?\.focus\(\{ preventScroll: true \}\);/
    );
    assert.match(
        detailsSource,
        /renderGameDlcs\(game, \{ preserveState: isRefresh \}\);/
    );
    assert.match(
        stylesheet,
        /\.dlcs-slider:not\(\.suppress-dlc-card-hover\) \.dlc-card:not\(\[aria-disabled="true"\]\):hover \.dlc-cover-frame/
    );
    assert.match(
        stylesheet,
        /\.dlcs-slider:not\(\.suppress-dlc-card-hover\) \.dlc-card:not\(\[aria-disabled="true"\]\):hover img\.dlc-cover/
    );
});

test("presents unavailable offline DLC cards as disabled until connectivity changes", () => {
    assert.match(
        stylesheet,
        /\.dlc-card\[aria-disabled="true"\]\s*\{\s*cursor:\s*not-allowed;\s*opacity:\s*var\(--opacity-disabled\);\s*\}/
    );
    assert.match(
        detailsSource,
        /window\.addEventListener\('online', \(\) => \{\s*refreshRenderedDlcAvailability\(\);\s*retryFailedDetailCovers\(\);\s*\}\);\s*window\.addEventListener\('offline', \(\) => refreshRenderedDlcAvailability\(\)\);/
    );
});

test("clears active card feedback for targetless edge drags and swipe-stage snapshots", () => {
    assert.match(
        stylesheet,
        /\.tab-swipe-press-guard \.game-card\[role="button"\]:active\s*\{\s*transform:\s*none;\s*border-color:\s*var\(--color-neutral-highlight\);\s*\}/
    );
    assert.match(
        stylesheet,
        /\.tab-swipe-press-guard \.game-card\[role="button"\]:active \.card-img\s*\{\s*transform:\s*none;\s*\}/
    );

    const beginSwipeDragSource = swipeSource.match(
        /function beginSwipeDrag\([\s\S]*?(?=\nfunction updateSwipeVelocity)/
    )?.[0];
    const setSwipeTargetSource = swipeSource.match(
        /function setSwipeTarget\([\s\S]*?(?=\nfunction updateSwipeIndicator)/
    )?.[0];
    const settleSwipeSource = swipeSource.match(
        /async function settleSwipe\([\s\S]*?(?=\nfunction createSwipeGesture)/
    )?.[0];
    assert.ok(beginSwipeDragSource, "beginSwipeDrag() is missing");
    assert.ok(setSwipeTargetSource, "setSwipeTarget() is missing");
    assert.ok(settleSwipeSource, "settleSwipe() is missing");
    assert.match(
        beginSwipeDragSource,
        /classList\.add\('tab-swipe-press-guard'\)/
    );
    assert.ok(
        setSwipeTargetSource.indexOf("classList.add('tab-swipe-dragging')") <
            setSwipeTargetSource.indexOf("createIOSSwipeStage(gesture)"),
        "the rendering state must apply before Safari measures the swipe stage"
    );
    const noTargetBranch = setSwipeTargetSource.match(
        /if \(!gesture\.targetTab\) \{[\s\S]*?\n    \}/
    )?.[0];
    assert.ok(noTargetBranch, "the no-target swipe branch is missing");
    assert.doesNotMatch(
        noTargetBranch,
        /tab-swipe-press-guard/,
        "an outward edge drag must retain the independent press guard"
    );
    assert.match(
        settleSwipeSource,
        /classList\.remove\('tab-swipe-press-guard'\)/
    );
});

test("delays iOS card feedback until tap intent is clear", () => {
    assert.match(
        stylesheet,
        /@supports \(-webkit-touch-callout: none\)[\s\S]*?@media \(hover: none\) and \(pointer: coarse\)[\s\S]*?\.game-card\[role="button"\]:active\s*\{\s*transition-property:\s*transform, border-color;\s*transition-duration:\s*0ms;\s*transition-delay:\s*var\(--card-press-intent-delay\);\s*\}/
    );
    assert.match(
        stylesheet,
        /@supports \(-webkit-touch-callout: none\)[\s\S]*?\.game-card\[role="button"\]:active \.card-img\s*\{\s*transition-property:\s*transform;\s*transition-duration:\s*0ms;\s*transition-delay:\s*var\(--card-press-intent-delay\);\s*\}/
    );
    assert.match(
        stylesheet,
        /@supports \(-webkit-touch-callout: none\)[\s\S]*?\.dlc-card\[role="button"\]:not\(\[aria-disabled="true"\]\):active \.dlc-cover-frame\s*\{\s*transition-property:\s*transform, border-color;\s*transition-duration:\s*0ms;\s*transition-delay:\s*var\(--card-press-intent-delay\);\s*\}/
    );
    assert.match(
        stylesheet,
        /@supports \(-webkit-touch-callout: none\)[\s\S]*?\.dlc-card\[role="button"\]:not\(\[aria-disabled="true"\]\):active img\.dlc-cover\s*\{\s*transition-property:\s*transform;\s*transition-duration:\s*0ms;\s*transition-delay:\s*var\(--card-press-intent-delay\);\s*\}/
    );
    assert.match(
        stylesheet,
        /\.tab-swipe-press-guard \.game-card\[role="button"\]:active,\s*\.tab-swipe-press-guard \.game-card\[role="button"\]:active \.card-img\s*\{\s*transition-delay:\s*0ms;\s*\}/
    );
});
