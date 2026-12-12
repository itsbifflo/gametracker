import assert from "node:assert/strict";
import test from "node:test";

globalThis.window = {
    location: { hostname: "localhost" },
    addEventListener() {}
};
globalThis.document = {
    getElementById() {
        return null;
    },
    querySelectorAll() {
        return [];
    }
};

const {
    IGDB_GAME_FIELDS,
    dedupeStoreLinks,
    formatIGDBGames,
    sortStoreLinks
} = await import("../js/igdb.js");

const legacyDownwellUrl = "http://itunes.apple.com/us/app/id1032708262#?platform=ipad";
const modernDownwellUrl = "https://apps.apple.com/app/downwell/id1032708262";

test("deduplicates App Store URLs by product ID and prefers the modern URL", () => {
    for (const links of [
        [
            { url: legacyDownwellUrl, label: "App Store" },
            { url: modernDownwellUrl, label: "App Store" }
        ],
        [
            { url: modernDownwellUrl, label: "App Store" },
            { url: legacyDownwellUrl, label: "App Store" }
        ]
    ]) {
        assert.deepEqual(dedupeStoreLinks(links), [
            { url: modernDownwellUrl, label: "App Store" }
        ]);
    }
});

test("retains App Store links for different products", () => {
    const otherProduct = {
        url: "https://apps.apple.com/app/example/id987654321",
        label: "App Store"
    };

    assert.deepEqual(
        dedupeStoreLinks([
            { url: legacyDownwellUrl, label: "App Store" },
            otherProduct
        ]),
        [
            { url: legacyDownwellUrl, label: "App Store" },
            otherProduct
        ]
    );
});

test("sorts PC storefronts before console and mobile stores", () => {
    const links = [
        "App Store",
        "Nintendo",
        "Official Website",
        "Epic Games",
        "PlayStation",
        "itch.io",
        "IGDB",
        "Google Play",
        "Steam",
        "Xbox",
        "GOG"
    ].map(label => ({ label, url: `https://example.com/${encodeURIComponent(label)}` }));

    assert.deepEqual(
        sortStoreLinks(links).map(link => link.label),
        [
            "Steam",
            "GOG",
            "Epic Games",
            "itch.io",
            "PlayStation",
            "Xbox",
            "Nintendo",
            "Google Play",
            "App Store",
            "Official Website",
            "IGDB"
        ]
    );
});

test("requests and formats banners for DLC detail cards", () => {
    assert.match(IGDB_GAME_FIELDS, /dlcs\.screenshots\.url/);
    assert.match(IGDB_GAME_FIELDS, /expansions\.screenshots\.url/);
    assert.match(IGDB_GAME_FIELDS, /standalone_expansions\.screenshots\.url/);

    const [game] = formatIGDBGames([{
        id: 1,
        name: "Parent Game",
        dlcs: [{
            id: 2,
            name: "DLC",
            screenshots: [{
                url: "//images.igdb.com/igdb/image/upload/t_thumb/dlc.jpg"
            }]
        }]
    }]);

    assert.equal(
        game.dlcs[0].screenshot_url,
        "https://images.igdb.com/igdb/image/upload/t_screenshot_med/dlc.jpg"
    );
});
