(() => {
    const root = document.documentElement;
    const timeoutMs = 15_000;
    let timeoutId = null;
    let completed = false;

    const setFallbackVisible = visible => {
        document.getElementById('app-startup-error')?.classList.toggle('hidden', !visible);
    };

    const stopMonitoring = () => {
        if (timeoutId !== null) {
            globalThis.clearTimeout(timeoutId);
            timeoutId = null;
        }
        globalThis.removeEventListener('error', handleStartupError, true);
    };

    const complete = () => {
        if (completed) return;
        completed = true;
        stopMonitoring();
        root.classList.remove('app-shell-failed');
        setFallbackVisible(false);
    };

    const fail = () => {
        if (completed) return;
        stopMonitoring();
        root.classList.add('app-shell-failed');
        setFallbackVisible(true);
    };

    function handleStartupError(event) {
        if (event.target?.id === 'app-module') fail();
    }

    globalThis.gameTrackerStartup = { complete, fail };
    globalThis.addEventListener('error', handleStartupError, true);
    timeoutId = globalThis.setTimeout(fail, timeoutMs);

    root.classList.add('js', 'app-shell-monitored', 'material-symbols-loading');
    if (!document.fonts || typeof document.fonts.load !== 'function') {
        root.classList.remove('material-symbols-loading');
        return;
    }

    document.fonts.load('500 24px "Material Symbols Rounded"', 'search')
        .then((loadedFonts) => {
            if (loadedFonts.length > 0) {
                root.classList.remove('material-symbols-loading');
            }
        })
        .catch(() => {});
})();
