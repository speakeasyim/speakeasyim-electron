const SHORTCODE_PATTERN = /^[a-z0-9_]{2,32}$/;

const STANDARD_CATEGORIES = Object.freeze([
  {
    id: 'smileys',
    title: 'Smileys',
    icon: '\u{1F60A}',
    items: [
      ['\u{1F600}', ['grinning', 'smile', 'happy']],
      ['\u{1F603}', ['smiley', 'happy', 'smile']],
      ['\u{1F604}', ['smile', 'happy', 'grin']],
      ['\u{1F601}', ['grin', 'smile']],
      ['\u{1F606}', ['laughing', 'satisfied']],
      ['\u{1F605}', ['sweat', 'smile']],
      ['\u{1F923}', ['rofl', 'laughing']],
      ['\u{1F602}', ['joy', 'tears', 'laughing', 'lol']],
      ['\u{1F642}', ['slight smile', 'smile']],
      ['\u{1F643}', ['upside down', 'silly']],
      ['\u{1F609}', ['wink']],
      ['\u{1F60A}', ['blush', 'smile', 'happy']],
      ['\u{1F60D}', ['heart eyes', 'love']],
      ['\u{1F618}', ['kiss', 'love']],
      ['\u{1F914}', ['thinking', 'hmm']],
      ['\u{1F610}', ['neutral', 'meh']],
      ['\u{1F62D}', ['crying', 'sad']],
      ['\u{1F631}', ['scream', 'scared']],
      ['\u{1F621}', ['angry', 'mad']],
      ['\u{1F973}', ['party', 'celebrate']]
    ]
  },
  {
    id: 'animals',
    title: 'Animals',
    icon: '\u{1F436}',
    items: [
      ['\u{1F436}', ['dog', 'puppy']],
      ['\u{1F431}', ['cat', 'kitten']],
      ['\u{1F42D}', ['mouse']],
      ['\u{1F430}', ['rabbit']],
      ['\u{1F43B}', ['bear']],
      ['\u{1F43C}', ['panda']],
      ['\u{1F42F}', ['tiger']],
      ['\u{1F981}', ['lion']],
      ['\u{1F42E}', ['cow']],
      ['\u{1F437}', ['pig']],
      ['\u{1F438}', ['frog']],
      ['\u{1F435}', ['monkey']],
      ['\u{1F414}', ['chicken']],
      ['\u{1F427}', ['penguin']],
      ['\u{1F989}', ['owl']],
      ['\u{1F984}', ['unicorn']],
      ['\u{1F41D}', ['bee']],
      ['\u{1F98B}', ['butterfly']],
      ['\u{1F422}', ['turtle']],
      ['\u{1F419}', ['octopus']]
    ]
  },
  {
    id: 'food',
    title: 'Food',
    icon: '\u{1F354}',
    items: [
      ['\u{1F34E}', ['apple']],
      ['\u{1F34A}', ['orange']],
      ['\u{1F34C}', ['banana']],
      ['\u{1F349}', ['watermelon']],
      ['\u{1F353}', ['strawberry']],
      ['\u{1F352}', ['cherry']],
      ['\u{1F351}', ['peach']],
      ['\u{1F34D}', ['pineapple']],
      ['\u{1F345}', ['tomato']],
      ['\u{1F951}', ['avocado']],
      ['\u{1F354}', ['burger', 'hamburger']],
      ['\u{1F35F}', ['fries']],
      ['\u{1F355}', ['pizza']],
      ['\u{1F32E}', ['taco']],
      ['\u{1F363}', ['sushi']],
      ['\u{1F35D}', ['pasta']],
      ['\u{1F382}', ['birthday', 'cake']],
      ['\u{1F36A}', ['cookie']],
      ['\u2615', ['coffee']],
      ['\u{1F37A}', ['beer']]
    ]
  },
  {
    id: 'activities',
    title: 'Activities',
    icon: '\u26BD',
    items: [
      ['\u26BD', ['soccer', 'football']],
      ['\u{1F3C0}', ['basketball']],
      ['\u{1F3C8}', ['football']],
      ['\u26BE', ['baseball']],
      ['\u{1F3BE}', ['tennis']],
      ['\u{1F3B1}', ['pool', 'billiards']],
      ['\u{1F3AF}', ['target']],
      ['\u{1F3AE}', ['game']],
      ['\u{1F3B2}', ['dice']],
      ['\u{1F3A8}', ['art']],
      ['\u{1F3AC}', ['movie']],
      ['\u{1F3A4}', ['microphone']],
      ['\u{1F3A7}', ['headphones', 'music']],
      ['\u{1F3B5}', ['music']],
      ['\u{1F3C6}', ['trophy']],
      ['\u{1F947}', ['medal']],
      ['\u{1F3AD}', ['theater']],
      ['\u{1F3B8}', ['guitar']],
      ['\u{1F3B9}', ['piano']],
      ['\u{1F3F9}', ['archery']]
    ]
  },
  {
    id: 'travel',
    title: 'Travel',
    icon: '\u2708\uFE0F',
    items: [
      ['\u{1F697}', ['car']],
      ['\u{1F695}', ['taxi']],
      ['\u{1F68C}', ['bus']],
      ['\u{1F693}', ['police']],
      ['\u{1F691}', ['ambulance']],
      ['\u{1F692}', ['fire truck']],
      ['\u{1F6B2}', ['bicycle', 'bike']],
      ['\u2708\uFE0F', ['airplane', 'plane']],
      ['\u{1F680}', ['rocket']],
      ['\u{1F6F8}', ['ufo']],
      ['\u26F5', ['sailboat', 'boat']],
      ['\u{1F3E0}', ['house', 'home']],
      ['\u{1F3E2}', ['office']],
      ['\u{1F3E5}', ['hospital']],
      ['\u{1F3EB}', ['school']],
      ['\u{1F3D6}\uFE0F', ['beach']],
      ['\u26F0\uFE0F', ['mountain']],
      ['\u{1F3D5}\uFE0F', ['camping']],
      ['\u{1F5FA}\uFE0F', ['map']],
      ['\u{1F5FD}', ['statue']]
    ]
  },
  {
    id: 'objects',
    title: 'Objects',
    icon: '\u{1F4A1}',
    items: [
      ['\u{1F4A1}', ['idea', 'light']],
      ['\u{1F50D}', ['search']],
      ['\u{1F4BB}', ['laptop', 'computer']],
      ['\u{1F4F1}', ['phone']],
      ['\u{1F4F7}', ['camera']],
      ['\u{1F4FA}', ['tv']],
      ['\u{1F4DD}', ['memo', 'note']],
      ['\u{1F4CE}', ['paperclip']],
      ['\u{1F4C1}', ['folder']],
      ['\u{1F4C5}', ['calendar']],
      ['\u{1F512}', ['lock']],
      ['\u{1F513}', ['unlock']],
      ['\u{1F511}', ['key']],
      ['\u{1F528}', ['hammer', 'tool']],
      ['\u2699\uFE0F', ['gear', 'settings']],
      ['\u{1F4B0}', ['money']],
      ['\u{1F4B5}', ['dollar']],
      ['\u{1F489}', ['syringe']],
      ['\u{1F48A}', ['pill']],
      ['\u{1F6AA}', ['door']]
    ]
  },
  {
    id: 'symbols',
    title: 'Symbols',
    icon: '\u2764\uFE0F',
    items: [
      ['\u2764\uFE0F', ['heart', 'love']],
      ['\u{1F9E1}', ['orange heart']],
      ['\u{1F49B}', ['yellow heart']],
      ['\u{1F49A}', ['green heart']],
      ['\u{1F499}', ['blue heart']],
      ['\u{1F49C}', ['purple heart']],
      ['\u{1F5A4}', ['black heart']],
      ['\u{1F90D}', ['white heart']],
      ['\u{1F494}', ['broken heart']],
      ['\u{1F44D}', ['thumbs up', 'like']],
      ['\u{1F44E}', ['thumbs down', 'dislike']],
      ['\u{1F44B}', ['wave', 'hello']],
      ['\u{1F44F}', ['clap']],
      ['\u{1F64F}', ['pray', 'please']],
      ['\u{1F4AA}', ['muscle', 'strong']],
      ['\u2705', ['check', 'done']],
      ['\u274C', ['x', 'cross']],
      ['\u2757', ['exclamation']],
      ['\u2753', ['question']],
      ['\u{1F525}', ['fire']]
    ]
  },
  {
    id: 'flags',
    title: 'Flags',
    icon: '\u{1F3F3}\uFE0F',
    items: [
      ['\u{1F3F3}\uFE0F', ['white flag']],
      ['\u{1F3F4}', ['black flag']],
      ['\u{1F3C1}', ['checkered flag']],
      ['\u{1F6A9}', ['flag']],
      ['\u{1F38C}', ['crossed flags']],
      ['\u{1F3F3}\uFE0F\u200D\u{1F308}', ['rainbow flag']],
      ['\u{1F1FA}\u{1F1F3}', ['united nations']],
      ['\u{1F1FA}\u{1F1F8}', ['united states', 'usa']],
      ['\u{1F1E8}\u{1F1E6}', ['canada']],
      ['\u{1F1EC}\u{1F1E7}', ['united kingdom']],
      ['\u{1F1E6}\u{1F1FA}', ['australia']],
      ['\u{1F1E9}\u{1F1EA}', ['germany']],
      ['\u{1F1EB}\u{1F1F7}', ['france']],
      ['\u{1F1EF}\u{1F1F5}', ['japan']],
      ['\u{1F1F0}\u{1F1F7}', ['korea']],
      ['\u{1F1E7}\u{1F1F7}', ['brazil']],
      ['\u{1F1EE}\u{1F1F3}', ['india']],
      ['\u{1F1F2}\u{1F1FD}', ['mexico']],
      ['\u{1F1EE}\u{1F1F9}', ['italy']],
      ['\u{1F1EA}\u{1F1F8}', ['spain']]
    ]
  }
]);

