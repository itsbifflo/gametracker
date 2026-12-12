import { APP_CONFIG } from './config.js';

const ENGAGEMENT_EVENTS = Object.freeze({
    ADDED_TO_WISHLIST: 'added_to_wishlist',
    ADDED_TO_LIBRARY: 'added_to_library',
    PLAYTHROUGH_LOGGED: 'playthrough_logged',
    SEARCH_SUBMITTED: 'search_submitted',
    NOTE_ADDED: 'note_added'
});

const ALLOWED_ENGAGEMENT_EVENTS = new Set(Object.values(ENGAGEMENT_EVENTS));

function trackEngagementEvent(eventName, {
    enabled = APP_CONFIG.usesCloudflare,
    fetchImpl = globalThis.fetch
} = {}) {
    if (
        !enabled ||
        !ALLOWED_ENGAGEMENT_EVENTS.has(eventName) ||
        typeof fetchImpl !== 'function'
    ) {
        return;
    }

    try {
        void Promise.resolve(fetchImpl(`/__events/${eventName}`, {
            method: 'POST',
            credentials: 'omit',
            referrerPolicy: 'no-referrer',
            keepalive: true
        })).catch(() => {});
    } catch {
        // Analytics must never affect the application action being measured.
    }
}

export { ENGAGEMENT_EVENTS, trackEngagementEvent };
