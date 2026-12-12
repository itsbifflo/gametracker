import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const manifest = JSON.parse(
    readFileSync(new URL("../manifest.json", import.meta.url), "utf8")
);

test("launches the PWA from the canonical root URL", () => {
    assert.equal(manifest.start_url, "/");
    assert.equal(manifest.scope, "/");
});

test("uses the canonical root URL as the PWA identity", () => {
    assert.equal(manifest.id, "/");
});
