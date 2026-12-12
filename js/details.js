import {
    dbManager,
    getGameDisplayTitle,
    hasKnownPlaythroughDate,
    isIgdbUnavailableGame
} from './database.js';
import { ENGAGEMENT_EVENTS, trackEngagementEvent } from './analytics.js';
import {
    appFeatures,
    createMaterialSymbol,
    customAlert,
    customConfirm,
    elements,
    hideSearchSuggestions,
    isIOSDevice,
    isMobileDevice,
    keepShimmerUntilImageSettles,
    normalizeGameProperties,
    NOTES_MAX_LENGTH,
    PLAYTHROUGH_PLATFORMS,
    prefersReducedMotion,
    saveTrackedGameToDb,
    state,
    suppressDlcCardHoverUntilPointerMoves,
    syncModalIsolation
} from './core.js';
import {
    dedupeStoreLinks,
    fetchGameDetails,
    getCachedGameDetails,
    getGameServiceErrorMessage,
    prefetchDlcDetails,
    sortStoreLinks
} from './igdb.js';

const TRAILER_REVEAL_DELAY_MS = 400;
const TRAILER_POSTER_TIMEOUT_MS = 3000;
const storeLinkContainersWithDelegation = new WeakSet();
const playthroughListStates = new WeakMap();
const playthroughItemParts = new WeakMap();
const PARTIAL_DLC_FALLBACK = Symbol('partialDlcFallback');
const pendingPartialDlcReconnects = new Map();
const failedDetailCoverRetries = new WeakMap();
let trailerRevealTimer = null;
let trailerPosterTimeoutTimer = null;
let trailerLoadGeneration = 0;
let pendingPlaythroughConfirmationId = null;
let playthroughEditorGeneration = 0;
let dlcAvailabilitySyncIsSetup = false;
let detailLoadGeneration = 0;

function parseTrackedGameDlcs(value) {
    if (Array.isArray(value)) return value;
    if (typeof value !== 'string' || value.length === 0) return [];

    try {
        const parsed = JSON.parse(value);
        return Array.isArray(parsed) ? parsed : [];
    } catch {
        return [];
    }
}

function getTrackedParentDlcFallback(gameId, trackedGames = dbManager.getAllTrackedGames()) {
    const numericId = Number(gameId);
    if (!Number.isSafeInteger(numericId) || numericId <= 0) return null;

    for (const parentGame of trackedGames || []) {
        const dlc = parseTrackedGameDlcs(parentGame?.dlcs)
            .find(candidate => Number(candidate?.id) === numericId);
        if (!dlc) continue;

        const parentId = Number(parentGame?.id);
        return {
            id: numericId,
            title: dlc.title || '',
            cover_url: dlc.cover_url || null,
            screenshot_url: dlc.screenshot_url || null,
            summary: null,
            first_release_date: dlc.first_release_date || null,
            genres: [],
            developers: [],
            platforms: [],
            store_links: [],
            dlcs: [],
            themes: [],
            game_modes: [],
            alternative_names: [],
            user_rating: null,
            critic_rating: null,
            trailer_youtube_id: null,
            game_type: 'dlc',
            parent_game_id: Number.isSafeInteger(parentId) && parentId > 0 ? parentId : null,
            version_parent_id: null,
            [PARTIAL_DLC_FALLBACK]: true
        };
    }

    return null;
}

function isPartialDlcFallback(game) {
    return Boolean(game?.[PARTIAL_DLC_FALLBACK]);
}

function clearTrailerTimers() {
    if (trailerRevealTimer !== null) {
        clearTimeout(trailerRevealTimer);
        trailerRevealTimer = null;
    }

    if (trailerPosterTimeoutTimer !== null) {
        clearTimeout(trailerPosterTimeoutTimer);
        trailerPosterTimeoutTimer = null;
    }
}

function replaceTrailerPoster(container, videoId, onSettled) {
    const currentPosterImage = container.querySelector('.trailer-poster-image');
    if (!currentPosterImage) return null;

    const newPosterImage = document.createElement('img');
    newPosterImage.className = 'trailer-poster-image';
    newPosterImage.alt = '';
    newPosterImage.decoding = 'async';

    if (videoId) {
        let isSettled = false;
        const settle = (isLoaded) => {
            if (isSettled) return;
            isSettled = true;
            if (isLoaded) newPosterImage.classList.add('is-loaded');
            onSettled?.(isLoaded);
        };

        newPosterImage.addEventListener('load', async () => {
            if (typeof newPosterImage.decode === 'function') {
                try {
                    await newPosterImage.decode();
                } catch {
                    // A loaded image can still be displayed when explicit decoding fails.
                }
            }
            settle(true);
        }, { once: true });
        newPosterImage.addEventListener('error', () => {
            settle(false);
        }, { once: true });
    }

    currentPosterImage.replaceWith(newPosterImage);
    if (videoId) {
        newPosterImage.src = `https://i.ytimg.com/vi/${videoId}/mqdefault.jpg`;
    }

    return newPosterImage;
}

// Recreating the YouTube iframe avoids duplicate history entries and stale embeds.
// The poster remains above it until the player has had time to paint its first frame.
function setTrailerSrc(src, videoId = null) {
    if (!elements.detailTrailerIframe) return;

    const targetSrc = src || 'about:blank';

    if (elements.detailTrailerIframe.src === targetSrc) {
        return;
    }

    const parent = elements.detailTrailerIframe.parentElement;
    if (!parent) return;

    clearTrailerTimers();
    trailerLoadGeneration += 1;
    const loadGeneration = trailerLoadGeneration;

    parent.classList.remove('is-player-ready');
    let isPlayerLoaded = false;
    let isPosterSettled = !videoId;
    let posterLoadedAt = null;
    let newIframe = null;

    const revealPlayerWhenReady = () => {
        if (
            loadGeneration !== trailerLoadGeneration ||
            !isPlayerLoaded ||
            !isPosterSettled ||
            elements.detailTrailerIframe !== newIframe ||
            parent.classList.contains('is-player-ready') ||
            trailerRevealTimer !== null
        ) {
            return;
        }

        const posterVisibleDuration = posterLoadedAt === null
            ? TRAILER_REVEAL_DELAY_MS
            : Date.now() - posterLoadedAt;
        const revealDelay = Math.max(0, TRAILER_REVEAL_DELAY_MS - posterVisibleDuration);

        trailerRevealTimer = setTimeout(() => {
            if (
                loadGeneration === trailerLoadGeneration &&
                elements.detailTrailerIframe === newIframe
            ) {
                parent.classList.add('is-player-ready');
            }
            trailerRevealTimer = null;
        }, revealDelay);
    };

    const posterImage = replaceTrailerPoster(parent, videoId, (isLoaded) => {
        if (loadGeneration !== trailerLoadGeneration) return;

        if (trailerPosterTimeoutTimer !== null) {
            clearTimeout(trailerPosterTimeoutTimer);
            trailerPosterTimeoutTimer = null;
        }
        if (isLoaded && trailerRevealTimer !== null) {
            clearTimeout(trailerRevealTimer);
            trailerRevealTimer = null;
        }

        isPosterSettled = true;
        if (isLoaded) posterLoadedAt = Date.now();
        revealPlayerWhenReady();
    });

    if (videoId && posterImage) {
        trailerPosterTimeoutTimer = setTimeout(() => {
            if (loadGeneration !== trailerLoadGeneration) return;
            trailerPosterTimeoutTimer = null;
            isPosterSettled = true;
            revealPlayerWhenReady();
        }, TRAILER_POSTER_TIMEOUT_MS);
    } else {
        isPosterSettled = true;
    }

    newIframe = document.createElement('iframe');
    newIframe.id = 'detail-trailer-iframe';
    newIframe.title = 'Game trailer';
    newIframe.referrerPolicy = 'strict-origin-when-cross-origin';
    newIframe.allowFullscreen = true;

    if (src) {
        newIframe.addEventListener('load', () => {
            if (elements.detailTrailerIframe !== newIframe) return;
            isPlayerLoaded = true;
            revealPlayerWhenReady();
        }, { once: true });
    }

    newIframe.src = targetSrc;

    parent.replaceChild(newIframe, elements.detailTrailerIframe);
    elements.detailTrailerIframe = newIframe;
}

const DETAIL_MODAL_ANIMATION_MS = 300;
const DETAIL_MODAL_CLOSE_FALLBACK_BUFFER_MS = 100;
const DETAIL_MODAL_CLOSE_ANIMATION_NAMES = new Set([
    'detailSlideOutToBottom',
    'detailSlideOutToRight'
]);
const DEKU_DEALS_NOTICE_SEEN_KEY = 'deku_deals_notice_seen';
let detailModalCloseTimer = null;
let detailModalCloseCleanupInProgress = false;
let detailModalRehydrationGameId = null;
let previouslyFocusedElement = null;

function hasSeenDekuDealsNotice() {
    try {
        return localStorage.getItem(DEKU_DEALS_NOTICE_SEEN_KEY) === 'true';
    } catch {
        return false;
    }
}