const STANDARD_CATEGORY_BY_ID = new Map(STANDARD_CATEGORIES.map((category) => [category.id, category]));

function requireFunction(dependencies, name) {
  if (typeof dependencies[name] !== 'function') {
    throw new Error(`[EmojiPickerController] ${name} dependency is required`);
  }
  return dependencies[name];
}

function createNormalizedStandardItems(category) {
  return category.items.map(([emoji, keywords]) => ({
    type: 'unicode',
    categoryId: category.id,
    value: emoji,
    keywords: [category.id, category.title.toLowerCase(), emoji, ...keywords.map((keyword) => String(keyword).toLowerCase())]
  }));
}

export class EmojiPickerController {
  constructor(dependencies = {}) {
    if (!dependencies || typeof dependencies !== 'object') {
      throw new Error('[EmojiPickerController] dependencies object is required');
    }
    if (!dependencies.documentObject || typeof dependencies.documentObject.createElement !== 'function') {
      throw new Error('[EmojiPickerController] documentObject dependency is required');
    }

    this.documentObject = dependencies.documentObject;
    this.getViewportSize = requireFunction(dependencies, 'getViewportSize');
    this.getCustomEmojiCatalog = requireFunction(dependencies, 'getCustomEmojiCatalog');
    this.getCustomEmojiCatalogStatus = requireFunction(dependencies, 'getCustomEmojiCatalogStatus');
    this.retryCustomEmojiCatalog = requireFunction(dependencies, 'retryCustomEmojiCatalog');
    this.subscribeCustomEmojiCatalog = requireFunction(dependencies, 'subscribeCustomEmojiCatalog');
    this.hydrateAuthenticatedImagesWithin = requireFunction(dependencies, 'hydrateAuthenticatedImagesWithin');
    this.onInsert = requireFunction(dependencies, 'onInsert');

    this.currentCategory = 'smileys';
    this.root = null;
    this.searchInput = null;
    this.categoriesElement = null;
    this.gridElement = null;
    this.anchorElement = null;
    this.documentClickHandler = (event) => this.handleDocumentClick(event);
    this.documentKeydownHandler = (event) => this.handleDocumentKeydown(event);
    this.standardItems = STANDARD_CATEGORIES.flatMap(createNormalizedStandardItems);
  }

