import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const indexSource = readFileSync(new URL("../index.html", import.meta.url), "utf8");
const elements = new Map();

globalThis.window = {
    location: { origin: "https://games.example.test" },
    GAME_TRACKER_CONFIG: {}
};
globalThis.document = {
    createElement() {
        return {};
    },
    getElementById(id) {
        return elements.get(id) || null;
    }
};

const { applyRuntimePresentation, readAppConfig } = await import("../js/config.js");

function createDisclosure() {
    return {
        hidden: true,
        removed: false,
        remove() {
            this.removed = true;
        }
    };
}

test("includes a hidden official Cloudflare hosting and analytics disclosure", () => {
    const paragraph = indexSource.match(
        /<p\b[^>]*id="cloudflare-hosting-privacy"[^>]*>.*?<\/p>/
    )?.[0];

    assert.ok(paragraph);
    assert.match(paragraph, /\bhidden\b/);
    assert.match(paragraph, /Hosting &amp; Analytics \(Cloudflare\)/);
    assert.match(paragraph, /The app is hosted by Cloudflare/);
    assert.match(paragraph, /cookieless Cloudflare analytics/);
    assert.match(paragraph, /aggregate usage, performance, and feature interactions/);
    assert.match(paragraph, /www\.cloudflare\.com\/privacypolicy\//);
    assert.doesNotMatch(indexSource, /<strong>Hosting:<\/strong>/);
});

test("shows hosting and analytics only for the official Cloudflare profile", () => {
    const officialDisclosure = createDisclosure();
    elements.set("cloudflare-hosting-privacy", officialDisclosure);

    applyRuntimePresentation({ usesCloudflare: true });

    assert.equal(officialDisclosure.hidden, false);
    assert.equal(officialDisclosure.removed, false);

    const selfHostedDisclosure = createDisclosure();
    elements.set("cloudflare-hosting-privacy", selfHostedDisclosure);

    applyRuntimePresentation({ usesCloudflare: false });

    assert.equal(selfHostedDisclosure.hidden, true);
    assert.equal(selfHostedDisclosure.removed, true);
});

test("accepts only an explicit boolean for the Cloudflare deployment profile", () => {
    window.GAME_TRACKER_CONFIG = { usesCloudflare: "true" };
    assert.equal(readAppConfig().usesCloudflare, false);

    window.GAME_TRACKER_CONFIG = { usesCloudflare: true };
    assert.equal(readAppConfig().usesCloudflare, true);
});