function showDekuDealsNotice(url) {
    customAlert(
        "Deku Deals may show Nintendo Switch games by default. Don't forget to set your preferred platforms there to see relevant results.",
        {
            title: 'Heads Up',
            icon: 'chat_info',
            confirmText: 'OK',
            onConfirm: () => {
                try {
                    localStorage.setItem(DEKU_DEALS_NOTICE_SEEN_KEY, 'true');
                } catch {}

                window.open(url, '_blank', 'noopener');
            }
        }
    );
}

function restartDetailModalOpeningAnimation(
    modal,
    reduceMotion = prefersReducedMotion()
) {
    modal?.classList.remove('is-opening');
    if (!modal || reduceMotion) return;

    void modal.offsetWidth;
    modal.classList.add('is-opening');
}

function showGameDetailsModal() {
    if (detailModalCloseTimer !== null) {
        clearTimeout(detailModalCloseTimer);
        detailModalCloseTimer = null;
    }

    const isModalCurrentlyHidden = elements.modalDetails.classList.contains('hidden');
    const isModalCurrentlyClosing = elements.modalDetails.classList.contains('is-closing');
    const isStartingOpenLifecycle = isModalCurrentlyHidden || isModalCurrentlyClosing;

    if (isStartingOpenLifecycle) {
        if (
            document.activeElement &&
            document.activeElement !== document.body &&
            !elements.modalDetails.contains(document.activeElement)
        ) {
            previouslyFocusedElement = document.activeElement;
        }
    }

    elements.modalDetails.classList.remove('hidden', 'is-closing');
    syncModalIsolation();

    if (isStartingOpenLifecycle) {
        restartDetailModalOpeningAnimation(elements.modalDetails);
        setTimeout(() => {
            if (elements.btnCloseDetails) {
                elements.btnCloseDetails.focus();
            }
        }, 50);
    }
}

function restorePreviouslyFocusedElement() {
    const focusTarget = previouslyFocusedElement;
    previouslyFocusedElement = null;
    if (!focusTarget) return;

    try {
        focusTarget.focus({ preventScroll: true });
    } catch (error) {
        console.error('Failed to restore focus after closing game details:', error);
    }
}

function finishClosingGameDetails() {
    if (detailModalCloseCleanupInProgress) return;
    detailModalCloseCleanupInProgress = true;

    if (detailModalCloseTimer !== null) {
        clearTimeout(detailModalCloseTimer);
        detailModalCloseTimer = null;
    }

    elements.modalDetails.classList.add('hidden');
    elements.modalDetails.classList.remove('is-closing', 'is-opening');
    syncModalIsolation();

    if (elements.detailScrollableContent) {
        elements.detailScrollableContent.scrollTop = 0;
    }

    restorePreviouslyFocusedElement();

    detailModalCloseCleanupInProgress = false;
}

function closeGameDetails({ immediate = false } = {}) {
    detailLoadGeneration += 1;
    if (elements.detailTrailerIframe) {
        setTrailerSrc('');
    }
    state.activeGameDetails = null;

    if (
        immediate ||
        elements.modalDetails.classList.contains('hidden') ||
        prefersReducedMotion()
    ) {
        finishClosingGameDetails();
        return;
    }

    if (elements.modalDetails.classList.contains('is-closing')) {
        return;
    }

    elements.modalDetails.classList.add('is-closing');
    syncModalIsolation();
    restorePreviouslyFocusedElement();
    detailModalCloseTimer = setTimeout(() => {
        if (elements.modalDetails.classList.contains('is-closing')) {
            finishClosingGameDetails();
        }
    }, DETAIL_MODAL_ANIMATION_MS + DETAIL_MODAL_CLOSE_FALLBACK_BUFFER_MS);
}

function handleDetailModalCloseAnimation(event) {
    if (
        !DETAIL_MODAL_CLOSE_ANIMATION_NAMES.has(event.animationName) ||
        !event.target?.classList?.contains('detail-modal') ||
        !elements.modalDetails.classList.contains('is-closing')
    ) return;

    finishClosingGameDetails();
}

async function rehydrateGameDetailsModal(gameId) {
    if (detailModalRehydrationGameId === gameId) return;
    detailModalRehydrationGameId = gameId;

    finishClosingGameDetails();

    try {
        if (appFeatures.routerState?.gameId === gameId) {
            await appFeatures.openGameDetails(gameId, true);
        }
    } finally {
        if (detailModalRehydrationGameId === gameId) {
            detailModalRehydrationGameId = null;
        }
    }
}

function reconcileGameDetailsModal() {
    if (!elements.modalDetails) return;

    if (appFeatures.routerState?.gameId == null) {
        if (
            !elements.modalDetails.classList.contains('hidden') ||
            state.activeGameDetails !== null
        ) {
            closeGameDetails({ immediate: true });
        } else {
            syncModalIsolation();
        }
        return;
    }

    const modalNeedsOpening =
        elements.modalDetails.classList.contains('hidden') ||
        elements.modalDetails.classList.contains('is-closing');

    if (modalNeedsOpening) {
        const routeGameId = appFeatures.routerState.gameId;
        if (state.activeGameDetails?.id !== routeGameId) {
            return rehydrateGameDetailsModal(routeGameId);
        }
        showGameDetailsModal();
    } else {
        syncModalIsolation();
    }
}

function setupDetailModalLifecycleReconciliation() {
    elements.modalDetails?.addEventListener(
        'animationend',
        handleDetailModalCloseAnimation
    );
    elements.modalDetails?.addEventListener(
        'animationcancel',
        handleDetailModalCloseAnimation
    );
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') {
            reconcileGameDetailsModal();
        }
    });
    window.addEventListener('pageshow', reconcileGameDetailsModal);
}

function setupDetailsCloseHandlers() {
    elements.btnCloseDetails.addEventListener('click', () => {
        appFeatures.executeNavAction(async () => {
            const depth = appFeatures.routerState.depth;
            if (depth > 0) {
                await appFeatures.safeHistoryBack({
                    routeLevel: appFeatures.routerState.routeLevel,
                    depth: depth - 1
                });
            } else {
                closeGameDetails();
            }
        });
    });

    let isMouseDownOnBackdrop = false;
    elements.modalDetails.addEventListener('mousedown', (e) => {
        isMouseDownOnBackdrop = (e.target === elements.modalDetails);
    });

    elements.modalDetails.addEventListener('click', (e) => {
        if (e.target === elements.modalDetails && isMouseDownOnBackdrop) {
            appFeatures.executeNavAction(async () => {
                const depth = appFeatures.routerState.depth;
                if (depth > 0) {
                    await appFeatures.safeHistoryGo(-depth, {
                        routeLevel: appFeatures.routerState.routeLevel,
                        depth: 0,
                        gameId: null
                    });
                } else {
                    closeGameDetails();
                }
            });
        }
    });
}

function setupDetailsActionHandlers() {
    elements.btnLibraryToggle.addEventListener('click', async () => {
        if (!state.activeGameDetails) return;
        await toggleLibraryMembership(state.activeGameDetails);
    });

    if (elements.btnWishlistToggle) {
        elements.btnWishlistToggle.addEventListener('click', async () => {
            if (!state.activeGameDetails) return;
            await toggleWishlistMembership(state.activeGameDetails);
        });
    }

    if (elements.btnPlayToggle) {
        elements.btnPlayToggle.addEventListener('click', async () => {
            if (!state.activeGameDetails) return;
            await togglePlayStatus(state.activeGameDetails);
        });
    }

    if (elements.btnHideToggle) {
        elements.btnHideToggle.addEventListener('click', async () => {
            if (!state.activeGameDetails) return;
            await toggleHideStatus(state.activeGameDetails);
        });
    }

    elements.btnAddPlaythrough.addEventListener('click', (e) => {
        playthroughEditorGeneration += 1;
        elements.formAddPlaythrough.classList.remove('hidden');
        elements.btnAddPlaythrough.classList.add('hidden');
        const saveButton = elements.formAddPlaythrough.querySelector('button[type="submit"]');
        if (saveButton) saveButton.disabled = false;

        elements.playthroughDate.value = getLocalDateInputValue();
        updatePlaythroughDateDisplay();

        if (e.detail === 0 && elements.playthroughPlatform) {
            elements.playthroughPlatform.focus({ preventScroll: true });
            elements.playthroughPlatform.classList.add('keyboard-focus-visible');
        }
    });
}

