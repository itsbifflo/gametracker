import assert from "node:assert/strict";
import test from "node:test";

globalThis.window = {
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

const { sortPlatforms } = await import("../js/core.js");

test("groups legacy PlayStation and Xbox platforms with their current families", () => {
    assert.deepEqual(sortPlatforms([
        "Xbox",
        "PlayStation 2",
        "Nintendo 64",
        "Xbox One",
        "PlayStation 5",
        "Xbox 360",
        "PlayStation",
        "Xbox Series X|S",
        "PlayStation 3",
        "PlayStation 4"
    ]), [
        "PlayStation 5",
        "PlayStation 4",
        "PlayStation 3",
        "PlayStation 2",
        "PlayStation",
        "Xbox Series X|S",
        "Xbox One",
        "Xbox 360",
        "Xbox",
        "Nintendo 64"
    ]);
});
