const DEFAULT_THEME = 'catppuccin-mocha-flat';
const DEFAULT_BASE_THEME = 'catppuccin-mocha';

function isDarkHighlightTheme(baseTheme) {
    if (baseTheme === 'default') return true;
    if (baseTheme === 'dark') return true;
    if (baseTheme === 'whiskey') return true;
    if (baseTheme === 'catppuccin-macchiato') return true;
    return baseTheme === 'catppuccin-mocha';
}

function getStylesheetHref(linkElement) {
    if (linkElement.href) return linkElement.href;
    if (linkElement.dataset.href) return linkElement.dataset.href;
    return 'unknown';
}

export class ThemeManager {
    constructor(dependencies) {
        if (!dependencies || typeof dependencies !== 'object') {
            throw new Error('ThemeManager requires a dependencies object');
        }
        if (typeof dependencies.getChatUI !== 'function') {
            throw new Error('ThemeManager requires function dependency: getChatUI');
        }
        if (typeof dependencies.logger?.client?.debug !== 'function'
            || typeof dependencies.logger?.client?.error !== 'function') {
            throw new Error('ThemeManager requires logger.client debug and error functions');
        }
        if (!dependencies.elements || typeof dependencies.elements !== 'object') {
            throw new Error('ThemeManager requires elements');
        }
        this.logger = dependencies.logger;
        this.elements = dependencies.elements;
        this.getChatUI = dependencies.getChatUI;
        this._pickerByVariable = new Map();
        this._colorPickersReady = false;
        this._stylesheetLoadPromises = new WeakMap();
        this._pendingStylesheetLoads = new Set();
        this._themeSelectorChangeHandler = null;
        this._colorPickerChangeHandler = null;
        this._resetCustomThemeClickHandler = null;
        this._themeApplyToken = 0;
        this._pendingStyleFlushes = new Set();
        this._initialized = false;
        
        // CSS custom property variables for theming
        this.colorVariables = [
            '--bg-color', '--text-color', '--primary-color', '--primary-hover',
            '--secondary-color', '--secondary-hover', '--border-color', '--input-bg',
            '--input-border', '--fieldset-bg', '--tab-bg', '--tab-text',
            '--tab-hover-bg', '--tab-active-bg', '--tab-active-text',
            '--tab-active-border', '--status-text-color', '--video-bg',
            '--video-header-bg', '--video-header-text', '--close-button-bg',
            '--close-button-hover', '--resizer-bg', '--resizer-hover'
        ];

    }

    ensureStylesheetLoaded(linkElement) {
        if (!(linkElement instanceof HTMLLinkElement)) return Promise.resolve();

        const href = linkElement.dataset.href;
        if (href && !linkElement.getAttribute('href')) {
            linkElement.setAttribute('href', href);
        }
        return this._waitForStylesheet(linkElement);
    }

    _waitForStylesheet(linkElement) {
        if (!(linkElement instanceof HTMLLinkElement)) {
            return Promise.resolve();
        }
        if (linkElement.dataset.loadError === 'true') {
            return Promise.reject(new Error(`Failed to load theme stylesheet: ${getStylesheetHref(linkElement)}`));
        }
        if (linkElement.sheet || linkElement.dataset.loaded === 'true') {
            linkElement.dataset.loaded = 'true';
            return Promise.resolve();
        }

        const existingPromise = this._stylesheetLoadPromises.get(linkElement);
        if (existingPromise) {
            return existingPromise;
        }

        const loadPromise = new Promise((resolve, reject) => {
            const record = { linkElement, onLoad: null, onError: null, cancel: null };
            const finish = (error, loaded) => {
                if (loaded) {
                    linkElement.dataset.loaded = 'true';
                }
                linkElement.removeEventListener('load', record.onLoad);
                linkElement.removeEventListener('error', record.onError);
                this._stylesheetLoadPromises.delete(linkElement);
                this._pendingStylesheetLoads.delete(record);
                if (error) {
                    reject(error);
                    return;
                }
                resolve();
            };
            record.onLoad = () => finish(null, true);
            record.onError = () => finish(new Error(`Failed to load theme stylesheet: ${getStylesheetHref(linkElement)}`), false);
            record.cancel = () => finish(null, false);
            this._pendingStylesheetLoads.add(record);
            linkElement.addEventListener('load', record.onLoad, { once: true });
            linkElement.addEventListener('error', record.onError, { once: true });
        });

        this._stylesheetLoadPromises.set(linkElement, loadPromise);
        return loadPromise;
    }

    async initialize() {
        if (this._initialized) {
            throw new Error('ThemeManager can only be initialized once');
        }
        this._initialized = true;
        this.setupEventListeners();
        await this.loadSavedTheme();
    }