function setupDetailsNotesHandlers() {
    if (elements.btnSaveNotes) {
        elements.btnSaveNotes.addEventListener('click', async () => {
            if (!state.activeGameDetails) return;
            await saveGameNotes(state.activeGameDetails.id);
        });
    }

    if (elements.btnCancelNotes) {
        elements.btnCancelNotes.addEventListener('click', () => {
            if (!state.activeGameDetails) return;
            const hasNotes = state.activeGameDetails.notes && state.activeGameDetails.notes.trim().length > 0;
            setNotesMode(hasNotes ? 'view' : 'empty');
        });
    }

    if (elements.btnAddNotes) {
        elements.btnAddNotes.addEventListener('click', () => {
            startEditingNotes('');
        });
    }

    if (elements.btnEditNotes) {
        elements.btnEditNotes.addEventListener('click', () => {
            startEditingNotes(state.activeGameDetails?.notes || '');
        });
    }

    if (elements.detailNotesInput) {
        if (elements.notesCharCounter) {
            elements.detailNotesInput.addEventListener('input', () => {
                const currentLen = elements.detailNotesInput.value.length;
                elements.notesCharCounter.textContent = `${currentLen} / ${NOTES_MAX_LENGTH}`;
            });
        }

        const handleNotesInput = () => {
            const cursor = elements.detailNotesInput.selectionStart;
            const textBefore = elements.detailNotesInput.value.substring(0, cursor);
            const lastWordMatch = textBefore.match(/\S+$/);
            const lastWord = lastWordMatch ? lastWordMatch[0] : '';

            if (lastWord.startsWith('#')) {
                appFeatures.renderHashtagSuggestions('notes');
            } else {
                if (elements.notesSearchSuggestions) {
                    hideSearchSuggestions(elements.notesSearchSuggestions);
                }
            }
        };

        elements.detailNotesInput.addEventListener('input', handleNotesInput);
        elements.detailNotesInput.addEventListener('click', handleNotesInput);
        elements.detailNotesInput.addEventListener('keyup', handleNotesInput);

        elements.detailNotesInput.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && elements.notesSearchSuggestions && !elements.notesSearchSuggestions.classList.contains('hidden')) {
                e.stopPropagation();
                hideSearchSuggestions(elements.notesSearchSuggestions);
                return;
            }

            if (e.key === 'Enter') {
                if (e.isComposing || e.keyCode === 229) return;
                if (!isMobileDevice()) {
                    if (!e.shiftKey) {
                        e.preventDefault();
                        if (state.activeGameDetails) {
                            saveGameNotes(state.activeGameDetails.id);
                        }
                    }
                }
            }
        });
    }
}

function setNotesMode(mode) {
    elements.notesViewMode?.classList.toggle('hidden', mode !== 'view');
    elements.notesEmptyMode?.classList.toggle('hidden', mode !== 'empty');
    elements.notesEditMode?.classList.toggle('hidden', mode !== 'edit');
    elements.notesCharCounter?.classList.toggle('hidden', mode !== 'edit');
}

function startEditingNotes(notes) {
    setNotesMode('edit');
    if (!elements.detailNotesInput) return;

    elements.detailNotesInput.value = notes;
    if (elements.notesCharCounter) {
        elements.notesCharCounter.textContent = `${notes.length} / ${NOTES_MAX_LENGTH}`;
    }
    elements.detailNotesInput.focus();
}

function escapeText(text) {
    const tempDiv = document.createElement('div');
    tempDiv.textContent = text;
    return tempDiv.innerHTML;
}

function trimUrlPunctuation(url) {
    let cleanUrl = url;
    let trailing = '';

    while (cleanUrl.length > 0) {
        const lastChar = cleanUrl.at(-1);
        if (/[.,?!:;]/.test(lastChar)) {
            cleanUrl = cleanUrl.slice(0, -1);
            trailing = lastChar + trailing;
        } else if (lastChar === ')') {
            const openCount = (cleanUrl.match(/\(/g) || []).length;
            const closeCount = (cleanUrl.match(/\)/g) || []).length;
            if (closeCount <= openCount) break;
            cleanUrl = cleanUrl.slice(0, -1);
            trailing = lastChar + trailing;
        } else {
            break;
        }
    }

    return { cleanUrl, trailing };
}

