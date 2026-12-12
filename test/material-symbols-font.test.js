import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";

const SUBSET_ICONS = [
    "add",
    "add_circle",
    "add_task",
    "arrow_back",
    "bookmark",
    "bookmark_add",
    "bookmark_remove",
    "calendar_today",
    "chat_info",
    "check_circle",
    "close",
    "delete",
    "delete_forever",
    "do_not_disturb_on",
    "download",
    "edit_square",
    "error",
    "expand_more",
    "explore",
    "info",
    "newsstand",
    "play_arrow",
    "search",
    "search_off",
    "settings",
    "settings_backup_restore",
    "sports_esports",
    "stop",
    "sync",
    "visibility",
    "visibility_off",
    "warning"
];

const EXPECTED_FONT_BYTES = 5564;
const EXPECTED_FONT_SHA256 = "250e7519da790a7a9d964a1cd1d358d35ede7f1518eb4db2e31323b0d41dcce0";

function addQuotedIconNames(fragment, iconNames) {
    for (const match of fragment.matchAll(/["']([a-z0-9_]+)["']/g)) {
        iconNames.add(match[1]);
    }
}

function collectSourceIconNames() {
    const iconNames = new Set();
    const indexSource = readFileSync(new URL("../index.html", import.meta.url), "utf8");

    for (const match of indexSource.matchAll(
        /<span\b[^>]*\bmaterial-symbols-rounded\b[^>]*>\s*([a-z0-9_]+)\s*<\/span>/g
    )) {
        iconNames.add(match[1]);
    }

    const jsDirectory = new URL("../js/", import.meta.url);
    for (const fileName of readdirSync(jsDirectory).filter(name => name.endsWith(".js"))) {
        const source = readFileSync(new URL(fileName, jsDirectory), "utf8");

        for (const match of source.matchAll(
            /\b[\w$]*icon[\w$]*\.textContent\s*=\s*([^;\n]+)/gi
        )) {
            addQuotedIconNames(match[1], iconNames);
        }

        for (const match of source.matchAll(/\bicon\s*:\s*([^,}\n]+)/g)) {
            addQuotedIconNames(match[1], iconNames);
        }

        for (const match of source.matchAll(/^\s*icon\s*=\s*([^,}\n]+)/gm)) {
            addQuotedIconNames(match[1], iconNames);
        }
    }

    return [...iconNames].sort();
}

test("Material Symbols subset lists every icon used by the frontend", () => {
    assert.deepEqual(collectSourceIconNames(), SUBSET_ICONS);
});

test("Material Symbols font matches the reviewed WOFF2 subset", () => {
    const font = readFileSync(
        new URL("../assets/material-symbols-rounded.woff2", import.meta.url)
    );
    const checksum = createHash("sha256").update(font).digest("hex");

    assert.equal(font.subarray(0, 4).toString("ascii"), "wOF2");
    assert.equal(font.byteLength, EXPECTED_FONT_BYTES);
    assert.equal(checksum, EXPECTED_FONT_SHA256);
});
