// Theme boot shared by the admin panel and server-rendered auth pages. Mirrors the Electron client's ThemeHeadBoot contract:
// same localStorage key ('theme'), same '-flat'/'-custom' suffix resolution, and
// the same theme stylesheets served from /stylesheets/. Runs in <head> so the
// correct theme paints first; also exposes the selector API used by the header.
(function initializeAdminTheme(globalScope) {
    const DEFAULT_THEME = 'catppuccin-mocha-flat';
    const DEFAULT_BASE_THEME = 'catppuccin-mocha';
    const THEME_STYLESHEETS = [
        { theme: 'default', id: 'defaultTheme', href: '/stylesheets/default.css', label: 'Slate' },
        { theme: 'dark', id: 'darkTheme', href: '/stylesheets/dark.css', label: 'Dark' },
        { theme: 'whiskey', id: 'whiskeyTheme', href: '/stylesheets/whiskey.css', label: 'Whiskey' },
        { theme: 'catppuccin-macchiato', id: 'catppuccinMacchiatoTheme', href: '/stylesheets/catppuccin-macchiato.css', label: 'Catppuccin Macchiato' },
        { theme: 'catppuccin-mocha', id: 'catppuccinMochaTheme', href: '/stylesheets/catppuccin-mocha.css', label: 'Catppuccin Mocha' },
        { theme: 'catppuccin-latte', id: 'catppuccinLatteTheme', href: '/stylesheets/catppuccin-latte.css', label: 'Catppuccin Latte' }
    ];
    const FLAT_VARIANT = { id: 'flatThemeVariant', href: '/stylesheets/theme-flat-overrides.css' };

    function getSavedTheme() {
        try {
            return globalScope.localStorage?.getItem('theme') || DEFAULT_THEME;
        } catch (_) {
            return DEFAULT_THEME;
        }
    }

    function resolveThemeSelection(theme) {
        let resolvedTheme = typeof theme === 'string' && theme ? theme : DEFAULT_THEME;
        let flat = false;

        if (resolvedTheme.endsWith('-custom')) {
            resolvedTheme = resolvedTheme.slice(0, -7);
        }
        if (resolvedTheme.endsWith('-flat')) {
            flat = true;
            resolvedTheme = resolvedTheme.slice(0, -5);
        }

        return {
            baseTheme: resolvedTheme || DEFAULT_BASE_THEME,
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

        if (enabled && !link.getAttribute('href')) {
            link.setAttribute('href', config.href);
        }
        link.disabled = !enabled;
    }

    function applyTheme(theme) {
        const resolved = resolveThemeSelection(theme);
        THEME_STYLESHEETS.forEach((config) => {
            ensureStylesheetLink(config, config.theme === resolved.baseTheme);
        });
        ensureStylesheetLink(FLAT_VARIANT, resolved.flat);
        if (resolved.flat) {
            document.documentElement.dataset.themeVariant = 'flat';
        } else {
            delete document.documentElement.dataset.themeVariant;
        }
    }

    function saveTheme(theme) {
        try {
            globalScope.localStorage?.setItem('theme', theme);
        } catch (_) {
            // localStorage unavailable; the theme still applies for this page view.
        }
        applyTheme(theme);
    }

    applyTheme(getSavedTheme());

    globalScope.speakeasyTheme = {
        getSavedTheme,
        saveTheme,
        // Selector options: every base theme in both flat and standard variants.
        options: THEME_STYLESHEETS.flatMap((config) => ([
            { value: `${config.theme}-flat`, label: `${config.label} (Flat)` },
            { value: config.theme, label: config.label }
        ]))
    };
})(globalThis);