function linkify(text) {
    if (!text) return '';

    const urlRegex = /\b(?:https?:\/\/|www\.)[^\s<>"]+/gi;
    const parts = [];
    let lastIndex = 0;

    for (const match of text.matchAll(urlRegex)) {
        parts.push(escapeText(text.slice(lastIndex, match.index)));
        const { cleanUrl, trailing } = trimUrlPunctuation(match[0]);

        let href = cleanUrl;
        if (cleanUrl.toLowerCase().startsWith('www.')) {
            href = `https://${cleanUrl}`;
        }

        parts.push(
            `<a href="${escapeText(href)}" target="_blank" rel="noopener">` +
            `${escapeText(cleanUrl)}</a>${escapeText(trailing)}`
        );
        lastIndex = match.index + match[0].length;
    }

    parts.push(escapeText(text.slice(lastIndex)));
    return parts.join('');
}

function setupDetailsFocusTrap() {
    document.addEventListener('keydown', (e) => {
        if (elements.modalDetails.classList.contains('hidden') || elements.modalDetails.classList.contains('is-closing')) return;
        if (state.activeDialog) return;

        if (e.key === 'Escape') {
            e.preventDefault();
            if (elements.notesEditMode && !elements.notesEditMode.classList.contains('hidden')) {
                if (elements.btnCancelNotes) {
                    elements.btnCancelNotes.click();
                }
            } else if (elements.formAddPlaythrough && !elements.formAddPlaythrough.classList.contains('hidden')) {
                if (elements.btnCancelPlaythrough) {
                    elements.btnCancelPlaythrough.click();
                }
            } else {
                if (elements.btnCloseDetails) {
                    elements.btnCloseDetails.click();
                }
            }
            return;
        }

        if (e.key === 'Tab') {
            if (e.defaultPrevented) return;

            const focusableElementsString = 'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])';
            const focusableElements = Array.from(elements.modalDetails.querySelectorAll(focusableElementsString))
                .filter(el => {
                    if (el.disabled) return false;
                    const style = window.getComputedStyle(el);
                    if (style.display === 'none' || style.visibility === 'hidden') return false;
                    let parent = el.parentElement;
                    while (parent && parent !== elements.modalDetails) {
                        if (parent.classList.contains('hidden') || window.getComputedStyle(parent).display === 'none') {
                            return false;
                        }
                        parent = parent.parentElement;
                    }
                    return true;
                });

            if (focusableElements.length === 0) {
                e.preventDefault();
                return;
            }

            const firstFocusableElement = focusableElements[0];
            const lastFocusableElement = focusableElements[focusableElements.length - 1];
            const currentIndex = focusableElements.indexOf(document.activeElement);
            const target = currentIndex === -1
                ? (e.shiftKey ? lastFocusableElement : firstFocusableElement)
                : focusableElements[
                    (currentIndex + (e.shiftKey ? -1 : 1) + focusableElements.length) %
                    focusableElements.length
                ];

            target.focus();
            e.preventDefault();
        }
    });
}

function setupDetailsModal() {
    setupDetailModalLifecycleReconciliation();
    setupDetailsCloseHandlers();
    setupDetailsActionHandlers();
    setupDetailsNotesHandlers();
    setupDetailsFocusTrap();
    setupDlcAvailabilitySync();
}

function getLocalDateInputValue(date = new Date()) {
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function updatePlaythroughDateDisplay() {
    if (!elements.playthroughDate || !elements.playthroughDateDisplay) return;

    let label = 'No Date';
    const [year, month, day] = elements.playthroughDate.value.split('-').map(Number);
    if (year && month && day) {
        label = new Date(year, month - 1, day).toLocaleDateString(
            undefined,
            { dateStyle: 'medium' }
        );
    }
    elements.playthroughDateDisplay.textContent = label;
    if (elements.btnPlaythroughNoDate) {
        elements.btnPlaythroughNoDate.classList.toggle(
            'hidden',
            !elements.playthroughDate.value
        );
    }
}

function clearPlaythroughDate() {
    if (!elements.playthroughDate) return;
    elements.playthroughDate.value = '';
    updatePlaythroughDateDisplay();
}

function parsePlaythroughDateInputValue(value) {
    if (!value) return null;
    return Math.floor(new Date(value).getTime() / 1000);
}

function getPlaythroughFinishDateLabel(dateFinished) {
    if (!hasKnownPlaythroughDate(dateFinished)) return 'No Date';
    const dateString = new Date(Number(dateFinished) * 1000).toLocaleDateString(
        undefined,
        { timeZone: 'UTC', dateStyle: 'medium' }
    );
    return `Finished on ${dateString}`;
}

function shouldOpenPlaythroughDatePickerOnClick(
    dateInput,
    navigatorObject = globalThis.navigator
) {
    const userAgent = String(navigatorObject?.userAgent || '');
    return /Firefox\//.test(userAgent) && typeof dateInput?.showPicker === 'function';
}

function isSafariBrowser(navigatorObject = globalThis.navigator) {
    const userAgent = String(navigatorObject?.userAgent || '');
    return /AppleWebKit\//.test(userAgent)
        && /Safari\//.test(userAgent)
        && !/(?:Chrome|Chromium|CriOS|Edg|OPR|FxiOS)\//.test(userAgent);
}

function shouldOpenPlaythroughDatePickerOnPointerDown(
    dateInput,
    navigatorObject = globalThis.navigator
) {
    return isSafariBrowser(navigatorObject)
        && !isIOSDevice(navigatorObject)
        && typeof dateInput?.showPicker === 'function';
}

function isPickerActivationKey(event) {
    return event.key === 'Enter' || event.key === ' ';
}

function openNativePicker(control) {
    if (typeof control?.showPicker === 'function') {
        control.showPicker();
        return;
    }
    control?.click?.();
}

function setupPlaythroughForm() {
    let usesKeyboardFocus = false;

    document.addEventListener('keydown', (event) => {
        if (event.key === 'Tab') usesKeyboardFocus = true;
    }, true);

    document.addEventListener('pointerdown', () => {
        usesKeyboardFocus = false;
        elements.playthroughPlatform?.classList.remove('keyboard-focus-visible');
        elements.playthroughDate?.classList.remove('keyboard-focus-visible');
    }, true);

    if (elements.playthroughPlatform) {
        const usesSafariNativePicker = isSafariBrowser();

        elements.playthroughPlatform.addEventListener('focus', () => {
            elements.playthroughPlatform.classList.toggle(
                'keyboard-focus-visible',
                usesKeyboardFocus
            );
        });

        elements.playthroughPlatform.addEventListener('blur', () => {
            elements.playthroughPlatform.classList.remove('keyboard-focus-visible');
        });

        elements.playthroughPlatform.addEventListener('keydown', (event) => {
            if (usesSafariNativePicker) {
                if (event.key === 'Enter') {
                    // Safari cannot reliably open this native picker from Enter.
                    event.preventDefault();
                }
                return;
            }

            if (!isPickerActivationKey(event)) return;
            event.preventDefault();
            try {
                openNativePicker(elements.playthroughPlatform);
            } catch (err) {
                console.error('Failed to open platform picker:', err);
            }
        });
    }

    if (elements.playthroughDate) {
        let datePickerOpen = false;
        const opensOnPointerDown = shouldOpenPlaythroughDatePickerOnPointerDown(
            elements.playthroughDate
        );
        const markDatePickerClosed = () => {
            datePickerOpen = false;
        };

        updatePlaythroughDateDisplay();
        elements.playthroughDate.addEventListener('input', updatePlaythroughDateDisplay);
        elements.playthroughDate.addEventListener('change', updatePlaythroughDateDisplay);
        elements.playthroughDate.addEventListener('input', markDatePickerClosed);
        elements.playthroughDate.addEventListener('change', markDatePickerClosed);
        elements.playthroughDate.addEventListener('cancel', markDatePickerClosed);
        elements.playthroughDate.addEventListener('change', () => {
            if (opensOnPointerDown) elements.playthroughDate.blur();
        });

        elements.playthroughDate.addEventListener('focus', () => {
            elements.playthroughDate.classList.toggle(
                'keyboard-focus-visible',
                usesKeyboardFocus
            );
        });

        elements.playthroughDate.addEventListener('blur', () => {
            datePickerOpen = false;
            elements.playthroughDate.classList.remove('keyboard-focus-visible');
        });

        elements.playthroughDate.addEventListener('keydown', (event) => {
            if (event.key === 'Tab') {
                event.preventDefault();
                const noDateAction = elements.btnPlaythroughNoDate;
                const destination = event.shiftKey
                    ? elements.playthroughPlatform
                    : (
                        noDateAction && !noDateAction.classList.contains('hidden')
                            ? noDateAction
                            : elements.btnCancelPlaythrough
                    );
                destination?.focus({ preventScroll: true });
                return;
            }

            if (!isPickerActivationKey(event)) return;
            if (datePickerOpen) return;

            event.preventDefault();
            try {
                datePickerOpen = true;
                openNativePicker(elements.playthroughDate);
            } catch (err) {
                datePickerOpen = false;
                console.error('Failed to open finish-date picker:', err);
            }
        });

        elements.playthroughDate.addEventListener('pointerdown', (event) => {
            if (!opensOnPointerDown || !event.isPrimary || event.button !== 0) return;

            event.preventDefault();
            if (datePickerOpen) {
                elements.playthroughDate.blur();
                return;
            }

            try {
                elements.playthroughDate.focus({ preventScroll: true });
                datePickerOpen = true;
                openNativePicker(elements.playthroughDate);
            } catch (err) {
                datePickerOpen = false;
                console.error('Failed to open finish-date picker:', err);
            }
        });

        elements.playthroughDate.addEventListener('click', (event) => {
            if (opensOnPointerDown) {
                event.preventDefault();
                return;
            }
            datePickerOpen = true;
            if (shouldOpenPlaythroughDatePickerOnClick(elements.playthroughDate)) {
                event.preventDefault();
                try {
                    openNativePicker(elements.playthroughDate);
                } catch (err) {
                    datePickerOpen = false;
                    console.error('Failed to open finish-date picker:', err);
                }
            }
        });

        document.addEventListener('pointerdown', (event) => {
            if (
                opensOnPointerDown
                && datePickerOpen
                && event.target !== elements.playthroughDate
            ) {
                elements.playthroughDate.blur();
            }
        }, true);
    }

    elements.btnPlaythroughNoDate?.addEventListener('click', (event) => {
        clearPlaythroughDate();
        if (event.detail === 0) {
            elements.playthroughDate?.focus({ preventScroll: true });
        }
    });

    elements.btnCancelPlaythrough.addEventListener('click', () => {
        playthroughEditorGeneration += 1;
        elements.formAddPlaythrough.classList.add('hidden');
        elements.btnAddPlaythrough.classList.remove('hidden');
    });

    elements.formAddPlaythrough.addEventListener('submit', async e => {
        e.preventDefault();

        const platform = elements.playthroughPlatform.value;
        const dateVal = elements.playthroughDate.value;
        if (!state.activeGameDetails) return;
        if (!platform) {
            elements.playthroughPlatform.reportValidity?.();
            return;
        }

        const timestamp = parsePlaythroughDateInputValue(dateVal);
        const gameId = state.activeGameDetails.id;
        const submissionGeneration = playthroughEditorGeneration;
        const saveButton = e.submitter ||
            elements.formAddPlaythrough.querySelector('button[type="submit"]');
        if (saveButton) saveButton.disabled = true;

        try {
            let playthroughId;
            try {
                playthroughId = await dbManager.addPlaythrough(
                    gameId,
                    timestamp,
                    platform
                );
            } catch {
                // Persistence errors are already surfaced through database-save-error.
                return;
            }

            try {
                localStorage.setItem('last_playthrough_platform', platform);
            } catch {}

            if (playthroughId) {
                appFeatures.trackBackupChange('added_playthroughs', 'add', playthroughId);
                trackEngagementEvent(ENGAGEMENT_EVENTS.PLAYTHROUGH_LOGGED);
            }

            const confirmedPlaythroughId = playthroughId ?? dbManager.getMatchingPlaythrough(
                gameId,
                timestamp,
                platform
            )?.id;
            await dbManager.updateTrackedGame(gameId, { is_playing: 0 });

            const ownsOpenEditor = submissionGeneration === playthroughEditorGeneration &&
                state.activeGameDetails?.id === gameId;
            if (confirmedPlaythroughId && ownsOpenEditor) {
                pendingPlaythroughConfirmationId = String(confirmedPlaythroughId);
            }

            if (ownsOpenEditor) {
                elements.formAddPlaythrough.classList.add('hidden');
                elements.btnAddPlaythrough.classList.remove('hidden');
                await refreshOpenGameDetails(gameId);
            }

            if (state.currentSection === 'library') {
                appFeatures.renderLibraryGrid();
            }
        } finally {
            if (saveButton && submissionGeneration === playthroughEditorGeneration) {
                saveButton.disabled = false;
            }
        }
    });
}

function populatePlatformDropdown() {
    let lastPlatform = null;
    try {
        lastPlatform = localStorage.getItem('last_playthrough_platform');
    } catch {}
    const options = PLAYTHROUGH_PLATFORMS.map(platform => {
        const option = document.createElement('option');
        option.value = platform;
        option.textContent = platform;
        option.selected = platform === lastPlatform;
        return option;
    });
    elements.playthroughPlatform.replaceChildren(...options);
}

async function openGameDetails(gameId, isBack = false) {
    let opening;
    await appFeatures.executeNavAction(() => {
        // Route changes are serialized; metadata loading must not hold up Close.
        opening = openGameDetailsInternal(gameId, isBack).catch(error => {
            console.error('Failed to open game details:', error);
        });
    });
    return opening;
}

async function refreshOpenGameDetails(gameId) {
    return appFeatures.executeNavAction(async () => {
        if (
            appFeatures.routerState.gameId !== gameId ||
            state.activeGameDetails?.id !== gameId
        ) {
            return false;
        }

        await openGameDetailsInternal(gameId, true);
        return true;
    });
}

function appendHeroBadge(text) {
    const badge = document.createElement('span');
    badge.className = 'detail-hero-badge';
    badge.textContent = text;
    elements.detailHeroBadgeContainer.appendChild(badge);
}

function replaceFailedCoverWithPlaceholder(image, className, coverUrl) {
    let replaced = false;
    const replace = () => {
        if (replaced) return;
        replaced = true;
        const placeholder = document.createElement('div');
        placeholder.className = className;
        placeholder.dataset.detailCoverLoadFailed = 'true';

        placeholder.appendChild(createMaterialSymbol('sports_esports', 'placeholder-icon'));

        failedDetailCoverRetries.set(placeholder, {
            image,
            coverUrl,
            attempt: 0,
            retrying: false
        });
        image.replaceWith(placeholder);
    };

    image.addEventListener('error', replace, { once: true });
    if (image.complete && image.naturalWidth === 0) {
        queueMicrotask(() => {
            if (image.complete && image.naturalWidth === 0) replace();
        });
    }
}

function retryFailedDetailCovers(
    root = typeof document === 'undefined' ? null : document
) {
    const placeholders = root?.querySelectorAll?.(
        '[data-detail-cover-load-failed="true"]'
    ) || [];

    Array.from(placeholders).forEach(placeholder => {
        const pending = failedDetailCoverRetries.get(placeholder);
        if (!pending || pending.retrying) return;

        pending.retrying = true;
        const attempt = ++pending.attempt;
        const restore = () => {
            if (pending.attempt !== attempt) return;
            pending.retrying = false;
            if (placeholder.parentElement) placeholder.replaceWith(pending.image);
            failedDetailCoverRetries.delete(placeholder);
        };
        const keepPlaceholder = () => {
            if (pending.attempt === attempt) pending.retrying = false;
        };

        pending.image.addEventListener('load', restore, { once: true });
        pending.image.addEventListener('error', keepPlaceholder, { once: true });
        pending.image.loading = 'eager';
        pending.image.src = pending.coverUrl;

        if (pending.image.complete && pending.image.naturalWidth > 0) {
            queueMicrotask(restore);
        }
    });
}

function canOpenDlcDetails(gameId, {
    isOnline = typeof navigator === 'undefined' || navigator.onLine !== false,
    getTrackedGame = id => dbManager.getTrackedGame(id),
    getCachedDetails = id => getCachedGameDetails(id),
    getPartialDetails = id => getTrackedParentDlcFallback(id),
    discoverSearchResults = state.discoverSearchResults,
    discoverCache = appFeatures.getDiscoverCache?.()
} = {}) {
    const numericId = Number(gameId);
    if (!Number.isSafeInteger(numericId) || numericId <= 0) return false;
    if (isOnline) return true;
    if (
        getTrackedGame(numericId) ||
        getCachedDetails(numericId) ||
        getPartialDetails(numericId)
    ) {
        return true;
    }
    if ((discoverSearchResults || []).some(game => Number(game?.id) === numericId)) return true;

    return ['hits', 'anticipated', 'popular'].some(tab => (
        (discoverCache?.[tab]?.games || [])
            .some(game => Number(game?.id) === numericId)
    ));
}

function syncDlcCardAvailability(card) {
    if (!card) return false;

    const isAvailable = canOpenDlcDetails(card.dataset.id);
    card.setAttribute('aria-disabled', String(!isAvailable));
    return isAvailable;
}

function refreshRenderedDlcAvailability(cards = null) {
    const renderedCards = cards ||
        elements.detailDlcsSlider?.querySelectorAll('.dlc-card') ||
        [];
    Array.from(renderedCards).forEach(syncDlcCardAvailability);
}

function setupDlcAvailabilitySync() {
    if (
        dlcAvailabilitySyncIsSetup ||
        typeof window === 'undefined' ||
        typeof window.addEventListener !== 'function'
    ) {
        return;
    }

    window.addEventListener('online', () => {
        refreshRenderedDlcAvailability();
        retryFailedDetailCovers();
    });
    window.addEventListener('offline', () => refreshRenderedDlcAvailability());
    dlcAvailabilitySyncIsSetup = true;
}

function getGameReleaseText(game) {
    if (isIgdbUnavailableGame(game)) return 'Not available on IGDB';
    if (game.id < 0) return 'Added manually';
    if (!game.first_release_date) return 'TBD';

    return new Date(game.first_release_date * 1000)
        .toLocaleDateString(undefined, { dateStyle: 'medium', timeZone: 'UTC' });
}

function renderGameDetailsOverview(game, trackedSection) {
    const metadataUnavailable = isIgdbUnavailableGame(game);
    const closeBtnIcon = elements.btnCloseDetails.querySelector('.material-symbols-rounded');
    const isNestedDetails = appFeatures.routerState.depth > 1;
    if (closeBtnIcon) {
        closeBtnIcon.textContent = isNestedDetails ? 'arrow_back' : 'close';
    }
    elements.btnCloseDetails.setAttribute(
        'aria-label',
        isNestedDetails ? 'Back to main game' : 'Close game details'
    );

    elements.detailCoverContainer.replaceChildren();
    elements.detailCoverContainer.classList.remove('skeleton-shimmer');
    if (!metadataUnavailable && game.cover_url) {
        const img = document.createElement('img');
        img.className = 'detail-cover-img';
        img.crossOrigin = 'anonymous';
        img.alt = '';
        keepShimmerUntilImageSettles(img, elements.detailCoverContainer);
        replaceFailedCoverWithPlaceholder(
            img,
            'detail-cover-placeholder',
            game.cover_url
        );
        img.src = game.cover_url;
        elements.detailCoverContainer.appendChild(img);
    } else {
        const placeholder = document.createElement('div');
        placeholder.className = 'detail-cover-placeholder';

        placeholder.appendChild(createMaterialSymbol('sports_esports', 'placeholder-icon'));
        elements.detailCoverContainer.appendChild(placeholder);
    }
    elements.detailTitle.textContent = getGameDisplayTitle(game);
    elements.detailSummary.textContent = metadataUnavailable
        ? ''
        : (game.summary || 'No description available.');
    elements.detailAboutSection?.classList.toggle(
        'hidden',
        game.id < 0 || metadataUnavailable
    );

    if (!metadataUnavailable && game.screenshot_url) {
        elements.detailHeroBanner.style.backgroundImage = `url('${game.screenshot_url}')`;
    } else {
        elements.detailHeroBanner.style.backgroundImage = 'none';
    }

    if (elements.detailHeroBadgeContainer) {
        elements.detailHeroBadgeContainer.replaceChildren();
        if (game.is_playing === 1) appendHeroBadge('Playing');
        if (game.is_hidden === 1) appendHeroBadge('Hidden');
        if (trackedSection === 'wishlist') appendHeroBadge('On Wishlist');
    }

    if (elements.detailDeveloper) {
        const devs = metadataUnavailable ? [] : (game.developers || []);
        if (devs.length > 0) {
            elements.detailDeveloper.classList.remove('hidden');
            elements.detailDeveloper.textContent = devs.join(', ');
        } else {
            elements.detailDeveloper.classList.add('hidden');
            elements.detailDeveloper.textContent = '';
        }
    }

    elements.detailRelease.textContent = getGameReleaseText(game);
}

function renderDetailChips(section, container, values, className) {
    if (!section || !container) return;

    container.replaceChildren();
    section.classList.toggle('hidden', values.length === 0);
    if (values.length === 0) return;

    const fragment = document.createDocumentFragment();
    values.forEach(value => {
        const chip = document.createElement('span');
        chip.className = className;
        chip.textContent = value;
        fragment.appendChild(chip);
    });
    container.appendChild(fragment);
}

function renderGameClassificationDetails(game) {
    renderDetailChips(
        elements.detailPlatformsSection,
        elements.detailPlatforms,
        game.platforms || [],
        'platform-chip'
    );
    renderDetailChips(
        elements.detailGenresSection,
        elements.detailGenres,
        game.genres || [],
        'genre-chip'
    );
    renderDetailChips(
        elements.detailThemesSection,
        elements.detailThemes,
        game.themes || [],
        'theme-chip'
    );
    renderDetailChips(
        elements.detailGameModesSection,
        elements.detailGameModes,
        game.game_modes || [],
        'game-mode-chip'
    );
}

function renderGameRatingsAndTrailer(game) {
    if (elements.detailRatingsSection && elements.detailUserRating && elements.detailCriticRating) {
        if (game.user_rating || game.critic_rating) {
            elements.detailRatingsSection.classList.remove('hidden');
            elements.detailUserRating.textContent = game.user_rating ? `${game.user_rating}%` : 'N/A';
            elements.detailCriticRating.textContent = game.critic_rating ? `${game.critic_rating}%` : 'N/A';
        } else {
            elements.detailRatingsSection.classList.add('hidden');
        }
    }

    if (elements.detailTrailerSection && elements.detailTrailerIframe) {
        if (game.trailer_youtube_id) {
            elements.detailTrailerSection.classList.remove('hidden');
            const origin = encodeURIComponent(window.location.origin);
            const embedUrl = `https://www.youtube-nocookie.com/embed/${game.trailer_youtube_id}?origin=${origin}&playsinline=1&rel=0`;
            setTrailerSrc(embedUrl, game.trailer_youtube_id);
        } else {
            elements.detailTrailerSection.classList.add('hidden');
            setTrailerSrc('');
        }
    }
}

function renderGameStoreLinks(game) {
    if (elements.detailLinksSection && elements.detailStoreLinks) {
        if (game.id < 0 || isIgdbUnavailableGame(game)) {
            elements.detailStoreLinks.replaceChildren();
            elements.detailLinksSection.classList.add('hidden');
            return;
        }

        const storeLinks = sortStoreLinks(
            dedupeStoreLinks(
                (game.store_links || []).filter(link => (
                    typeof link?.url === 'string' &&
                    (link.url.startsWith('http://') || link.url.startsWith('https://'))
                ))
            )
        );

        if (game.title) {
            const hltbSearchQuery = game.title
                .replace(/[-:–—()\[\]\s]+/g, ' ')
                .trim();
            storeLinks.push({
                url: `https://howlongtobeat.com/?q=${encodeURIComponent(hltbSearchQuery)}`,
                label: 'HowLongToBeat'
            });
            storeLinks.push({
                url: `https://www.dekudeals.com/search?q=${encodeURIComponent(game.title)}`,
                label: 'Deku Deals',
                showPlatformNotice: true
            });
        }

        if (!storeLinkContainersWithDelegation.has(elements.detailStoreLinks)) {
            elements.detailStoreLinks.addEventListener('click', event => {
                const link = event.target.closest?.('.store-link');
                if (
                    link?.parentElement !== elements.detailStoreLinks ||
                    link.dataset.showPlatformNotice !== 'true' ||
                    hasSeenDekuDealsNotice()
                ) {
                    return;
                }

                event.preventDefault();
                showDekuDealsNotice(link.href);
            });
            storeLinkContainersWithDelegation.add(elements.detailStoreLinks);
        }

        if (storeLinks.length > 0) {
            elements.detailLinksSection.classList.remove('hidden');
            const existingByKey = new Map(
                Array.from(elements.detailStoreLinks.children, link => (
                    [link.dataset.storeLinkKey, link]
                ))
            );
            const occurrencesByUrl = new Map();
            const renderedLinks = new Set();

            storeLinks.forEach((link, index) => {
                const occurrence = occurrencesByUrl.get(link.url) || 0;
                occurrencesByUrl.set(link.url, occurrence + 1);
                const key = `${encodeURIComponent(link.url)}:${occurrence}`;
                const a = existingByKey.get(key) || document.createElement('a');
                a.href = link.url;
                a.target = '_blank';
                a.rel = 'noopener';
                a.className = 'store-link';
                a.dataset.storeLinkKey = key;
                a.dataset.showPlatformNotice = String(Boolean(link.showPlatformNotice));
                a.textContent = link.label;
                renderedLinks.add(a);

                const currentLink = elements.detailStoreLinks.children[index] || null;
                if (currentLink !== a) {
                    elements.detailStoreLinks.insertBefore(a, currentLink);
                }
            });

            Array.from(elements.detailStoreLinks.children).forEach(link => {
                if (!renderedLinks.has(link)) link.remove();
            });
        } else {
            elements.detailStoreLinks.replaceChildren();
            elements.detailLinksSection.classList.add('hidden');
        }
    }
}

function renderGameDlcs(game, { preserveState = false } = {}) {
    if (elements.detailDlcsSection && elements.detailDlcsSlider) {
        const dlcs = game.dlcs || [];
        const previousScrollLeft = preserveState
            ? elements.detailDlcsSlider.scrollLeft
            : 0;
        const focusedCard = preserveState
            ? document.activeElement?.closest?.('.dlc-card')
            : null;
        const focusedDlcId = focusedCard?.parentElement === elements.detailDlcsSlider
            ? focusedCard.dataset.id
            : null;
        if (elements.detailDlcsSlider.children.length > 0) {
            suppressDlcCardHoverUntilPointerMoves(elements.detailDlcsSlider);
        }
        elements.detailDlcsSlider.replaceChildren();
        if (dlcs.length > 0) {
            elements.detailDlcsSection.classList.remove('hidden');
            dlcs.forEach(d => {
                const card = document.createElement('div');
                card.className = 'dlc-card';
                card.dataset.id = d.id;
                card.setAttribute('tabindex', '0');
                card.setAttribute('role', 'button');
                card.setAttribute('aria-label', d.title || 'DLC card');
                syncDlcCardAvailability(card);
                card.addEventListener('contextmenu', (e) => {
                    e.preventDefault();
                });
                card.addEventListener('keydown', (e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        card.click();
                    }
                });

                const coverFrame = document.createElement('div');
                coverFrame.className = 'dlc-cover-frame';

                if (d.cover_url) {
                    const img = document.createElement('img');
                    img.className = 'dlc-cover';
                    img.crossOrigin = 'anonymous';
                    img.alt = '';
                    img.draggable = false;
                    replaceFailedCoverWithPlaceholder(
                        img,
                        'dlc-cover dlc-cover-placeholder',
                        d.cover_url
                    );
                    img.src = d.cover_url;
                    coverFrame.appendChild(img);
                } else {
                    const placeholder = document.createElement('div');
                    placeholder.className = 'dlc-cover dlc-cover-placeholder';

                    placeholder.appendChild(
                        createMaterialSymbol('sports_esports', 'placeholder-icon')
                    );
                    coverFrame.appendChild(placeholder);
                }
                card.appendChild(coverFrame);

                const titleDiv = document.createElement('div');
                titleDiv.className = 'dlc-title';
                titleDiv.textContent = d.title || '';
                card.appendChild(titleDiv);

                const releaseDiv = document.createElement('div');
                releaseDiv.className = 'dlc-release';
                releaseDiv.textContent = d.first_release_date
                    ? new Date(d.first_release_date * 1000).toLocaleDateString(undefined, { year: 'numeric', timeZone: 'UTC' })
                    : 'TBD';
                card.appendChild(releaseDiv);

                card.addEventListener('click', () => {
                    const dlcId = parseInt(card.dataset.id, 10);
                    if (!dlcId) return;
                    if (!syncDlcCardAvailability(card)) return;

                    openGameDetails(dlcId);
                });

                appFeatures.prepareBannerPreload?.(card, null, d.screenshot_url);
                elements.detailDlcsSlider.appendChild(card);
            });
        } else {
            elements.detailDlcsSection.classList.add('hidden');
        }
        elements.detailDlcsSlider.scrollLeft = previousScrollLeft;
        if (focusedDlcId !== null) {
            Array.from(elements.detailDlcsSlider.children).find(card => (
                card.dataset.id === focusedDlcId
            ))?.focus({ preventScroll: true });
        }
    }
}

function configureActionButton(button, {
    className,
    icon,
    label = null,
    title = '',
    visible = true
}) {
    if (!button) return;

    button.className = className;
    button.title = title;
    button.disabled = !visible;
    button.tabIndex = visible ? 0 : -1;
    if (title) {
        button.setAttribute('aria-label', title);
    } else {
        button.removeAttribute('aria-label');
    }
    button.classList.toggle('hidden', !visible);

    button.replaceChildren(createMaterialSymbol(icon));

    if (label) {
        const labelElement = document.createElement('span');
        labelElement.textContent = label;
        button.appendChild(labelElement);
    }
}

function renderGameTrackingActions(game, gameId, trackedSection) {
    const inLibrary = trackedSection === 'library';
    const onWishlist = trackedSection === 'wishlist';

    configureActionButton(elements.btnLibraryToggle, {
        className: inLibrary ? 'btn btn-secondary w-100' : 'btn btn-primary',
        icon: inLibrary ? 'do_not_disturb_on' : 'add_circle',
        label: inLibrary ? 'Remove from Library' : 'Add to Library'
    });
    configureActionButton(elements.btnWishlistToggle, {
        className: 'btn btn-secondary',
        icon: onWishlist ? 'bookmark_remove' : 'bookmark_add',
        title: onWishlist ? 'Remove from Wishlist' : 'Add to Wishlist',
        visible: !inLibrary
    });

    elements.libraryOptionsSection?.classList.toggle('hidden', !inLibrary);
    elements.playthroughsSection.classList.toggle('hidden', !inLibrary);
    if (!inLibrary) return;

    const isHidden = game.is_hidden === 1;
    const isPlaying = game.is_playing === 1;
    configureActionButton(elements.btnPlayToggle, {
        className: elements.btnPlayToggle?.className || 'icon-btn',
        icon: isPlaying ? 'stop' : 'play_arrow',
        title: isPlaying ? 'Stop Playing' : 'Start Playing',
        visible: !isHidden
    });
    configureActionButton(elements.btnHideToggle, {
        className: elements.btnHideToggle?.className || 'icon-btn',
        icon: isHidden ? 'visibility' : 'visibility_off',
        title: isHidden ? 'Unhide Game' : 'Hide Game'
    });
    renderPlaythroughs(gameId);
}

function renderGameNotes(game, trackedSection, { preserveEditor = false } = {}) {
    if (!elements.detailNotesSection) return;

    const isTracked = trackedSection === 'library' || trackedSection === 'wishlist';
    elements.detailNotesSection.classList.toggle('hidden', !isTracked);
    if (!isTracked) {
        setNotesMode('empty');
        return;
    }
    if (preserveEditor) return;

    const hasNotes = Boolean(game.notes?.trim());
    if (hasNotes && elements.notesDisplayText) {
        elements.notesDisplayText.innerHTML = linkify(game.notes);
    }
    setNotesMode(hasNotes ? 'view' : 'empty');
}

function renderPlaythroughEditor(trackedSection, { preserveEditor = false } = {}) {
    const canPreserveEditor = preserveEditor && trackedSection === 'library';
    if (canPreserveEditor) return;

    playthroughEditorGeneration += 1;
    elements.formAddPlaythrough?.classList.add('hidden');
    elements.btnAddPlaythrough?.classList.remove('hidden');
}

function retryPartialDlcAfterReconnect(gameId) {
    if (
        pendingPartialDlcReconnects.has(gameId) ||
        typeof window === 'undefined' ||
        typeof window.addEventListener !== 'function'
    ) {
        return;
    }

    const retry = () => {
        pendingPartialDlcReconnects.delete(gameId);
        if (
            state.activeGameDetails?.id === gameId &&
            isPartialDlcFallback(state.activeGameDetails)
        ) {
            hydratePartialDlcDetails(gameId);
        }
    };

    pendingPartialDlcReconnects.set(gameId, retry);
    window.addEventListener('online', retry, { once: true });
}

async function hydratePartialDlcDetails(gameId) {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        retryPartialDlcAfterReconnect(gameId);
        return;
    }

    try {
        const fullGame = await fetchGameDetails(gameId);
        if (
            !fullGame ||
            appFeatures.routerState.gameId !== gameId ||
            state.activeGameDetails?.id !== gameId ||
            !isPartialDlcFallback(state.activeGameDetails)
        ) {
            return;
        }

        await openGameDetailsInternal(gameId, true);
    } catch {
        retryPartialDlcAfterReconnect(gameId);
    }
}

