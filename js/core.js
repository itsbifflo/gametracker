import { dbManager } from './database.js';
import { ENGAGEMENT_EVENTS, trackEngagementEvent } from './analytics.js';

const appFeatures = {};
const CUSTOM_DIALOG_CLOSE_ANIMATION_MS = 200;
const CUSTOM_DIALOG_CLOSE_FALLBACK_BUFFER_MS = 50;
const IGDB_WINDOWS_PLATFORM_NAME = 'PC (Microsoft Windows)';
const MANUAL_METADATA_REFRESH_STORAGE_KEY = 'last_manual_metadata_refresh';
const WINDOWS_PLATFORM_NAME = 'PC (Windows)';
const NOTES_MAX_LENGTH = 2000;
const GAME_ARRAY_FIELDS = Object.freeze([
    'genres',
    'developers',
    'platforms',
    'store_links',
    'dlcs',
    'themes',
    'game_modes',
    'alternative_names'
]);

function prefersReducedMotion() {
    return Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
}

const PLATFORM_PRIORITY = new Map([
    IGDB_WINDOWS_PLATFORM_NAME,
    WINDOWS_PLATFORM_NAME,
    'Mac',
    'Linux',
    'PlayStation 5',
    'PlayStation 4',
    'PlayStation 3',
    'PlayStation 2',
    'PlayStation',
    'Xbox Series X|S',
    'Xbox One',
    'Xbox 360',
    'Xbox',
    'Nintendo Switch 2',
    'Nintendo Switch',
    'Android',
    'iOS'
].map((platform, index) => [platform, index]));

if ('history' in window && 'scrollRestoration' in history) {
    history.scrollRestoration = 'manual';
}

function debounce(func, wait) {
    let timeout;
    const debounced = function (...args) {
        clearTimeout(timeout);
        timeout = setTimeout(() => func(...args), wait);
    };
    debounced.cancel = () => clearTimeout(timeout);
    return debounced;
}

function keepShimmerUntilImageSettles(image, container) {
    let settled = false;
    const clearShimmer = () => {
        if (settled || image.parentElement !== container) return;
        settled = true;
        container.classList.remove('skeleton-shimmer');
    };

    container.classList.add('skeleton-shimmer');
    image.addEventListener('load', clearShimmer, { once: true });
    image.addEventListener('error', clearShimmer, { once: true });

    // Cached images may already have settled before their listeners are attached.
    if (image.complete) {
        queueMicrotask(() => {
            if (image.complete) clearShimmer();
        });
    }
}

function createMaterialSymbol(symbol, ...classNames) {
    const icon = document.createElement('span');
    icon.className = [
        'material-symbols-rounded',
        'notranslate',
        ...classNames
    ].filter(Boolean).join(' ');
    icon.setAttribute('translate', 'no');
    icon.setAttribute('aria-hidden', 'true');
    icon.textContent = symbol;
    return icon;
}

function parseJsonArray(value, fallback = []) {
    if (typeof value === 'string') {
        try {
            const parsed = JSON.parse(value);
            return Array.isArray(parsed) ? parsed : fallback;
        } catch {
            return fallback;
        }
    }
    return Array.isArray(value) ? value : fallback;
}

function normalizePlatformName(platform) {
    return platform === IGDB_WINDOWS_PLATFORM_NAME
        ? WINDOWS_PLATFORM_NAME
        : platform;
}

function isMobileDevice() {
    return navigator.userAgentData?.mobile === true ||
        /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent) ||
        (navigator.maxTouchPoints > 0 && /Macintosh/i.test(navigator.userAgent));
}

function isIOSDevice(navigatorObject = globalThis.navigator) {
    const userAgent = navigatorObject?.userAgent || '';
    const platform = navigatorObject?.platform || '';
    const maxTouchPoints = Number(navigatorObject?.maxTouchPoints) || 0;

    return /iPad|iPhone|iPod/i.test(userAgent) ||
        (platform === 'MacIntel' && maxTouchPoints > 1);
}

