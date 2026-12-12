const DEFAULT_CONFIG = Object.freeze({
    apiUrl: '/api/igdb',
    usesCloudflare: false
});

function safeText(value, maxLength = 500) {
    const text = typeof value === 'string' ? value.trim() : '';
    return text ? text.slice(0, maxLength) : null;
}

function safeHttpUrl(value) {
    const text = safeText(value, 2000);
    if (!text) return null;
    try {
        const base = typeof window !== 'undefined' && window.location?.origin
            ? window.location.origin
            : 'https://localhost';
        const url = new URL(text, base);
        return ['http:', 'https:'].includes(url.protocol) ? url.href : null;
    } catch {
        return null;
    }
}

function readAppConfig() {
    const supplied = typeof window === 'undefined' ? {} : window.GAME_TRACKER_CONFIG || {};
    const apiUrl = safeHttpUrl(supplied.apiUrl) || DEFAULT_CONFIG.apiUrl;

    return Object.freeze({
        apiUrl,
        usesCloudflare: supplied.usesCloudflare === true
    });
}

const APP_CONFIG = readAppConfig();

function createTextLink(label, href) {
    const link = document.createElement('a');
    link.textContent = label;
    link.href = href;
    link.target = '_blank';
    link.rel = 'noopener';
    return link;
}

function replacePrivacyText(config = APP_CONFIG) {
    const cloudflareHostingPrivacy = document.getElementById('cloudflare-hosting-privacy');
    if (cloudflareHostingPrivacy) {
        if (config.usesCloudflare) {
            cloudflareHostingPrivacy.hidden = false;
        } else {
            cloudflareHostingPrivacy.remove();
        }
    }

    const gameDataPrivacy = document.getElementById('game-data-privacy');
    if (gameDataPrivacy) {
        const heading = document.createElement('strong');
        heading.textContent = config.usesCloudflare
            ? 'Game Data (IGDB/Twitch & Cloudflare): '
            : 'Game Data (IGDB/Twitch): ';
        gameDataPrivacy.replaceChildren(
            heading,
            'Discover requests and search queries are sent to these services to fetch game metadata and images. (',
            createTextLink('Twitch Privacy', 'https://www.twitch.tv/p/en/legal/privacy-notice/')
        );
        if (config.usesCloudflare) {
            gameDataPrivacy.append(
                ', ',
                createTextLink('Cloudflare Privacy', 'https://www.cloudflare.com/privacypolicy/')
            );
        }
        gameDataPrivacy.append(')');
    }
}

function applyRuntimePresentation(config = APP_CONFIG) {
    if (typeof document === 'undefined') return;
    replacePrivacyText(config);
}

export { APP_CONFIG, applyRuntimePresentation, readAppConfig };