async function openGameDetailsInternal(gameId, isBack = false) {
    if (isBack && appFeatures.routerState.gameId !== gameId) return;

    let game = null;
    const isRefresh = state.activeGameDetails && state.activeGameDetails.id === gameId;
    const preserveNotesEditor = Boolean(
        isRefresh &&
        elements.detailNotesSection &&
        !elements.detailNotesSection.classList.contains('hidden') &&
        elements.notesEditMode &&
        !elements.notesEditMode.classList.contains('hidden')
    );
    const preservePlaythroughEditor = Boolean(
        isRefresh &&
        elements.formAddPlaythrough &&
        !elements.formAddPlaythrough.classList.contains('hidden')
    );

    if (!isBack) {
        const currentDepth = appFeatures.routerState.depth;

        if (appFeatures.routerState.gameId === gameId && !isRefresh) {
            return;
        }

        const newDepth = currentDepth + (isRefresh ? 0 : 1);

        if (!isRefresh) {
            const tab = state.currentTab[state.currentSection] || null;
            const newState = {
                section: state.currentSection,
                tab,
                gameId,
                depth: newDepth,
                routeLevel: appFeatures.routerState.routeLevel
            };
            appFeatures.pushRouterState(newState);
        }
    }

    const loadGeneration = ++detailLoadGeneration;
    const stillOwnsDetails = () => (
        loadGeneration === detailLoadGeneration &&
        appFeatures.routerState.gameId === gameId
    );
    const localGame = dbManager.getTrackedGame(gameId);
    if (localGame) {
        game = normalizeGameProperties(localGame);
    } else {
        let cachedGame = null;
        const cache = appFeatures.getDiscoverCache();
        if (cache) {
            for (const t of ['hits', 'anticipated', 'popular']) {
                if (cache[t] && cache[t].games) {
                    cachedGame = cache[t].games.find(g => g.id === gameId);
                    if (cachedGame) break;
                }
            }
        }
        game = state.discoverSearchResults.find(g => g.id === gameId) || cachedGame;

        if (!game) {
            game = getCachedGameDetails(gameId);
        }

        if (!game && state.activeGameDetails && state.activeGameDetails.id === gameId) {
            game = state.activeGameDetails;
        }

        if (!game) {
            game = getTrackedParentDlcFallback(gameId);
        }
    }

    showGameDetailsModal();
    if (elements.detailScrollableContent && !isRefresh) {
        elements.detailScrollableContent.scrollTop = 0;
    }

    if (!game) {
        state.activeGameDetails = null;
        elements.detailNotesSection?.classList.add('hidden');
        elements.detailAboutSection?.classList.remove('hidden');
        elements.detailTitle.textContent = 'Loading...';
        const coverSkeleton = document.createElement('div');
        coverSkeleton.className = 'skeleton-shimmer detail-cover-skeleton';
        elements.detailCoverContainer.replaceChildren(coverSkeleton);
        elements.detailSummary.textContent = 'Fetching details from IGDB...';
        elements.detailHeroBanner.style.backgroundImage = 'none';
        elements.detailHeroBadgeContainer?.replaceChildren();
        elements.detailRelease.textContent = '';
        if (elements.detailDeveloper) elements.detailDeveloper.classList.add('hidden');
        if (elements.detailPlatformsSection) elements.detailPlatformsSection.classList.add('hidden');
        if (elements.detailGenresSection) elements.detailGenresSection.classList.add('hidden');
        if (elements.detailThemesSection) elements.detailThemesSection.classList.add('hidden');
        if (elements.detailGameModesSection) elements.detailGameModesSection.classList.add('hidden');
        if (elements.detailRatingsSection) elements.detailRatingsSection.classList.add('hidden');
        if (elements.detailTrailerSection) elements.detailTrailerSection.classList.add('hidden');
        if (elements.detailLinksSection) elements.detailLinksSection.classList.add('hidden');
        if (elements.detailDlcsSection) elements.detailDlcsSection.classList.add('hidden');
        elements.btnLibraryToggle.classList.add('hidden');
        if (elements.btnWishlistToggle) elements.btnWishlistToggle.classList.add('hidden');
        if (elements.libraryOptionsSection) elements.libraryOptionsSection.classList.add('hidden');
        elements.playthroughsSection.classList.add('hidden');

        try {
            game = await fetchGameDetails(gameId);
            if (!stillOwnsDetails()) return;
            if (!game) {
                elements.detailTitle.textContent = 'Error';
                elements.detailSummary.textContent = "Couldn't retrieve game details from IGDB. Check your internet connection.";
                return;
            }
        } catch (e) {
            if (!stillOwnsDetails()) return;
            console.error('Failed to fetch game details:', e);
            elements.detailTitle.textContent = 'Error';
            elements.detailSummary.textContent = getGameServiceErrorMessage(e, 'details');
            return;
        }
    }

    state.activeGameDetails = game;

    const dbGame = dbManager.getTrackedGame(gameId);
    const trackedSection = dbGame?.section || null;

    renderGameDetailsOverview(game, trackedSection);
    renderGameClassificationDetails(game);
    renderGameRatingsAndTrailer(game);
    renderGameStoreLinks(game);
    renderGameDlcs(game, { preserveState: isRefresh });
    renderGameTrackingActions(game, gameId, trackedSection);
    renderGameNotes(game, trackedSection, { preserveEditor: preserveNotesEditor });
    renderPlaythroughEditor(trackedSection, { preserveEditor: preservePlaythroughEditor });

    showGameDetailsModal();

    if (elements.detailScrollableContent && !isRefresh) {
        elements.detailScrollableContent.scrollTop = 0;
    }

    prefetchDlcDetails(game.dlcs || []);

    if (isPartialDlcFallback(game)) {
        hydratePartialDlcDetails(gameId);
    }
}