function sortPlatforms(platformsList) {
    return [...platformsList].sort((a, b) => {
        const rankA = PLATFORM_PRIORITY.get(a) ?? Number.MAX_SAFE_INTEGER;
        const rankB = PLATFORM_PRIORITY.get(b) ?? Number.MAX_SAFE_INTEGER;

        if (rankA !== rankB) {
            return rankA - rankB;
        }
        return a.localeCompare(b);
    });
}

function syncModalIsolation() {
    const appContainer = document.querySelector('.app-container');
    const backdrops = Array.from(document.querySelectorAll('.modal-backdrop'));
    const openBackdrops = backdrops.filter(backdrop =>
        !backdrop.classList.contains('hidden') &&
        !backdrop.classList.contains('is-closing')
    );
    const activeBackdrop = openBackdrops.at(-1) || null;

    if (appContainer) {
        appContainer.inert = Boolean(activeBackdrop);
        if (activeBackdrop) {
            appContainer.setAttribute('aria-hidden', 'true');
        } else {
            appContainer.removeAttribute('aria-hidden');
        }
    }

    backdrops.forEach(backdrop => {
        const isClosing = backdrop.classList.contains('is-closing');
        const isOpenBackground = openBackdrops.includes(backdrop) && backdrop !== activeBackdrop;
        const shouldIsolateBackdrop = isClosing || isOpenBackground;
        backdrop.inert = shouldIsolateBackdrop;
        if (shouldIsolateBackdrop) {
            backdrop.setAttribute('aria-hidden', 'true');
        } else {
            backdrop.removeAttribute('aria-hidden');
        }
    });
}

function showCustomDialog(message, options, isConfirmation) {
    return new Promise((resolve) => {
        const backdrop = document.getElementById('custom-dialog-backdrop');
        const card = document.getElementById('custom-dialog-card');
        const iconSpan = document.getElementById('custom-dialog-icon');
        const titleEl = document.getElementById('custom-dialog-title');
        const messageEl = document.getElementById('custom-dialog-message');
        const cancelBtn = document.getElementById('btn-custom-dialog-cancel');
        const confirmBtn = document.getElementById('btn-custom-dialog-confirm');

        if (!backdrop || !card || !iconSpan || !titleEl || !messageEl || !cancelBtn || !confirmBtn) {
            if (isConfirmation) {
                resolve(window.confirm(message));
            } else {
                window.alert(message);
                resolve();
            }
            return;
        }

        const {
            title = isConfirmation ? 'Confirm' : 'Notification',
            icon = isConfirmation ? 'warning' : 'info',
            type = isConfirmation ? 'warning' : 'info',
            confirmText = isConfirmation ? 'Confirm' : 'OK',
            cancelText = 'Cancel',
            onConfirm: confirmAction
        } = options;

        titleEl.textContent = title;
        messageEl.textContent = message;
        iconSpan.textContent = icon;

        card.className = 'custom-dialog-card';
        if (type) {
            card.classList.add(`type-${type}`);
        }

        cancelBtn.classList.toggle('hidden', !isConfirmation);
        cancelBtn.querySelector('span').textContent = cancelText;
        confirmBtn.querySelector('span').textContent = confirmText;
        const isDestructive = type === 'error' || (isConfirmation && type === 'warning');
        confirmBtn.className = isDestructive
            ? 'btn btn-danger'
            : 'btn btn-primary';

        const previouslyFocusedElement = document.activeElement !== document.body
            ? document.activeElement
            : null;
        let closing = false;
        let closed = false;
        let closeFallbackTimer = null;
        let focusTimer = null;

        const handleKeyDown = (e) => {
            if (e.key === 'Tab') {
                const focusable = [cancelBtn, confirmBtn].filter(
                    btn => !btn.classList.contains('hidden') && !btn.disabled
                );
                if (focusable.length === 0) return;
                const index = focusable.indexOf(document.activeElement);
                if (e.shiftKey) {
                    if (index <= 0) {
                        focusable[focusable.length - 1].focus();
                        e.preventDefault();
                    }
                } else {
                    if (index === -1 || index >= focusable.length - 1) {
                        focusable[0].focus();
                        e.preventDefault();
                    }
                }
            } else if (e.key === 'Escape') {
                e.preventDefault();
                closeDialog(isConfirmation ? false : undefined);
            }
        };

        const finishClosing = (result) => {
            if (closed) return;
            closed = true;
            clearTimeout(closeFallbackTimer);
            clearTimeout(focusTimer);
            backdrop.classList.remove('is-closing');
            backdrop.classList.add('hidden');
            syncModalIsolation();

            document.removeEventListener('keydown', handleKeyDown);
            cancelBtn.removeEventListener('click', onCancel);
            confirmBtn.removeEventListener('click', onConfirm);
            backdrop.removeEventListener('click', onBackdropClick);
            card.removeEventListener('animationend', handleAnimationEnd);

            try {
                previouslyFocusedElement?.focus();
            } catch (error) {
                console.error('Failed to restore dialog focus:', error);
            }

            resolve(result);
        };

        const handleAnimationEnd = (e) => {
            if (e.target === card) finishClosing(pendingResult);
        };

        let pendingResult;
        const closeDialog = (result) => {
            if (closing) return;
            closing = true;
            pendingResult = result;
            state.activeDialog = false;
            document.removeEventListener('keydown', handleKeyDown);
            backdrop.classList.add('is-closing');
            card.addEventListener('animationend', handleAnimationEnd);

            closeFallbackTimer = setTimeout(
                () => finishClosing(result),
                prefersReducedMotion()
                    ? 0
                    : CUSTOM_DIALOG_CLOSE_ANIMATION_MS +
                        CUSTOM_DIALOG_CLOSE_FALLBACK_BUFFER_MS
            );
        };

        const onCancel = (e) => {
            e.stopPropagation();
            closeDialog(false);
        };

        const onConfirm = (e) => {
            e.stopPropagation();
            if (closing) return;
            if (typeof confirmAction === 'function' && e.isTrusted) {
                try {
                    confirmAction();
                } catch (error) {
                    console.error('Failed to run custom dialog confirmation action:', error);
                }
            }
            closeDialog(isConfirmation ? true : undefined);
        };

        const onBackdropClick = (e) => {
            if (e.target === backdrop) {
                closeDialog(isConfirmation ? false : undefined);
            }
        };

        cancelBtn.addEventListener('click', onCancel);
        confirmBtn.addEventListener('click', onConfirm);
        backdrop.addEventListener('click', onBackdropClick);
        document.addEventListener('keydown', handleKeyDown);

        state.activeDialog = true;
        backdrop.classList.remove('hidden', 'is-closing');
        syncModalIsolation();

        focusTimer = setTimeout(() => confirmBtn.focus(), 50);
    });
}

