import { dbManager, getGameDisplayTitle } from './database.js';
import {
    appFeatures,
    debounce,
    elements,
    hideSearchSuggestions,
    isMobileDevice,
    normalizePlatformName,
    NOTES_MAX_LENGTH,
    parseJsonArray,
    resetSearchSuggestionScroll,
    scrollScreenContentToTop,
    state
} from './core.js';

const HASHTAG_REGEX = /#([\p{L}\p{N}\p{M}\p{Pc}\p{Pd}\p{Extended_Pictographic}\p{Emoji_Modifier}\p{Regional_Indicator}\u200D\/%+&]+)/gu;
const MOBILE_KEYBOARD_HEIGHT_THRESHOLD = 150;
const hashtagSuggestionContainerStates = new WeakMap();

function setupMobileSearchKeyboardDismissal({
    viewport = window.visualViewport,
    documentObject = document,
    keyboardHeightThreshold = MOBILE_KEYBOARD_HEIGHT_THRESHOLD,
    mobileDevice = isMobileDevice()
} = {}) {
    if (
        !mobileDevice ||
        !viewport?.addEventListener ||
        !Number.isFinite(viewport.height)
    ) {
        return () => {};
    }

    let focusedSearchInput = null;
    let expandedViewportHeight = viewport.height;
    let smallestViewportHeight = viewport.height;
    let viewportWidth = Number.isFinite(viewport.width) ? viewport.width : null;
    let keyboardWasOpen = false;

    const handleFocusIn = (event) => {
        if (!event.target?.matches?.('input[type="search"]')) return;

        focusedSearchInput = event.target;
        expandedViewportHeight = Math.max(expandedViewportHeight, viewport.height);
        smallestViewportHeight = viewport.height;
        viewportWidth = Number.isFinite(viewport.width) ? viewport.width : null;
        keyboardWasOpen = expandedViewportHeight - viewport.height >= keyboardHeightThreshold;
    };

    const handleFocusOut = (event) => {
        if (event.target !== focusedSearchInput) return;
        focusedSearchInput = null;
        keyboardWasOpen = false;
    };

    const handleViewportResize = () => {
        const currentHeight = viewport.height;
        if (!Number.isFinite(currentHeight)) return;
        const currentWidth = Number.isFinite(viewport.width) ? viewport.width : null;

        if (!focusedSearchInput || documentObject.activeElement !== focusedSearchInput) {
            focusedSearchInput = null;
            keyboardWasOpen = false;
            expandedViewportHeight = currentHeight;
            smallestViewportHeight = currentHeight;
            viewportWidth = currentWidth;
            return;
        }

        if (
            viewportWidth !== null &&
            currentWidth !== null &&
            currentWidth !== viewportWidth
        ) {
            viewportWidth = currentWidth;
            expandedViewportHeight = currentHeight;
            smallestViewportHeight = currentHeight;
            return;
        }
        viewportWidth = currentWidth;

        if (!keyboardWasOpen && currentHeight > expandedViewportHeight) {
            expandedViewportHeight = currentHeight;
            smallestViewportHeight = currentHeight;
        } else {
            smallestViewportHeight = Math.min(smallestViewportHeight, currentHeight);
        }

        if (expandedViewportHeight - currentHeight >= keyboardHeightThreshold) {
            keyboardWasOpen = true;
        }

        const recoveredHeight = currentHeight - smallestViewportHeight;
        const remainingHeightLoss = expandedViewportHeight - currentHeight;
        if (
            keyboardWasOpen &&
            recoveredHeight >= keyboardHeightThreshold &&
            remainingHeightLoss < keyboardHeightThreshold
        ) {
            keyboardWasOpen = false;
            focusedSearchInput.blur();
        }
    };

    documentObject.addEventListener('focusin', handleFocusIn);
    documentObject.addEventListener('focusout', handleFocusOut);
    viewport.addEventListener('resize', handleViewportResize);

    return () => {
        documentObject.removeEventListener('focusin', handleFocusIn);
        documentObject.removeEventListener('focusout', handleFocusOut);
        viewport.removeEventListener('resize', handleViewportResize);
    };
}

function getSearchConfig(section) {
    if (section === 'notes') {
        return {
            input: elements.detailNotesInput,
            suggestions: elements.notesSearchSuggestions
        };
    }

    const isLibrary = section === 'library';
    return {
        input: isLibrary ? elements.librarySearchInput : elements.wishlistSearchInput,
        clearButton: isLibrary ? elements.librarySearchClearBtn : elements.wishlistSearchClearBtn,
        suggestions: isLibrary ? elements.librarySearchSuggestions : elements.wishlistSearchSuggestions,
        toggleButton: isLibrary ? elements.librarySearchToggleBtn : elements.wishlistSearchToggleBtn,
        container: isLibrary ? elements.librarySearchBarContainer : elements.wishlistSearchBarContainer,
        showLabel: isLibrary ? 'Show library search' : 'Show wishlist search',
        hideLabel: isLibrary ? 'Hide library search' : 'Hide wishlist search',
        queryKey: isLibrary ? 'librarySearchQuery' : 'wishlistSearchQuery',
        render: () => (
            isLibrary
                ? appFeatures.renderLibraryGrid()
                : appFeatures.renderWishlistGrid()
        )
    };
}

