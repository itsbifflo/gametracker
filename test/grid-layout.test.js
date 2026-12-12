import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

test("sizes game-grid columns responsively and adds a third mobile column at 480px", () => {
    const stylesheet = readFileSync(new URL("../style.css", import.meta.url), "utf8");

    assert.match(
        stylesheet,
        /\.games-grid\s*\{[\s\S]*?--games-grid-gap:\s*var\(--space-4\);[\s\S]*?grid-template-columns:\s*repeat\(\s*auto-fill,\s*minmax\(min\(192px, calc\(\(100% - var\(--games-grid-gap\)\) \/ 2\)\), 1fr\)\s*\);/
    );
    assert.match(
        stylesheet,
        /@media \(min-width: 480px\) and \(max-width: 767px\)\s*\{\s*\.games-grid\s*\{\s*grid-template-columns:\s*repeat\(3, 1fr\);/
    );
    const gameGridDeclarations = [...stylesheet.matchAll(/\.games-grid\s*\{([^}]*)\}/g)]
        .map(match => match[1])
        .join("\n");
    assert.doesNotMatch(
        gameGridDeclarations,
        /grid-template-columns:\s*repeat\([45], 1fr\)/
    );
});

test("keeps screen chrome outside the vertically overscrolling content region", () => {
    const stylesheet = readFileSync(new URL("../style.css", import.meta.url), "utf8");

    assert.match(
        stylesheet,
        /\.main-content\s*\{[\s\S]*?overflow:\s*hidden;[\s\S]*?padding:\s*0 var\(--content-inset\);/
    );
    assert.match(
        stylesheet,
        /\.screen-section\s*\{[\s\S]*?height:\s*100%;[\s\S]*?min-height:\s*0;[\s\S]*?overflow-x:\s*visible;[\s\S]*?overflow-y:\s*clip;/
    );
    assert.match(
        stylesheet,
        /\.tab-swipe-viewport\s*\{[\s\S]*?flex:\s*1 1 auto;[\s\S]*?min-height:\s*0;[\s\S]*?overflow-y:\s*auto;[\s\S]*?overscroll-behavior-y:\s*contain;/
    );
    assert.match(
        stylesheet,
        /\.screen-header\s*\{[\s\S]*?position:\s*relative;[\s\S]*?touch-action:\s*auto;/
    );
});

test("preserves the original screen gap as scrollable space below the fixed header", () => {
    const stylesheet = readFileSync(new URL("../style.css", import.meta.url), "utf8");

    assert.match(
        stylesheet,
        /\.screen-section\s*\{[\s\S]*?--screen-content-gap:\s*var\(--space-4\);[\s\S]*?gap:\s*0;/
    );
    assert.match(
        stylesheet,
        /\.tab-swipe-viewport\s*\{[\s\S]*?padding-top:\s*var\(--screen-content-gap\);[\s\S]*?padding-bottom:\s*var\(--content-inset\);/
    );
    assert.match(
        stylesheet,
        /@media \(min-width: 768px\)[\s\S]*?\.screen-section\s*\{\s*--screen-content-gap:\s*var\(--space-6\);/
    );
});

test("preserves edge-to-edge tab and filter row geometry", () => {
    const stylesheet = readFileSync(new URL("../style.css", import.meta.url), "utf8");

    assert.match(
        stylesheet,
        /\.tab-row\s*\{[\s\S]*?margin-left:\s*calc\(0px - var\(--content-inset\)\);[\s\S]*?margin-right:\s*calc\(0px - var\(--content-inset\)\);[\s\S]*?padding-left:\s*var\(--content-inset\);[\s\S]*?padding-right:\s*var\(--content-inset\);/
    );
    assert.match(
        stylesheet,
        /\.filter-row\s*\{[\s\S]*?padding:\s*var\(--space-1\) var\(--content-inset\);[\s\S]*?margin-left:\s*calc\(0px - var\(--content-inset\)\);[\s\S]*?margin-right:\s*calc\(0px - var\(--content-inset\)\);/
    );
});

test("keeps search suggestions as a contained vertical scroller", () => {
    const stylesheet = readFileSync(new URL("../style.css", import.meta.url), "utf8");

    assert.match(
        stylesheet,
        /\.search-suggestions-dropdown\s*\{[\s\S]*?overflow-y:\s*auto;[\s\S]*?overscroll-behavior-y:\s*contain;[\s\S]*?overflow-anchor:\s*none;[\s\S]*?touch-action:\s*pan-y;/
    );
    assert.doesNotMatch(
        stylesheet,
        /\.screen-header \.search-suggestions-dropdown\s*\{/
    );
});

test("uses consistent end spacing for details, Settings, and Discover", () => {
    const stylesheet = readFileSync(new URL("../style.css", import.meta.url), "utf8");

    assert.match(
        stylesheet,
        /\.detail-body\s*\{[\s\S]*?padding:\s*0 var\(--content-inset\) calc\(var\(--space-6\) \+ var\(--content-inset\)\);/
    );
    assert.match(
        stylesheet,
        /\.settings-panel\s*\{[\s\S]*?padding-bottom:\s*var\(--space-6\);/
    );
    assert.match(
        stylesheet,
        /\.games-grid\s*\{[\s\S]*?padding-bottom:\s*var\(--space-6\);/
    );
    assert.match(
        stylesheet,
        /#section-library \.games-grid,\s*#section-wishlist \.games-grid\s*\{\s*padding-bottom:\s*calc\(var\(--fab-height\) \+ var\(--content-inset\)\);/
    );
    assert.match(
        stylesheet,
        /\.tab-swipe-load-more\s*\{[\s\S]*?padding:\s*var\(--content-inset\) var\(--space-4\) var\(--space-6\);/
    );
    assert.match(
        stylesheet,
        /\.add-game-fab\s*\{[\s\S]*?bottom:\s*calc\(var\(--bottom-nav-height\) \+ var\(--content-inset\) \+ env\(safe-area-inset-bottom\)\);/
    );
    assert.match(
        stylesheet,
        /\.dlcs-slider\s*\{[\s\S]*?padding-bottom:\s*0;/
    );
    assert.match(
        stylesheet,
        /\.dlcs-slider\s*\{[^}]*scroll-behavior:\s*smooth;[^}]*\}\s*\.dlcs-slider\.is-drag-scrolling\s*\{\s*scroll-behavior:\s*auto;\s*\}/
    );
});

test("wraps complete Library detail actions before they overflow", () => {
    const stylesheet = readFileSync(new URL("../style.css", import.meta.url), "utf8");

    assert.match(
        stylesheet,
        /\.library-actions-wrapper\s*\{[^}]*flex-wrap:\s*wrap;/
    );
    assert.match(
        stylesheet,
        /\.library-options-section\s*\{[^}]*margin-inline:\s*auto;/
    );
});