    createColorPickers() {
        if (this._colorPickersReady || !this.elements.colorPickersContainer) return;

        this.elements.colorPickersContainer.replaceChildren();
        this.colorVariables.forEach(variable => {
            const pickerGroup = document.createElement('div');
            pickerGroup.className = 'input-group';
            
            const label = document.createElement('label');
            label.setAttribute('for', `color-${variable}`);
            label.textContent = `${variable}:`;
            
            const input = document.createElement('input');
            input.type = 'color';
            input.id = `color-${variable}`;
            input.dataset.variable = variable;
            
            pickerGroup.appendChild(label);
            pickerGroup.appendChild(input);
            this.elements.colorPickersContainer.appendChild(pickerGroup);
            this._pickerByVariable.set(variable, input);
        });
        this._colorPickersReady = true;
    }

    setupEventListeners() {
        if (this.elements.themeSelector) {
            this._themeSelectorChangeHandler = (event) => {
                this._terminateDomAction(this.applyTheme(event.target.value), 'theme selection');
            };
            this.elements.themeSelector.addEventListener('change', this._themeSelectorChangeHandler);
        }

        if (this.elements.colorPickersContainer) {
            this._colorPickerChangeHandler = (event) => {
                if (event.target.type === 'color') {
                    this._terminateDomAction(this.handleColorChange(event.target), 'custom color update');
                }
            };
            this.elements.colorPickersContainer.addEventListener('change', this._colorPickerChangeHandler);
        }

        if (this.elements.resetCustomThemeBtn) {
            this._resetCustomThemeClickHandler = () => {
                this._terminateDomAction(this.resetCustomTheme(), 'custom theme reset');
            };
            this.elements.resetCustomThemeBtn.addEventListener('click', this._resetCustomThemeClickHandler);
        }
    }

    getThemeDefaults(theme) {
        const rootStyle = getComputedStyle(document.documentElement);
        const defaults = {};
        this.colorVariables.forEach(variable => {
            defaults[variable] = rootStyle.getPropertyValue(variable).trim();
        });
        return defaults;
    }

    applyCustomColors(colors) {
        this.createColorPickers();
        Object.entries(colors).forEach(([variable, value]) => {
            document.documentElement.style.setProperty(variable, value);
            const picker = this._pickerByVariable.get(variable);
            if (picker) picker.value = value;
        });
    }

    _terminateDomAction(operation, label) {
        operation.catch((error) => {
            this.logger.client.error(`[ThemeManager] Failed ${label}:`, error);
        });
    }

    _waitForStyleFlush() {
        return new Promise((resolve) => {
            const record = { timerId: null, resolve };
            this._pendingStyleFlushes.add(record);
            record.timerId = setTimeout(() => {
                this._pendingStyleFlushes.delete(record);
                resolve();
            }, 0);
        });
    }

    _updateEditorTheme() {
        const chatUI = this.getChatUI();
        if (chatUI?.inputController?.updateEditorTheme) {
            chatUI.inputController.updateEditorTheme();
        }
    }

    _clearCustomColors() {
        this.colorVariables.forEach((variable) => {
            document.documentElement.style.removeProperty(variable);
        });
    }

    _applyCustomThemeVariant(baseTheme) {
        const savedCustomColors = JSON.parse(localStorage.getItem(`custom-theme-${baseTheme}`) || '{}');

        const defaults = this.getThemeDefaults(baseTheme);
        const finalColors = {...defaults, ...savedCustomColors};
        this.applyCustomColors(finalColors);
        if (this.elements.customThemePanel) {
            this.elements.customThemePanel.style.display = 'block';
        }
    }

