import assert from "node:assert/strict";
import test from "node:test";

globalThis.window = {
    location: { origin: "https://gametracker.example.test" },
    GAME_TRACKER_CONFIG: { usesCloudflare: true }
};

const { ENGAGEMENT_EVENTS, trackEngagementEvent } = await import("../js/analytics.js");

test("keeps the engagement taxonomy fixed and property-free", () => {
    assert.deepEqual(Object.values(ENGAGEMENT_EVENTS), [
        "added_to_wishlist",
        "added_to_library",
        "playthrough_logged",
        "search_submitted",
        "note_added"
    ]);

    const requests = [];
    trackEngagementEvent(ENGAGEMENT_EVENTS.ADDED_TO_LIBRARY, {
        fetchImpl(...args) {
            requests.push(args);
            return Promise.resolve();
        }
    });

    assert.equal(requests.length, 1);
    assert.equal(requests[0][0], "/__events/added_to_library");
    assert.deepEqual(requests[0][1], {
        method: "POST",
        credentials: "omit",
        referrerPolicy: "no-referrer",
        keepalive: true
    });
    assert.equal(Object.hasOwn(requests[0][1], "body"), false);
    assert.equal(Object.hasOwn(requests[0][1], "headers"), false);
});

test("ignores unknown events and deployments without official analytics", () => {
    const calls = [];
    const fetchImpl = (...args) => {
        calls.push(args);
        return Promise.resolve();
    };

    trackEngagementEvent("dynamic_event", { fetchImpl });
    trackEngagementEvent(ENGAGEMENT_EVENTS.NOTE_ADDED, {
        fetchImpl,
        enabled: false
    });
    trackEngagementEvent(ENGAGEMENT_EVENTS.NOTE_ADDED, {
        fetchImpl: null
    });
    assert.deepEqual(calls, []);
});

test("never exposes event request failures to application actions", async () => {
    assert.doesNotThrow(() => trackEngagementEvent(ENGAGEMENT_EVENTS.SEARCH_SUBMITTED, {
        fetchImpl() {
            throw new Error("synchronous failure");
        }
    }));

    trackEngagementEvent(ENGAGEMENT_EVENTS.SEARCH_SUBMITTED, {
        fetchImpl() {
            return Promise.reject(new Error("asynchronous failure"));
        }
    });

    await new Promise(resolve => setImmediate(resolve));
});
