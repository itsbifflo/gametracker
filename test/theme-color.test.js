import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

function readSource(relativePath) {
    return readFileSync(new URL(relativePath, import.meta.url), "utf8");
}

test("keeps CSS, HTML, and manifest theme colors synchronized", () => {
    const stylesheet = readSource("../style.css");
    const html = readSource("../index.html");
    const manifest = JSON.parse(readSource("../manifest.json"));
    const cssCanvas = stylesheet.match(
        /--color-canvas:\s*(#[0-9a-f]{6});/i
    )?.[1]?.toLowerCase();
    const htmlThemeColor = html.match(
        /<meta\s+name="theme-color"\s+content="(#[0-9a-f]{6})">/i
    )?.[1]?.toLowerCase();

    assert.ok(cssCanvas, "CSS canvas color token is missing");
    assert.ok(htmlThemeColor, "HTML theme-color meta tag is missing");
    assert.equal(Object.hasOwn(manifest, "theme-color"), false);
    assert.equal(manifest.theme_color?.toLowerCase(), cssCanvas);
    assert.equal(manifest.background_color?.toLowerCase(), cssCanvas);
    assert.equal(htmlThemeColor, cssCanvas);
});