function clearLocalSearch(config, settle = false) {
    config.input.value = '';
    state[config.queryKey] = '';
    config.clearButton?.classList.add('hidden');
    hideSearchSuggestions(config.suggestions);
    config.render();
    scrollScreenContentToTop({ settle });
}

function isWithinSuggestionFocusBoundary(config, target) {
    if (!target) return false;
    return target === config.input ||
        Boolean(config.container?.contains(target)) ||
        Boolean(config.suggestions?.contains(target));
}

function setupSuggestionFocusExit(config) {
    const focusBoundary = config.container ?? config.suggestions;
    focusBoundary?.addEventListener('focusout', event => {
        if (isWithinSuggestionFocusBoundary(config, event.relatedTarget)) return;
        hideSearchSuggestions(config.suggestions);
    });
}

function setupLocalSearchSection(section) {
    const config = getSearchConfig(section);
    if (!config.input) return;

    const renderSearch = debounce(() => {
        config.render();
        renderHashtagSuggestions(section);
        scrollScreenContentToTop();
    }, 150);
    if (config.suggestions) {
        getHashtagSuggestionContainerState(config.suggestions).cancelPendingRender =
            renderSearch.cancel;
    }

    config.input.addEventListener('input', (e) => {
        const value = e.target.value;
        state[config.queryKey] = value;
        config.clearButton?.classList.toggle('hidden', !value.trim());
        renderSearch();
    });

    config.input.addEventListener('focus', () => {
        renderHashtagSuggestions(section);
    });

    config.input.addEventListener('blur', (event) => {
        if (isWithinSuggestionFocusBoundary(config, event.relatedTarget)) return;
        hideSearchSuggestions(config.suggestions);
    });
    setupSuggestionFocusExit(config);

    config.input.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter') return;
        e.preventDefault();
        config.input.blur();
        hideSearchSuggestions(config.suggestions);
    });

    config.clearButton?.addEventListener('click', () => {
        renderSearch.cancel();
        clearLocalSearch(config);
    });

    if (config.toggleButton && config.container) {
        config.toggleButton.addEventListener('click', (e) => {
            e.stopPropagation();
            const wasVisible = config.container.classList.contains('mobile-visible');
            config.container.classList.toggle('mobile-visible');
            const icon = config.toggleButton.querySelector('.material-symbols-rounded');

            if (!wasVisible) {
                if (icon) icon.textContent = 'search_off';
                config.toggleButton.setAttribute('aria-label', config.hideLabel);
                config.input.focus();
                renderHashtagSuggestions(section);
                return;
            }

            if (icon) icon.textContent = 'search';
            config.toggleButton.setAttribute('aria-label', config.showLabel);
            config.input.blur();
            renderSearch.cancel();
            clearLocalSearch(config, true);
        });
    }
}

function setupLocalSearch() {
    ['library', 'wishlist'].forEach(setupLocalSearchSection);

    const notesConfig = getSearchConfig('notes');
    notesConfig.input?.addEventListener('blur', (event) => {
        if (isWithinSuggestionFocusBoundary(notesConfig, event.relatedTarget)) return;
        hideSearchSuggestions(notesConfig.suggestions);
    });
    setupSuggestionFocusExit(notesConfig);

    document.addEventListener('click', (e) => {
        ['library', 'wishlist'].forEach(section => {
            const config = getSearchConfig(section);
            if (!config.suggestions || config.suggestions.classList.contains('hidden')) return;

            const clickedSearch = config.container?.contains(e.target) ||
                config.suggestions.contains(e.target);
            if (!clickedSearch) hideSearchSuggestions(config.suggestions);
        });

        const notesConfig = getSearchConfig('notes');
        if (
            notesConfig.suggestions &&
            !notesConfig.suggestions.classList.contains('hidden') &&
            !notesConfig.input?.contains(e.target) &&
            !notesConfig.suggestions.contains(e.target)
        ) {
            hideSearchSuggestions(notesConfig.suggestions);
        }
    });
}