  destroy() {
    this.unsubscribeCatalog?.();
    this.unsubscribeCatalog = null;
    this.documentObject.removeEventListener('click', this.documentClickHandler);
    this.documentObject.removeEventListener('keydown', this.documentKeydownHandler);
    this.root?.remove();
    this.root = null;
    this.searchInput = null;
    this.categoriesElement = null;
    this.gridElement = null;
    this.anchorElement = null;
  }

  toggle(anchorElement) {
    if (this.isOpen() && this.anchorElement === anchorElement) {
      this.hide();
      return;
    }
    this.show(anchorElement);
  }

  show(anchorElement) {
    this.requireAnchorElement(anchorElement);
    this.anchorElement = anchorElement;
    this.ensureRoot();
    this.render();
    this.root.style.display = 'flex';
    this.position(anchorElement);
    this.searchInput?.focus();
  }

  hide() {
    if (this.root) {
      this.root.style.display = 'none';
    }
    this.anchorElement = null;
  }

  isOpen() {
    return this.root?.style.display === 'flex';
  }

  ensureRoot() {
    if (this.root?.isConnected) {
      return;
    }

    const root = this.documentObject.createElement('div');
    root.className = 'emoji-picker composer-emoji-picker';
    root.style.display = 'none';
    root.setAttribute('role', 'dialog');
    root.setAttribute('aria-label', 'Emoji picker');

    const searchWrap = this.documentObject.createElement('div');
    searchWrap.className = 'emoji-search';
    const searchInput = this.documentObject.createElement('input');
    searchInput.type = 'search';
    searchInput.placeholder = 'Search emojis...';
    searchInput.setAttribute('aria-label', 'Search emojis');
    searchInput.addEventListener('input', () => this.renderGrid());
    searchWrap.appendChild(searchInput);

    const categoriesElement = this.documentObject.createElement('div');
    categoriesElement.className = 'emoji-categories';
    categoriesElement.addEventListener('click', (event) => this.handleCategoryClick(event));

    const gridElement = this.documentObject.createElement('div');
    gridElement.className = 'emoji-grid';
    gridElement.addEventListener('click', (event) => this.handleEmojiClick(event));

    root.appendChild(searchWrap);
    root.appendChild(categoriesElement);
    root.appendChild(gridElement);
    this.documentObject.body.appendChild(root);

    this.unsubscribeCatalog?.();
    this.unsubscribeCatalog = this.subscribeCustomEmojiCatalog(() => {
      if (this.isOpen()) this.render();
    });
    this.root = root;
    this.searchInput = searchInput;
    this.categoriesElement = categoriesElement;
    this.gridElement = gridElement;
    this.documentObject.addEventListener('click', this.documentClickHandler);
    this.documentObject.addEventListener('keydown', this.documentKeydownHandler);
  }