let customDialogQueue = Promise.resolve();

function queueCustomDialog(message, options, isConfirmation) {
    // The shared controls belong to one dialog until its closing cleanup finishes.
    const result = customDialogQueue.then(() => (
        showCustomDialog(message, options, isConfirmation)
    ));
    customDialogQueue = result.catch(() => {});
    return result;
}

function customConfirm(message, options = {}) {
    return queueCustomDialog(message, options, true);
}

function customAlert(message, options = {}) {
    return queueCustomDialog(message, options, false);
}

function normalizeGameProperties(game) {
    if (!game) return game;
    GAME_ARRAY_FIELDS.forEach(field => {
        game[field] = parseJsonArray(game[field]);
    });
    if (game.platforms) {
        game.platforms = sortPlatforms(game.platforms.map(normalizePlatformName));
    }
    return game;
}

const SEARCH_SUGGESTIONS_RESET_EVENT = 'gametracker:search-suggestions-reset';
const SCREEN_CONTENT_SCROLL_RESET_EVENT = 'gametracker:screen-content-scroll-reset';

function resetSearchSuggestionScroll(suggestions) {
    if (!suggestions) return;
    if (
        typeof suggestions.dispatchEvent === 'function' &&
        typeof Event === 'function'
    ) {
        suggestions.dispatchEvent(new Event(SEARCH_SUGGESTIONS_RESET_EVENT));
    }
    suggestions.scrollTop = 0;
}

function hideSearchSuggestions(suggestions) {
    if (!suggestions) return;
    // Some mobile browsers ignore scrollTop writes after display: none.
    resetSearchSuggestionScroll(suggestions);
    suggestions.classList.add('hidden');
}