    _resolveThemeSelection(theme) {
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

    _applyThemeVariantState({ flat }) {
        if (flat) {
            document.documentElement.dataset.themeVariant = 'flat';
            return;
        }

        delete document.documentElement.dataset.themeVariant;
    }

    async applyTheme(theme) {
        if (this.logger) {
            this.logger.client.debug('Applying theme:', theme);
        }

        const applyToken = ++this._themeApplyToken;
        const selection = this._resolveThemeSelection(theme);
        const { theme: selectedTheme, baseTheme, custom, flat } = selection;
        this._clearCustomColors();

        this.elements.defaultTheme.disabled = baseTheme !== 'default';
        this.elements.darkTheme.disabled = baseTheme !== 'dark';
        this.elements.whiskeyTheme.disabled = baseTheme !== 'whiskey';
        this.elements.catppuccinMacchiatoTheme.disabled = baseTheme !== 'catppuccin-macchiato';
        this.elements.catppuccinMochaTheme.disabled = baseTheme !== 'catppuccin-mocha';
        this.elements.catppuccinLatteTheme.disabled = baseTheme !== 'catppuccin-latte';
        if (this.elements.flatThemeVariant) {
            this.elements.flatThemeVariant.disabled = !flat;
        }
        if (this.elements.customThemePanel) {
            this.elements.customThemePanel.style.display = 'none';
        }

        const stylesheetPromises = [];

        // Enable the appropriate theme stylesheet
        if (baseTheme === 'default') {
            stylesheetPromises.push(this.ensureStylesheetLoaded(this.elements.defaultTheme));
        } else if (baseTheme === 'dark') {
            stylesheetPromises.push(this.ensureStylesheetLoaded(this.elements.darkTheme));
        } else if (baseTheme === 'whiskey') {
            stylesheetPromises.push(this.ensureStylesheetLoaded(this.elements.whiskeyTheme));
        } else if (baseTheme === 'catppuccin-macchiato') {
            stylesheetPromises.push(this.ensureStylesheetLoaded(this.elements.catppuccinMacchiatoTheme));
        } else if (baseTheme === 'catppuccin-mocha') {
            stylesheetPromises.push(this.ensureStylesheetLoaded(this.elements.catppuccinMochaTheme));
        } else if (baseTheme === 'catppuccin-latte') {
            stylesheetPromises.push(this.ensureStylesheetLoaded(this.elements.catppuccinLatteTheme));
        }

        if (flat && this.elements.flatThemeVariant) {
            stylesheetPromises.push(this.ensureStylesheetLoaded(this.elements.flatThemeVariant));
        }

        this._applyThemeVariantState({ flat });

        // Switch highlight.js theme (light vs dark)
        const isDark = isDarkHighlightTheme(baseTheme);
        const hljsLight = document.getElementById('hljsLightTheme');
        const hljsDark = document.getElementById('hljsDarkTheme');
        if (hljsLight) hljsLight.disabled = isDark;
        if (hljsDark) hljsDark.disabled = !isDark;
        if (!isDark) stylesheetPromises.push(this.ensureStylesheetLoaded(hljsLight));
        if (isDark) stylesheetPromises.push(this.ensureStylesheetLoaded(hljsDark));

        // Save theme preference and update selector
        localStorage.setItem('theme', selectedTheme);
        if (this.elements.themeSelector) {
            this.elements.themeSelector.value = selectedTheme;
        }

        await Promise.all(stylesheetPromises);
        await this._waitForStyleFlush();
        if (this._themeApplyToken !== applyToken) {
            return false;
        }
        if (custom) {
            this._applyCustomThemeVariant(baseTheme);
        }
        this._updateEditorTheme();
        return true;
    }

    async handleColorChange(colorInput) {
        const variable = colorInput.dataset.variable;
        const value = colorInput.value;
        
        document.documentElement.style.setProperty(variable, value);
        this.saveCustomTheme();
        await this._waitForStyleFlush();
        this._updateEditorTheme();

        if (this.logger) {
            this.logger.client.debug('Color variable updated:', variable, value);
        }
    }

    async resetCustomTheme() {
        const currentTheme = this.elements.themeSelector.value;
        if (!currentTheme.endsWith('-custom')) return;

        const baseTheme = currentTheme.slice(0, -7);
        localStorage.removeItem(`custom-theme-${baseTheme}`);

        this._clearCustomColors();

        await this.applyTheme(currentTheme);
        
        if (this.logger) {
            this.logger.client.debug('Reset custom theme:', baseTheme);
        }
    }

    saveCustomTheme() {
        const currentTheme = this.elements.themeSelector.value;
        if (!currentTheme.endsWith('-custom')) return;

        const baseTheme = currentTheme.slice(0, -7);
        const customColors = {};
        
        this.colorVariables.forEach(variable => {
            const picker = this._pickerByVariable.get(variable);
            if (picker) {
                customColors[variable] = picker.value;
            }
        });
        
        localStorage.setItem(`custom-theme-${baseTheme}`, JSON.stringify(customColors));
        
        if (this.logger) {
            this.logger.client.debug('Saved custom theme:', baseTheme, customColors);
        }
    }

    async loadSavedTheme() {
        const savedTheme = localStorage.getItem('theme') || DEFAULT_THEME;
        return await this.applyTheme(savedTheme);
    }

    // Public methods

    async setTheme(theme) {
        return await this.applyTheme(theme);
    }
    destroy() {
        this._themeApplyToken += 1;
        for (const record of this._pendingStyleFlushes) {
            clearTimeout(record.timerId);
            record.resolve();
        }
        this._pendingStyleFlushes.clear();
        if (this._themeSelectorChangeHandler) {
            this.elements.themeSelector.removeEventListener('change', this._themeSelectorChangeHandler);
            this._themeSelectorChangeHandler = null;
        }
        if (this._colorPickerChangeHandler) {
            this.elements.colorPickersContainer.removeEventListener('change', this._colorPickerChangeHandler);
            this._colorPickerChangeHandler = null;
        }
        if (this._resetCustomThemeClickHandler) {
            this.elements.resetCustomThemeBtn.removeEventListener('click', this._resetCustomThemeClickHandler);
            this._resetCustomThemeClickHandler = null;
        }
        for (const record of [...this._pendingStylesheetLoads]) {
            record.cancel();
        }
        this._pickerByVariable.clear();
        this._colorPickersReady = false;
    }

}

export default ThemeManager;
