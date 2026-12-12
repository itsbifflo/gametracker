import { dbManager } from './database.js';
import { appFeatures, customAlert, elements, state } from './core.js';
import { applyRuntimePresentation } from './config.js';
import * as details from './details.js';
import * as discover from './discover.js';
import * as igdb from './igdb.js';
import * as trackedGames from './tracked-games.js';
import * as navigation from './navigation.js';
import * as search from './search.js';
import * as settings from './settings.js';
import * as swipe from './swipe.js';

applyRuntimePresentation();

// Registration keeps sibling feature modules from importing each other.
Object.assign(
    appFeatures,
    details,
    discover,
    igdb,
    trackedGames,
    navigation,
    search,
    settings,
    swipe
);

let serviceWorkerControllerChangeListenerRegistered = false;

function registerServiceWorker() {
    if (!('serviceWorker' in navigator)) return;

    if (!serviceWorkerControllerChangeListenerRegistered) {
        navigator.serviceWorker.addEventListener('controllerchange', () => {
            appFeatures.syncTrackedMediaCache?.({ force: true });
        });
        serviceWorkerControllerChangeListenerRegistered = true;
    }

    navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' })
        .then(async registration => {
            await registration.update();
            appFeatures.syncTrackedMediaCache?.({ force: true });
        })
        .catch(err => console.error('Failed to register service worker:', err));
}

let refreshingLocalData = false;
export async function refreshLocalData() {
    if (document.visibilityState !== 'visible' || refreshingLocalData) return;
    refreshingLocalData = true;
    try {
        if (!await dbManager.reload()) return;
        appFeatures.refreshTabIndicators({ animate: false });
        appFeatures.updateBackupReminderUI();
        if (state.currentSection === 'library') {
            appFeatures.renderLibraryGrid();
        } else if (state.currentSection === 'wishlist') {
            appFeatures.renderWishlistGrid();
        }
        if (state.activeGameDetails?.id) {
            await appFeatures.refreshOpenGameDetails(state.activeGameDetails.id);
        }
        appFeatures.syncTrackedMediaCache?.();
    } catch (error) {
        console.error('Failed to reload local data:', error);
    } finally {
        refreshingLocalData = false;
    }
}

window.addEventListener('DOMContentLoaded', async () => {
    if (elements.copyrightYear) {
        elements.copyrightYear.textContent = String(new Date().getFullYear());
    }

    let isShowingSaveErrorAlert = false;
    window.addEventListener('database-save-error', async (e) => {
        console.error('Database save failure reported:', e.detail);
        if (isShowingSaveErrorAlert) return;
        isShowingSaveErrorAlert = true;
        await customAlert(
            "Couldn't save your changes to local storage (your device might be out of space). " +
                'Keep this tab open and try again.',
            {
                title: 'Storage Error',
                icon: 'warning',
                type: 'warning'
            }
        );
        isShowingSaveErrorAlert = false;
    });

    try {
        await dbManager.init();
        await appFeatures.pruneExpiredGameDetailsCache();
    } catch (e) {
        console.error('Failed to initialize IndexedDB:', e);
        await customAlert("Couldn't open the local database. Try reloading the page.", {
            title: 'Database Error',
            icon: 'error',
            type: 'error'
        });
        globalThis.gameTrackerStartup?.fail();
        return;
    }

    const defaultTab = appFeatures.getDefaultLibraryTab();
    state.currentTab.library = defaultTab;

    const startState = appFeatures.normalizeRouterState(history.state, defaultTab);

    Object.assign(appFeatures.routerState, startState);
    history.replaceState({ ...appFeatures.routerState }, '', '');

    window.addEventListener('focus', refreshLocalData);
    document.addEventListener('visibilitychange', refreshLocalData);

    window.addEventListener('popstate', (e) => {
        if (state.activeDialog) {
            const manualGameDialogIsOpen = elements.manualGameDialogBackdrop &&
                !elements.manualGameDialogBackdrop.classList.contains('hidden');
            const cancelBtn = manualGameDialogIsOpen
                ? elements.btnCancelManualGame
                : document.getElementById('btn-custom-dialog-cancel');
            const confirmBtn = manualGameDialogIsOpen
                ? null
                : document.getElementById('btn-custom-dialog-confirm');

            state.activeDialog = false;

            if (cancelBtn && !cancelBtn.classList.contains('hidden')) {
                cancelBtn.click();
            } else if (confirmBtn) {
                confirmBtn.click();
            }

            history.forward();
            return;
        }

        const currentDefaultTab = appFeatures.getDefaultLibraryTab();
        const poppedState = appFeatures.normalizeRouterState(e.state, currentDefaultTab);

        history.replaceState({ ...poppedState }, '', '');
        Object.assign(appFeatures.routerState, poppedState);

        appFeatures.historyTraversal.handlePopState(poppedState);

        appFeatures.applyNavigationState(poppedState);
    });

    appFeatures.setupNavigation();
    appFeatures.setupTabControls();
    appFeatures.setupDiscoverSearch();
    appFeatures.setupLocalSearch();
    appFeatures.setupMobileSearchKeyboardDismissal();

    if (elements.addGameFab) {
        elements.addGameFab.addEventListener('click', () => {
            state.focusDiscoverSearchOnActive = true;
            appFeatures.navigateTo('discover');
        });
    }

    appFeatures.setupDetailsModal();
    appFeatures.setupPlaythroughForm();
    appFeatures.setupSettingsPanel();
    appFeatures.setupDiscoverLoadMore();
    appFeatures.setupSwipeNavigation();

    appFeatures.populatePlatformDropdown();

    appFeatures.applyNavigationState(startState, true);

    appFeatures.setupContinuousOpenMetadataRefresh();

    registerServiceWorker();

    document.documentElement.classList.add('app-shell-ready');
    globalThis.gameTrackerStartup?.complete();

    try {
        if (typeof navigator.storage?.persist === 'function') {
            await navigator.storage.persist();
        }
    } catch (error) {
        console.warn('Failed to request persistent browser storage:', error);
    }
});