function resetSearchUI(prefix) {
    const isDiscover = prefix === 'discover';
    const input = isDiscover
        ? elements.discoverSearchInput
        : elements[`${prefix}SearchInput`];
    const clearBtn = isDiscover ? elements.discoverSearchClearBtn : elements[`${prefix}SearchClearBtn`];
    const suggestions = isDiscover ? null : elements[`${prefix}SearchSuggestions`];
    const container = isDiscover ? elements.discoverSearchBarContainer : elements[`${prefix}SearchBarContainer`];
    const toggleBtn = isDiscover ? elements.discoverSearchToggleBtn : elements[`${prefix}SearchToggleBtn`];

    if (input) input.value = '';
    if (clearBtn) clearBtn.classList.add('hidden');
    hideSearchSuggestions(suggestions);
    if (container) container.classList.remove('mobile-visible');
    if (toggleBtn) {
        const icon = toggleBtn.querySelector('.material-symbols-rounded');
        if (icon) icon.textContent = 'search';
        const label = prefix === 'discover'
            ? 'Show game search'
            : `Show ${prefix} search`;
        toggleBtn.setAttribute('aria-label', label);
    }
    if (isDiscover) {
        state.displayedDiscoverSearchQuery = '';
        document.getElementById('discover-tabs')?.classList.remove('hidden');
        appFeatures.updateDiscoverSearchButton();
    }
}

let screenContentTopResetTimer = null;
const restoreGameCardHoverHandlers = new WeakMap();

function scrollScreenContentToTop({ settle = false } = {}) {
    const scrollContainer = document.querySelector(
        '.screen-section.active [data-tab-swipe-viewport]'
    );
    if (!scrollContainer) return;

    scrollContainer.dispatchEvent(new Event(SCREEN_CONTENT_SCROLL_RESET_EVENT));

    if (screenContentTopResetTimer !== null) {
        clearTimeout(screenContentTopResetTimer);
        screenContentTopResetTimer = null;
    }

    const resetScroll = () => {
        scrollContainer.scrollTop = 0;
    };

    // Repeat after layout changes to counter mobile focus and scroll anchoring.
    resetScroll();
    requestAnimationFrame(() => {
        resetScroll();
        requestAnimationFrame(resetScroll);
    });

    if (settle) {
        screenContentTopResetTimer = setTimeout(() => {
            resetScroll();
            screenContentTopResetTimer = null;
        }, 350);
    }
}

function suppressPointerHoverUntilPointerMoves(surface, className) {
    if (!surface?.classList || typeof document.addEventListener !== 'function') return;
    surface.classList.add(className);

    const previousState = restoreGameCardHoverHandlers.get(surface);
    if (previousState) {
        document.removeEventListener('pointermove', previousState.handler);
        surface.classList.remove(previousState.className);
        surface.classList.add(className);
    }

    const restoreGameCardHoverHandler = () => {
        surface.classList.remove(className);
        restoreGameCardHoverHandlers.delete(surface);
    };
    restoreGameCardHoverHandlers.set(surface, {
        className,
        handler: restoreGameCardHoverHandler
    });
    document.addEventListener('pointermove', restoreGameCardHoverHandler, {
        once: true,
        passive: true
    });
}

function suppressGameCardHoverUntilPointerMoves(surface = document.body) {
    suppressPointerHoverUntilPointerMoves(surface, 'suppress-game-card-hover');
}

function suppressDlcCardHoverUntilPointerMoves(surface) {
    suppressPointerHoverUntilPointerMoves(surface, 'suppress-dlc-card-hover');
}

async function saveTrackedGameToDb(game, section) {
    const existingGame = dbManager.getTrackedGame(game.id);
    const lastMetadataRefresh = existingGame?.last_metadata_refresh || 0;
    await dbManager.saveTrackedGame(game, section, lastMetadataRefresh);
    appFeatures.syncTrackedMediaCache?.();

    if (existingGame?.section !== section) {
        if (section === 'wishlist') {
            trackEngagementEvent(ENGAGEMENT_EVENTS.ADDED_TO_WISHLIST);
        } else if (section === 'library') {
            trackEngagementEvent(ENGAGEMENT_EVENTS.ADDED_TO_LIBRARY);
        }
    }

    if (!existingGame) {
        appFeatures.trackBackupChange('added_games', 'add', game.id);
        appFeatures.refreshNewlyTrackedGameMetadata?.(game.id);
    }
}