function getPlaythroughListState(listElement) {
    let listState = playthroughListStates.get(listElement);
    if (listState) return listState;

    listState = { gameId: null };
    listElement.addEventListener('click', async event => {
        const deleteButton = event.target.closest?.('.playthrough-delete-btn');
        const item = deleteButton?.closest?.('.playthrough-item');
        if (!deleteButton || item?.parentElement !== listElement) return;

        event.stopPropagation();
        const playthroughId = Number(item.dataset.playthroughId);
        const gameId = listState.gameId;
        if (!Number.isSafeInteger(playthroughId) || !Number.isSafeInteger(gameId)) return;

        if (await customConfirm('The playthrough will be deleted.', {
            title: 'Delete Playthrough?',
            icon: 'delete',
            type: 'warning',
            confirmText: 'Delete',
            cancelText: 'Cancel'
        })) {
            await dbManager.deletePlaythrough(playthroughId);
            appFeatures.trackBackupChange('added_playthroughs', 'remove', playthroughId);
            await refreshOpenGameDetails(gameId);
            if (state.currentSection === 'library') {
                appFeatures.renderLibraryGrid();
            }
        }
    });
    playthroughListStates.set(listElement, listState);
    return listState;
}

function createPlaythroughItem() {
    const item = document.createElement('li');
    const info = document.createElement('div');
    const platform = document.createElement('div');
    platform.className = 'playthrough-platform';
    const date = document.createElement('div');
    date.className = 'playthrough-date';
    info.appendChild(platform);
    info.appendChild(date);

    const deleteButton = document.createElement('button');
    deleteButton.type = 'button';
    deleteButton.className = 'icon-btn playthrough-delete-btn';
    deleteButton.setAttribute('aria-label', 'Delete playthrough');
    deleteButton.appendChild(createMaterialSymbol('delete'));

    item.appendChild(info);
    item.appendChild(deleteButton);
    playthroughItemParts.set(item, { platform, date, deleteButton });
    return item;
}