  render() {
    this.ensureRoot();
    const customItems = this.getCustomItems();
    if (this.currentCategory === 'custom' && customItems.length === 0 && this.getCustomEmojiCatalogStatus().state !== 'failed') {
      this.currentCategory = 'smileys';
    }
    this.renderCategories(customItems);
    this.renderGrid(customItems);
  }

  renderCategories(customItems = this.getCustomItems()) {
    this.categoriesElement.replaceChildren();
    const categories = customItems.length > 0 || this.getCustomEmojiCatalogStatus().state === 'failed'
      ? [{ id: 'custom', title: 'Custom', icon: '\u2728' }, ...STANDARD_CATEGORIES]
      : STANDARD_CATEGORIES;

    categories.forEach((category) => {
      const button = this.documentObject.createElement('button');
      button.type = 'button';
      button.className = 'emoji-category-btn';
      button.dataset.category = category.id;
      button.title = category.title;
      button.setAttribute('aria-label', category.title);
      button.textContent = category.icon;
      button.classList.toggle('active', category.id === this.currentCategory);
      this.categoriesElement.appendChild(button);
    });
  }

  renderGrid(customItems = this.getCustomItems()) {
    this.gridElement.replaceChildren();
    if (this.currentCategory === 'custom' && this.getCustomEmojiCatalogStatus().state === 'failed') {
      const status = this.createEmptyState("Custom emoji couldn't load.");
      const retry = this.documentObject.createElement('button');
      retry.type = 'button';
      retry.textContent = 'Retry';
      retry.addEventListener('click', () => { void this.retryCustomEmojiCatalog(); });
      status.appendChild(retry);
      this.gridElement.appendChild(status);
      return;
    }
    const query = String(this.searchInput?.value || '').trim().toLowerCase();
    const items = query
      ? this.searchItems(query, customItems)
      : this.getItemsForCategory(this.currentCategory, customItems);

    if (items.length === 0) {
      this.gridElement.appendChild(this.createEmptyState(query ? 'No emojis found' : 'No custom emojis uploaded'));
      return;
    }

    const fragment = this.documentObject.createDocumentFragment();
    items.forEach((item) => fragment.appendChild(this.createEmojiItem(item)));
    this.gridElement.appendChild(fragment);
    if (items.some((item) => item.type === 'custom')) {
      this.hydrateAuthenticatedImagesWithin(this.gridElement);
    }
  }

  searchItems(query, customItems) {
    return [...customItems, ...this.standardItems].filter((item) => (
      item.keywords.some((keyword) => keyword.includes(query))
    ));
  }

  getItemsForCategory(categoryId, customItems) {
    if (categoryId === 'custom') {
      return customItems;
    }
    const category = STANDARD_CATEGORY_BY_ID.get(categoryId);
    if (!category) {
      throw new Error(`[EmojiPickerController] Unknown emoji category: ${categoryId}`);
    }
    return createNormalizedStandardItems(category);
  }