function extractHashtagsForSection(section) {
    const rows = dbManager.getNotes(
        section === 'library' || section === 'wishlist' ? section : null
    );

    const tagCounts = {};
    let gamesWithNoTagsCount = 0;

    rows.forEach(row => {
        let hasOtherTags = false;

        if (row.notes) {
            const matches = [...row.notes.matchAll(HASHTAG_REGEX)].map(m => m[0].toLowerCase());
            const noteTags = new Set(matches);

            noteTags.forEach(tag => {
                if (tag !== '#untagged') {
                    hasOtherTags = true;
                    tagCounts[tag] = (tagCounts[tag] || 0) + 1;
                }
            });
        }

        if (!hasOtherTags) {
            gamesWithNoTagsCount++;
        }
    });

    const sortedTags = Object.entries(tagCounts)
        .map(([tag, count]) => ({ tag, count }))
        .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));

    const hasExistingTags = sortedTags.length > 0;

    if (hasExistingTags && gamesWithNoTagsCount > 0) {
        sortedTags.push({ tag: '#untagged', count: gamesWithNoTagsCount });
    }

    return sortedTags;
}

function selectHashtagSuggestion(section, tag) {
    const config = getSearchConfig(section);
    const { input } = config;
    if (!input) return;

    const cursor = input.selectionStart;
    const textBefore = input.value.substring(0, cursor);
    const textAfter = input.value.substring(cursor);

    const lastWordMatch = textBefore.match(/\S+$/);
    const lastWordStart = lastWordMatch ? lastWordMatch.index : cursor;

    const replacement = `${tag} `;
    const newValue = textBefore.substring(0, lastWordStart) + replacement + textAfter;

    input.value = newValue;

    input.focus();
    const newCursorPos = lastWordStart + replacement.length;
    input.selectionStart = input.selectionEnd = newCursorPos;

    if (config.queryKey) {
        state[config.queryKey] = newValue;
        config.clearButton?.classList.remove('hidden');
        config.render();
        renderHashtagSuggestions(section);
    } else {
        hideSearchSuggestions(config.suggestions);
        if (elements.notesCharCounter) {
            elements.notesCharCounter.textContent = `${newValue.length} / ${NOTES_MAX_LENGTH}`;
        }
    }
}

function getHashtagSuggestionContainerState(dropdown) {
    let containerState = hashtagSuggestionContainerStates.get(dropdown);
    if (containerState) return containerState;

    containerState = { section: null, cancelPendingRender: null };
    const getSuggestionChip = event => {
        const chip = event.target.closest?.('.suggestion-chip');
        return chip?.parentElement === dropdown ? chip : null;
    };

    dropdown.addEventListener('mousedown', event => {
        if (getSuggestionChip(event)) event.preventDefault();
    });
    dropdown.addEventListener('click', event => {
        const chip = getSuggestionChip(event);
        if (!chip) return;

        event.stopPropagation();
        const selectedTag = chip.dataset.suggestionTag;
        const keepSuggestionFocus = event.detail === 0 && containerState.section !== 'notes';
        containerState.cancelPendingRender?.();
        selectHashtagSuggestion(containerState.section, selectedTag);

        if (!keepSuggestionFocus) {
            hideSearchSuggestions(dropdown);
            return;
        }
        const refreshedChips = Array.from(dropdown.children);
        const selectedIndex = refreshedChips.findIndex(candidate => (
            candidate.dataset.suggestionTag === selectedTag
        ));
        const nextChip = refreshedChips.find((candidate, candidateIndex) => (
            candidateIndex > selectedIndex &&
            candidate.dataset.suggestionTag !== selectedTag
        ));
        if (nextChip) {
            nextChip.focus();
        } else {
            hideSearchSuggestions(dropdown);
        }
    });

    hashtagSuggestionContainerStates.set(dropdown, containerState);
    return containerState;
}

function updateHashtagSuggestionChip(chip, item) {
    chip.type = 'button';
    chip.className = `suggestion-chip${item.tag === '#untagged' ? ' utility-chip' : ''}`;
    chip.title = item.tag;
    chip.dataset.suggestionTag = item.tag;

    const hashSpan = document.createElement('span');
    hashSpan.className = 'chip-hash';
    hashSpan.textContent = '#';

    const textSpan = document.createElement('span');
    textSpan.className = 'chip-text';
    textSpan.textContent = item.tag.slice(1);

    const countSpan = document.createElement('span');
    countSpan.className = 'chip-count';
    countSpan.textContent = item.count;
    chip.replaceChildren(hashSpan, textSpan, countSpan);
}

function reconcileHashtagSuggestionChips(dropdown, items) {
    const existingByTag = new Map(
        Array.from(dropdown.children, chip => [chip.dataset.suggestionTag, chip])
    );
    const renderedChips = new Set();

    items.forEach((item, index) => {
        const chip = existingByTag.get(item.tag) || document.createElement('button');
        updateHashtagSuggestionChip(chip, item);
        renderedChips.add(chip);

        const currentChip = dropdown.children[index] || null;
        if (currentChip !== chip) dropdown.insertBefore(chip, currentChip);
    });

    Array.from(dropdown.children).forEach(chip => {
        if (!renderedChips.has(chip)) chip.remove();
    });
}