function restartPlaythroughConfirmationAnimation(
    item,
    reduceMotion = prefersReducedMotion()
) {
    item?.classList.remove('playthrough-item-confirmed');
    if (!item || reduceMotion) return;

    void item.offsetWidth;
    item.classList.add('playthrough-item-confirmed');
}

function renderPlaythroughs(gameId) {
    const list = dbManager.getPlaythroughsForGame(gameId);
    const listState = getPlaythroughListState(elements.playthroughsList);
    listState.gameId = Number(gameId);

    const focusedDeleteButton = document.activeElement?.closest?.('.playthrough-delete-btn');
    const focusedItem = focusedDeleteButton?.closest?.('.playthrough-item');
    const focusedPlaythroughId = focusedItem?.parentElement === elements.playthroughsList
        ? focusedItem.dataset.playthroughId
        : null;
    const existingById = new Map(
        Array.from(elements.playthroughsList.children, item => (
            [item.dataset.playthroughId, item]
        ))
    );
    const renderedItems = new Set();
    let renderedConfirmation = false;

    list.forEach((playthrough, index) => {
        const key = String(playthrough.id);
        const item = existingById.get(key) || createPlaythroughItem();
        const parts = playthroughItemParts.get(item);
        const isConfirmed = key === pendingPlaythroughConfirmationId;

        item.dataset.playthroughId = key;
        item.className = 'playthrough-item';
        if (isConfirmed) restartPlaythroughConfirmationAnimation(item);
        parts.platform.textContent = playthrough.platform || '';
        parts.date.textContent = getPlaythroughFinishDateLabel(playthrough.date_finished);
        renderedItems.add(item);
        if (isConfirmed) renderedConfirmation = true;

        const currentItem = elements.playthroughsList.children[index] || null;
        if (currentItem !== item) {
            elements.playthroughsList.insertBefore(item, currentItem);
        }
    });

    Array.from(elements.playthroughsList.children).forEach(item => {
        if (!renderedItems.has(item)) item.remove();
    });

    elements.playthroughsList.classList.toggle('hidden', list.length === 0);
    if (
        focusedPlaythroughId &&
        !list.some(playthrough => String(playthrough.id) === focusedPlaythroughId)
    ) {
        elements.btnAddPlaythrough?.focus();
    }
    if (renderedConfirmation) pendingPlaythroughConfirmationId = null;
}

