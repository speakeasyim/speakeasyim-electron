(function initializeThemeHeadBoot(globalScope) {
    const DEFAULT_THEME = 'catppuccin-mocha-flat';
    const DEFAULT_BASE_THEME = 'catppuccin-mocha';
    const THEME_STYLESHEETS = [
        { theme: 'default', id: 'defaultTheme', href: 'stylesheets/default.css' },
        { theme: 'dark', id: 'darkTheme', href: 'stylesheets/dark.css' },
        { theme: 'whiskey', id: 'whiskeyTheme', href: 'stylesheets/whiskey.css' },
        { theme: 'catppuccin-macchiato', id: 'catppuccinMacchiatoTheme', href: 'stylesheets/catppuccin-macchiato.css' },
        { theme: 'catppuccin-mocha', id: 'catppuccinMochaTheme', href: 'stylesheets/catppuccin-mocha.css' },
        { theme: 'catppuccin-latte', id: 'catppuccinLatteTheme', href: 'stylesheets/catppuccin-latte.css' }
    ];
    const VARIANT_STYLESHEETS = [
        { variant: 'flat', id: 'flatThemeVariant', href: 'stylesheets/theme-flat-overrides.css' }
    ];
    const HIGHLIGHT_STYLESHEETS = [
        { id: 'hljsLightTheme', href: 'vendor/highlight-github.css', dark: false },
        { id: 'hljsDarkTheme', href: 'vendor/highlight-github-dark.css', dark: true }
    ];
    const DEFERRED_STYLESHEETS = [];
    const DARK_THEMES = new Set(['default', 'dark', 'whiskey', 'catppuccin-macchiato', 'catppuccin-mocha']);

    function getSavedTheme() {
        try {
            return globalScope.localStorage?.getItem('theme') || DEFAULT_THEME;
        } catch (_) {
            return DEFAULT_THEME;
        }
    }

    function resolveThemeSelection(theme) {
        let resolvedTheme = typeof theme === 'string' && theme
            ? theme
            : DEFAULT_THEME;
        let custom = false;
        let flat = false;

        if (resolvedTheme.endsWith('-custom')) {
            custom = true;
            resolvedTheme = resolvedTheme.slice(0, -7);
        }

        if (resolvedTheme.endsWith('-flat')) {
            flat = true;
            resolvedTheme = resolvedTheme.slice(0, -5);
        }

        return {
            theme: theme || DEFAULT_THEME,
            baseTheme: resolvedTheme || DEFAULT_BASE_THEME,
            custom,
            flat
        };
    }

    function ensureStylesheetLink(config, enabled) {
        let link = document.getElementById(config.id);
        if (!(link instanceof HTMLLinkElement)) {
            link = document.createElement('link');
            link.id = config.id;
            link.rel = 'stylesheet';
            link.type = 'text/css';
            document.head.appendChild(link);
        }

        link.dataset.href = config.href;
        if (link.dataset.loadTracking !== 'true') {
            link.dataset.loadTracking = 'true';
            link.addEventListener('load', () => {
                link.dataset.loaded = 'true';
                delete link.dataset.loadError;
            });
            link.addEventListener('error', () => {
                link.dataset.loadError = 'true';
            });
        }
        if (enabled && !link.getAttribute('href')) {
            link.setAttribute('href', config.href);
        }
        link.disabled = !enabled;
        if (link.sheet) {
            link.dataset.loaded = 'true';
        }
    }

    function loadDeferredStylesheets() {
        DEFERRED_STYLESHEETS.forEach((config) => {
            let link = document.getElementById(config.id);
            if (!(link instanceof HTMLLinkElement)) {
                link = document.createElement('link');
                link.id = config.id;
                link.rel = 'stylesheet';
                document.head.appendChild(link);
            }
            if (!link.getAttribute('href')) {
                link.setAttribute('href', config.href);
            }
        });
    }

    function scheduleDeferredStylesheets() {
        const schedule = typeof globalScope.requestAnimationFrame === 'function'
            ? globalScope.requestAnimationFrame.bind(globalScope)
            : (callback) => globalScope.setTimeout(callback, 0);

        // Yield first paint so icon CSS does not block initial shell/theme render.
        schedule(() => schedule(loadDeferredStylesheets));
    }

    const savedTheme = getSavedTheme();
    const resolvedTheme = resolveThemeSelection(savedTheme);
    const baseTheme = resolvedTheme.baseTheme || DEFAULT_BASE_THEME;
    const useDarkHighlightTheme = DARK_THEMES.has(baseTheme);

    THEME_STYLESHEETS.forEach((config) => {
        ensureStylesheetLink(config, config.theme === baseTheme);
    });

    VARIANT_STYLESHEETS.forEach((config) => {
        ensureStylesheetLink(config, config.variant === (resolvedTheme.flat ? 'flat' : null));
    });

    HIGHLIGHT_STYLESHEETS.forEach((config) => {
        ensureStylesheetLink(config, config.dark === useDarkHighlightTheme);
    });

    if (resolvedTheme.flat) {
        document.documentElement.dataset.themeVariant = 'flat';
    } else {
        delete document.documentElement.dataset.themeVariant;
    }

    globalScope.__themeHeadBoot = {
        savedTheme,
        baseTheme,
        flat: resolvedTheme.flat,
        initializedAt: typeof performance !== 'undefined' && typeof performance.now === 'function'
            ? performance.now()
            : 0
    };

    scheduleDeferredStylesheets();
})(globalThis);