function renderHashtagSuggestions(section) {
    const { suggestions: dropdown, input } = getSearchConfig(section);
    if (!dropdown || !input) return;

    const allTags = extractHashtagsForSection(section)
        .filter(item => section !== 'notes' || item.tag !== '#untagged');

    const cursor = input.selectionStart;
    const textUpToCursor = input.value.substring(0, cursor);
    const words = textUpToCursor.split(/\s+/);
    const lastWord = words[words.length - 1] || '';

    let filteredTags = allTags;
    if (lastWord.startsWith('#')) {
        const typedTagPrefix = lastWord.toLowerCase();
        filteredTags = allTags.filter(t => t.tag.toLowerCase().startsWith(typedTagPrefix));
    } else if (lastWord) {
        const typedWord = lastWord.toLowerCase();
        filteredTags = allTags.filter(t => t.tag.toLowerCase().includes(typedWord));
    }

    if (filteredTags.length === 0) {
        hideSearchSuggestions(dropdown);
        return;
    }

    const containerState = getHashtagSuggestionContainerState(dropdown);
    containerState.section = section;
    reconcileHashtagSuggestionChips(dropdown, filteredTags);

    dropdown.classList.remove('hidden');
    resetSearchSuggestionScroll(dropdown);
}

function filterAndScoreGames(games, searchQuery) {
    if (!searchQuery || !searchQuery.trim()) {
        return games;
    }

    const tokens = searchQuery.trim().toLowerCase().split(/\s+/).filter(t => t.length > 0);
    if (tokens.length === 0) {
        return games;
    }

    const hashtags = tokens.filter(t => t.startsWith('#'));
    const textTerms = tokens.filter(t => !t.startsWith('#'));

    const matchedGames = [];

    games.forEach(game => {
        const genres = parseJsonArray(game.genres);
        const themes = parseJsonArray(game.themes);
        const platforms = parseJsonArray(game.platforms).map(normalizePlatformName);
        const gameModes = parseJsonArray(game.game_modes);
        const alternativeNames = parseJsonArray(game.alternative_names);

        const title = getGameDisplayTitle(game).toLowerCase();
        const notes = (game.notes || '').toLowerCase();
        const noteHashtags = new Set(
            [...notes.matchAll(HASHTAG_REGEX)].map(match => match[0].toLowerCase())
        );

        let matchesAllHashtags = true;
        for (const tag of hashtags) {
            if (tag === '#untagged') {
                const hasOtherHashtags = [...noteHashtags]
                    .some(noteTag => noteTag !== '#untagged');
                if (hasOtherHashtags) {
                    matchesAllHashtags = false;
                    break;
                }
            } else if (!noteHashtags.has(tag)) {
                matchesAllHashtags = false;
                break;
            }
        }

        if (!matchesAllHashtags) {
            return;
        }

        let matchesAllTextTerms = true;
        let gameScore = 0;

        for (const term of textTerms) {
            let termMatched = false;
            let titleMatchScore = 0;

            if (title === term) {
                titleMatchScore = 20;
            } else if (title.startsWith(term)) {
                titleMatchScore = 15;
            } else if (title.includes(term)) {
                titleMatchScore = 10;
            }

            for (const alt of alternativeNames) {
                const altLower = alt.toLowerCase();
                if (altLower.includes(term)) {
                    titleMatchScore = Math.max(titleMatchScore, 10);
                }
            }

            if (titleMatchScore > 0) {
                gameScore += titleMatchScore;
                termMatched = true;
            }

            if (notes.includes(term)) {
                gameScore += 5;
                termMatched = true;
            }

            for (const genre of genres) {
                if (genre.toLowerCase().includes(term)) {
                    gameScore += 4;
                    termMatched = true;
                }
            }

            for (const theme of themes) {
                if (theme.toLowerCase().includes(term)) {
                    gameScore += 4;
                    termMatched = true;
                }
            }

            for (const plat of platforms) {
                if (plat.toLowerCase().includes(term)) {
                    gameScore += 4;
                    termMatched = true;
                }
            }

            for (const mode of gameModes) {
                if (mode.toLowerCase().includes(term)) {
                    gameScore += 4;
                    termMatched = true;
                }
            }

            if (!termMatched) {
                matchesAllTextTerms = false;
                break;
            }
        }

        if (!matchesAllTextTerms) {
            return;
        }

        matchedGames.push({
            game,
            score: gameScore + (hashtags.length * 10)
        });
    });

    matchedGames.sort((a, b) => b.score - a.score);
    return matchedGames.map(mg => mg.game);
}

export {
    setupMobileSearchKeyboardDismissal,
    setupLocalSearch,
    renderHashtagSuggestions,
    filterAndScoreGames
};