async function saveGameNotes(gameId) {
    const notesText = elements.detailNotesInput.value.trim();
    const previousNotesText = String(dbManager.getTrackedGame(gameId)?.notes || '').trim();
    try {
        const didUpdate = await dbManager.updateTrackedGame(
            gameId,
            { notes: notesText ? notesText : null }
        );
        if (!didUpdate) throw new Error(`Unknown game ID: ${gameId}`);

        if (!previousNotesText && notesText) {
            trackEngagementEvent(ENGAGEMENT_EVENTS.NOTE_ADDED);
        }

        if (state.activeGameDetails && state.activeGameDetails.id === gameId) {
            state.activeGameDetails.notes = notesText ? notesText : null;
        }

        // A save can finish after navigation or after the user starts a new draft.
        if (
            state.activeGameDetails?.id !== gameId ||
            elements.detailNotesInput.value.trim() !== notesText
        ) return;

        if (notesText) {
            if (elements.notesDisplayText) elements.notesDisplayText.innerHTML = linkify(notesText);
        }
        setNotesMode(notesText ? 'view' : 'empty');
    } catch (e) {
        console.error('Failed to save note:', e);
        await customAlert("Couldn't save note. Try again.", {
            title: 'Save Failed',
            icon: 'error',
            type: 'error'
        });
    }
}

function refreshCurrentGameGrid() {
    if (state.currentSection === 'library') {
        appFeatures.renderLibraryGrid();
        return;
    }
    if (state.currentSection === 'wishlist') {
        appFeatures.renderWishlistGrid();
        return;
    }
    if (state.currentSection !== 'discover') return;

    if (state.discoverSearchQuery) {
        appFeatures.renderDiscoverGrid(state.discoverSearchResults);
        return;
    }

    const cache = appFeatures.getDiscoverCache();
    const games = cache?.[state.currentTab.discover]?.games;
    if (games) appFeatures.renderDiscoverGrid(games);
}

async function toggleLibraryMembership(game) {
    const dbGame = dbManager.getTrackedGame(game.id);
    const trackedSection = dbGame?.section || null;

    if (trackedSection === 'library') {
        if (await customConfirm(
            `"${getGameDisplayTitle(game)}" will be removed from your library. ` +
                'This will also delete any associated playthroughs and notes.',
            {
                title: 'Remove from Library?',
                icon: 'do_not_disturb_on',
                type: 'warning',
                confirmText: 'Remove',
                cancelText: 'Cancel'
            }
        )) {
            let deletedPlaythroughIds;
            try {
                deletedPlaythroughIds = await dbManager.deleteTrackedGame(game.id);
            } catch {
                return;
            }
            deletedPlaythroughIds.forEach(id => {
                appFeatures.trackBackupChange('added_playthroughs', 'remove', id);
            });
            appFeatures.syncTrackedMediaCache?.();
            appFeatures.trackBackupChange('added_games', 'remove', game.id);
            await refreshOpenGameDetails(game.id);
        }
    } else {
        await saveTrackedGameToDb(game, 'library');
        await refreshOpenGameDetails(game.id);
    }

    refreshCurrentGameGrid();
}

async function toggleWishlistMembership(game) {
    const dbGame = dbManager.getTrackedGame(game.id);
    const trackedSection = dbGame?.section || null;

    if (trackedSection === 'wishlist') {
        if (await customConfirm(
            `"${getGameDisplayTitle(game)}" will be removed from your wishlist. ` +
                'This will also delete any associated notes.',
            {
                title: 'Remove from Wishlist?',
                icon: 'bookmark_remove',
                type: 'warning',
                confirmText: 'Remove',
                cancelText: 'Cancel'
            }
        )) {
            try {
                await dbManager.deleteTrackedGame(game.id);
            } catch {
                return;
            }
            appFeatures.syncTrackedMediaCache?.();
            appFeatures.trackBackupChange('added_games', 'remove', game.id);
            await refreshOpenGameDetails(game.id);
        }
    } else if (!trackedSection) {
        await saveTrackedGameToDb(game, 'wishlist');
        await refreshOpenGameDetails(game.id);
    }

    refreshCurrentGameGrid();
}

async function togglePlayStatus(game) {
    const dbGame = dbManager.getTrackedGame(game.id);
    if (!dbGame) return;

    const currentlyPlaying = dbGame.is_playing === 1;
    const nextPlaying = currentlyPlaying ? 0 : 1;

    await dbManager.updateTrackedGame(game.id, { is_playing: nextPlaying });

    await refreshOpenGameDetails(game.id);

    if (state.currentSection === 'library') appFeatures.renderLibraryGrid();
}

async function toggleHideStatus(game) {
    const dbGame = dbManager.getTrackedGame(game.id);
    if (!dbGame) return;

    const currentlyHidden = dbGame.is_hidden === 1;
    const nextHidden = currentlyHidden ? 0 : 1;

    if (nextHidden === 1) {
        await dbManager.updateTrackedGame(game.id, { is_hidden: 1, is_playing: 0 });
    } else {
        await dbManager.updateTrackedGame(game.id, { is_hidden: 0 });
    }

    await refreshOpenGameDetails(game.id);

    if (state.currentSection === 'library') appFeatures.renderLibraryGrid();
}

export {
    canOpenDlcDetails,
    clearPlaythroughDate,
    closeGameDetails,
    configureActionButton,
    getGameReleaseText,
    getLocalDateInputValue,
    getPlaythroughFinishDateLabel,
    isPickerActivationKey,
    openNativePicker,
    parsePlaythroughDateInputValue,
    populatePlatformDropdown,
    retryFailedDetailCovers,
    refreshRenderedDlcAvailability,
    reconcileGameDetailsModal,
    restartDetailModalOpeningAnimation,
    shouldOpenPlaythroughDatePickerOnClick,
    shouldOpenPlaythroughDatePickerOnPointerDown,
    setupDetailModalLifecycleReconciliation,
    setupDetailsModal,
    setupPlaythroughForm,
    updatePlaythroughDateDisplay,
    getTrackedParentDlcFallback,
    renderGameDlcs,
    renderPlaythroughEditor,
    renderGameNotes,
    saveGameNotes,
    renderGameStoreLinks,
    linkify,
    renderPlaythroughs,
    restartPlaythroughConfirmationAnimation,
    setTrailerSrc,
    openGameDetails,
    refreshOpenGameDetails
};