const PLAYTHROUGH_PLATFORMS = Object.freeze([
    'PC / Mac',
    'PlayStation',
    'Xbox',
    'Nintendo Switch',
    'Android / iOS',
    'Other'
]);

const state = {
    currentSection: 'library',
    currentTab: {
        library: 'backlog',
        discover: 'hits',
        wishlist: 'upcoming',
        settings: 'general'
    },
    beatenDateFilter: 'All',
    beatenPlatformFilter: 'All',
    discoverSearchQuery: '',
    displayedDiscoverSearchQuery: '',
    librarySearchQuery: '',
    wishlistSearchQuery: '',
    discoverSearchResults: [],
    discoverSearchOffset: 0,
    hasMoreDiscoverSearchResults: true,
    activeGameDetails: null,
    isLoadingMoreDiscover: false,
    focusDiscoverSearchOnActive: false,
    activeDialog: false,
    swipeCoverReusePool: null
};

const byId = id => document.getElementById(id);

const elements = {
    navBtns: document.querySelectorAll('.nav-btn, .bottom-nav-btn'),
    sections: document.querySelectorAll('.screen-section'),

    libraryGrid: byId('library-grid'),
    libraryEmpty: byId('library-empty'),
    beatenFilterRows: byId('beaten-filter-rows'),
    beatenFilters: byId('beaten-filters'),
    beatenPlatformFilters: byId('beaten-platform-filters'),

    wishlistGrid: byId('wishlist-grid'),
    wishlistEmpty: byId('wishlist-empty'),

    discoverGrid: byId('discover-grid'),
    discoverLoading: byId('discover-loading'),
    discoverError: byId('discover-error'),
    discoverErrorMsg: byId('discover-error-msg'),
    discoverEmpty: byId('discover-empty'),
    btnRetryDiscover: byId('btn-retry-discover'),
    discoverSearchInput: byId('discover-search-input'),
    discoverSearchClearBtn: byId('discover-search-clear-btn'),
    discoverSearchBtn: byId('discover-search-btn'),
    discoverSearchToggleBtn: byId('discover-search-toggle-btn'),
    discoverSearchBarContainer: byId('discover-search-bar-container'),
    discoverLoadMoreContainer: byId('discover-load-more-container'),
    btnDiscoverLoadMore: byId('btn-discover-load-more'),
    btnOpenManualGameDialog: byId('btn-open-manual-game-dialog'),
    manualGameDialogBackdrop: byId('manual-game-dialog-backdrop'),
    formAddManualGame: byId('form-add-manual-game'),
    manualGameTitle: byId('manual-game-title'),
    btnCancelManualGame: byId('btn-cancel-manual-game'),
    btnAddManualGame: byId('btn-add-manual-game'),

    librarySearchInput: byId('library-search-input'),
    librarySearchClearBtn: byId('library-search-clear-btn'),
    librarySearchSuggestions: byId('library-search-suggestions'),
    librarySearchToggleBtn: byId('library-search-toggle-btn'),
    librarySearchBarContainer: byId('library-search-bar-container'),

    wishlistSearchInput: byId('wishlist-search-input'),
    wishlistSearchClearBtn: byId('wishlist-search-clear-btn'),
    wishlistSearchSuggestions: byId('wishlist-search-suggestions'),
    wishlistSearchToggleBtn: byId('wishlist-search-toggle-btn'),
    wishlistSearchBarContainer: byId('wishlist-search-bar-container'),
    addGameFab: byId('add-game-fab'),

    modalDetails: byId('modal-game-details'),

    btnCloseDetails: byId('btn-close-details'),
    detailHeroBanner: byId('detail-hero-banner'),
    detailHeroBadgeContainer: byId('detail-hero-badge-container'),
    detailCoverContainer: byId('detail-cover-container'),
    detailTitle: byId('detail-title'),
    detailRelease: byId('detail-release'),
    detailDeveloper: byId('detail-developer'),
    detailPlatforms: byId('detail-platforms'),
    detailPlatformsSection: byId('detail-platforms-section'),
    detailGenres: byId('detail-genres'),
    detailGenresSection: byId('detail-genres-section'),
    detailThemes: byId('detail-themes'),
    detailThemesSection: byId('detail-themes-section'),
    detailGameModes: byId('detail-game-modes'),
    detailGameModesSection: byId('detail-game-modes-section'),
    detailUserRating: byId('detail-user-rating'),
    detailScrollableContent: byId('detail-scrollable-content'),
    detailCriticRating: byId('detail-critic-rating'),
    detailRatingsSection: byId('detail-ratings-section'),
    detailTrailerSection: byId('detail-trailer-section'),
    detailTrailerIframe: byId('detail-trailer-iframe'),
    detailLinksSection: byId('detail-links-section'),
    detailStoreLinks: byId('detail-store-links'),
    detailDlcsSection: byId('detail-dlcs-section'),
    detailDlcsSlider: byId('detail-dlcs-slider'),
    detailAboutSection: byId('detail-about-section'),
    detailSummary: byId('detail-summary'),
    btnLibraryToggle: byId('btn-library-toggle'),
    btnWishlistToggle: byId('btn-wishlist-toggle'),
    libraryOptionsSection: byId('library-options-section'),
    btnPlayToggle: byId('btn-play-toggle'),
    btnHideToggle: byId('btn-hide-toggle'),
    playthroughsSection: byId('playthroughs-section'),
    playthroughsList: byId('playthroughs-list'),
    btnAddPlaythrough: byId('btn-add-playthrough'),

    detailNotesSection: byId('detail-notes-section'),
    notesViewMode: byId('notes-view-mode'),
    notesEmptyMode: byId('notes-empty-mode'),
    notesEditMode: byId('notes-edit-mode'),
    notesDisplayText: byId('notes-display-text'),
    detailNotesInput: byId('detail-notes-input'),
    notesSearchSuggestions: byId('notes-search-suggestions'),
    notesCharCounter: byId('notes-char-counter'),
    btnSaveNotes: byId('btn-save-notes'),
    btnCancelNotes: byId('btn-cancel-notes'),
    btnAddNotes: byId('btn-add-notes'),
    btnEditNotes: byId('btn-edit-notes'),

    formAddPlaythrough: byId('form-add-playthrough'),
    playthroughPlatform: byId('playthrough-platform'),
    playthroughDate: byId('playthrough-date'),
    playthroughDateDisplay: byId('playthrough-date-display'),
    btnPlaythroughNoDate: byId('btn-playthrough-no-date'),
    btnCancelPlaythrough: byId('btn-cancel-playthrough'),

    btnSaveBackup: byId('btn-save-backup'),
    saveBackupBtnText: byId('save-backup-btn-text'),
    btnRestoreBackup: byId('btn-restore-backup'),
    restoreBackupFile: byId('restore-backup-file'),
    btnDeleteAllData: byId('btn-delete-all-data'),
    copyrightYear: byId('copyright-year')
};

export {
    appFeatures,
    debounce,
    createMaterialSymbol,
    keepShimmerUntilImageSettles,
    parseJsonArray,
    isMobileDevice,
    isIOSDevice,
    normalizePlatformName,
    sortPlatforms,
    syncModalIsolation,
    customConfirm,
    customAlert,
    prefersReducedMotion,
    normalizeGameProperties,
    SEARCH_SUGGESTIONS_RESET_EVENT,
    SCREEN_CONTENT_SCROLL_RESET_EVENT,
    hideSearchSuggestions,
    resetSearchSuggestionScroll,
    resetSearchUI,
    scrollScreenContentToTop,
    suppressGameCardHoverUntilPointerMoves,
    suppressDlcCardHoverUntilPointerMoves,
    saveTrackedGameToDb,
    MANUAL_METADATA_REFRESH_STORAGE_KEY,
    NOTES_MAX_LENGTH,
    PLAYTHROUGH_PLATFORMS,
    state,
    elements
};