  getCustomItems() {
    const catalog = this.getCustomEmojiCatalog();
    if (!Array.isArray(catalog)) {
      throw new Error('[EmojiPickerController] getCustomEmojiCatalog must return an array');
    }

    return catalog.filter(entry => entry.retired === false).map((entry) => {
      const shortcode = String(entry?.shortcode || '').trim().toLowerCase();
      const contentUrl = String(entry?.contentUrl || '').trim();
      if (!SHORTCODE_PATTERN.test(shortcode)) {
        throw new Error(`[EmojiPickerController] Invalid custom emoji shortcode: ${shortcode || '(empty)'}`);
      }
      if (!contentUrl) {
        throw new Error(`[EmojiPickerController] Custom emoji ${shortcode} is missing contentUrl`);
      }
      const token = `:${shortcode}:`;
      return {
        type: 'custom',
        categoryId: 'custom',
        value: token,
        token,
        shortcode,
        contentUrl,
        keywords: ['custom', shortcode, token]
      };
    });
  }

  createEmojiItem(item) {
    const button = this.documentObject.createElement('button');
    button.type = 'button';
    button.className = 'emoji-item';
    button.dataset.insertValue = item.value;
    button.title = item.type === 'custom' ? item.token : item.value;
    button.setAttribute('aria-label', item.type === 'custom' ? item.token : item.value);

    if (item.type === 'custom') {
      const image = this.documentObject.createElement('img');
      image.className = 'inline-image custom-emoji';
      image.dataset.authSrc = item.contentUrl;
      image.alt = item.token;
      image.style.pointerEvents = 'none';
      button.appendChild(image);
      return button;
    }

    button.textContent = item.value;
    return button;
  }

  createEmptyState(message) {
    const empty = this.documentObject.createElement('div');
    empty.className = 'emoji-empty-state';
    empty.textContent = message;
    return empty;
  }

  handleCategoryClick(event) {
    const target = event.target && typeof event.target.closest === 'function'
      ? event.target.closest('.emoji-category-btn')
      : null;
    if (!target || !this.categoriesElement.contains(target)) {
      return;
    }

    event.preventDefault();
    event.stopPropagation();
    const category = String(target.dataset.category || '').trim();
    if (!category) {
      throw new Error('[EmojiPickerController] Emoji category button is missing data-category');
    }
    if (category !== 'custom' && !STANDARD_CATEGORY_BY_ID.has(category)) {
      throw new Error(`[EmojiPickerController] Unknown emoji category: ${category}`);
    }

    this.currentCategory = category;
    if (this.searchInput) {
      this.searchInput.value = '';
    }
    this.render();
  }

  handleEmojiClick(event) {
    const target = event.target && typeof event.target.closest === 'function'
      ? event.target.closest('.emoji-item')
      : null;
    if (!target || !this.gridElement.contains(target)) {
      return;
    }

    event.preventDefault();
    event.stopPropagation();
    const value = String(target.dataset.insertValue || '');
    if (!value) {
      throw new Error('[EmojiPickerController] Emoji item is missing insert value');
    }
    this.onInsert(value);
    this.hide();
  }

  handleDocumentClick(event) {
    if (!this.isOpen()) {
      return;
    }
    const target = event.target;
    if (!target) {
      return;
    }
    if (this.root?.contains(target) || this.anchorElement?.contains?.(target)) {
      return;
    }
    this.hide();
  }

  handleDocumentKeydown(event) {
    if (this.isOpen() && event.key === 'Escape') {
      event.preventDefault();
      const anchorElement = this.anchorElement;
      this.hide();
      if (anchorElement?.isConnected) {
        anchorElement.focus?.();
      }
    }
  }

  requireAnchorElement(anchorElement) {
    if (!anchorElement || typeof anchorElement.getBoundingClientRect !== 'function') {
      throw new Error('[EmojiPickerController] toggle/show requires an anchor element');
    }
  }

  position(anchorElement) {
    const viewport = this.getViewportSize();
    if (
      !viewport ||
      !Number.isFinite(Number(viewport.width)) ||
      !Number.isFinite(Number(viewport.height))
    ) {
      throw new Error('[EmojiPickerController] getViewportSize must return finite width and height');
    }

    const rect = anchorElement.getBoundingClientRect();
    const pickerWidth = this.root.offsetWidth || 350;
    const pickerHeight = this.root.offsetHeight || 420;
    const margin = 8;
    const viewportWidth = Number(viewport.width);
    const viewportHeight = Number(viewport.height);
    const left = Math.min(
      Math.max(margin, rect.right - pickerWidth),
      Math.max(margin, viewportWidth - pickerWidth - margin)
    );
    let top = rect.top - pickerHeight - margin;
    if (top < margin && rect.bottom + pickerHeight + margin <= viewportHeight) {
      top = rect.bottom + margin;
    }
    top = Math.min(
      Math.max(margin, top),
      Math.max(margin, viewportHeight - pickerHeight - margin)
    );

    this.root.style.left = `${left}px`;
    this.root.style.top = `${top}px`;
  }
}
