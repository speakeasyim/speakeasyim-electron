import { EmojiPickerController } from './EmojiPickerController.js';

const CLIENT_V2_CONVERSATION_SEND_REPLY_OWNER = 'client-v2-conversation-send-reply-owner';

export class InputController {
  constructor(gateway, store, view, dependencies) {
    if (!dependencies || typeof dependencies !== 'object') {
      throw new Error('InputController requires a dependencies object');
    }

    const requiredFunctions = [
      'getSyntaxHighlighter',
      'getToolbarButtons',
      'getOverType',
      'getChatUI',
      'getViewportSize',
      'getScrollOffsets',
      'getActiveVoiceSession',
      'getRoomsData',
      'getCurrentRoomId',
      'getAppLogger'
    ];

    for (const dependencyName of requiredFunctions) {
      if (typeof dependencies[dependencyName] !== 'function') {
        throw new Error(`InputController requires function dependency: ${dependencyName}`);
      }
    }

    this.getAppLogger = dependencies.getAppLogger;
    this.gateway = gateway;
    this.store = store;
    this.view = view;
    this.getSyntaxHighlighter = dependencies.getSyntaxHighlighter;
    this.getToolbarButtons = dependencies.getToolbarButtons;
    this.getOverType = dependencies.getOverType;
    this.getChatUI = dependencies.getChatUI;
    this.getViewportSize = dependencies.getViewportSize;
    this.getScrollOffsets = dependencies.getScrollOffsets;
    this.getActiveVoiceSession = dependencies.getActiveVoiceSession;
    this.getRoomsData = dependencies.getRoomsData;
    this.getCurrentRoomId = dependencies.getCurrentRoomId;
    this.editor = null;
    this._pendingMentions = [];
    this._mention = { active: false, start: -1, caret: -1, query: '', list: [], index: 0 };
    this._mentionEl = null;
    this._textarea = null;
    this._emojiBtn = null;
    this._emojiPickerController = null;
    this._editorEventsInitialized = false;
    this._typingStopTimer = null;
    this._typingStopAt = 0;
    this._typingActive = false;
    this._typingLastSentAt = 0;
    this._sendButtonsBound = new WeakSet();
    this._attachmentButtonsBound = new WeakSet();
    this._setup();
  }

  static _firstNonEmptyString(values, fallback) {
    for (const value of values) {
      const text = String(value ?? '').trim();
      if (text) {
        return text;
      }
    }
    return fallback;
  }

  static _buildEditorTheme(style) {
    const getVar = (name) => String(style.getPropertyValue(name) ?? '').trim();
    const mutedText = InputController._firstNonEmptyString([
      getVar('--text-muted'),
      getVar('--text-light')
    ], '#66758a');

    return {
      name: 'speakeasy',
      colors: {
        bgPrimary: InputController._firstNonEmptyString([getVar('--input-bg')], '#fff'),
        bgSecondary: InputController._firstNonEmptyString([getVar('--bg-color')], '#f8f9fa'),
        text: InputController._firstNonEmptyString([getVar('--text-color')], '#212529'),
        textPrimary: InputController._firstNonEmptyString([getVar('--text-color')], '#212529'),
        textSecondary: mutedText,
        h1: InputController._firstNonEmptyString([getVar('--text-color')], '#212529'),
        h2: InputController._firstNonEmptyString([getVar('--text-color')], '#212529'),
        h3: InputController._firstNonEmptyString([getVar('--text-color')], '#212529'),
        strong: InputController._firstNonEmptyString([getVar('--text-color')], '#212529'),
        em: InputController._firstNonEmptyString([getVar('--text-color')], '#212529'),
        link: InputController._firstNonEmptyString([getVar('--primary-color')], '#4f74c8'),
        code: InputController._firstNonEmptyString([getVar('--text-color')], '#212529'),
        codeBg: InputController._firstNonEmptyString([getVar('--code-bg')], 'rgba(0,0,0,0.06)'),
        blockquote: mutedText,
        hr: InputController._firstNonEmptyString([getVar('--border-color')], '#dee2e6'),
        syntaxMarker: mutedText,
        syntax: mutedText,
        cursor: InputController._firstNonEmptyString([getVar('--text-color')], '#212529'),
        selection: InputController._firstNonEmptyString([getVar('--selection-color')], 'rgba(0,123,255,0.2)'),
        listMarker: mutedText,
        border: InputController._firstNonEmptyString([getVar('--border-color')], '#dee2e6'),
        hoverBg: InputController._firstNonEmptyString([getVar('--hover-bg')], '#e9ecef'),
        primary: InputController._firstNonEmptyString([getVar('--primary-color')], '#4f74c8'),
        toolbarBg: InputController._firstNonEmptyString([getVar('--bg-color')], '#f8f9fa'),
        toolbarIcon: InputController._firstNonEmptyString([getVar('--text-color')], '#212529'),
        toolbarHover: InputController._firstNonEmptyString([getVar('--hover-bg')], '#e9ecef'),
        toolbarActive: InputController._firstNonEmptyString([getVar('--primary-color')], '#4f74c8')
      }
    };
  }

  static _getPixelToolbarIcons() {
    return {
      bold: '<svg width="24" height="24" viewBox="0 0 24 24" fill="none"><path fill-rule="evenodd" clip-rule="evenodd" d="M14 4H8H6V6V11V13V18V20H8H16V18H18V13H16V11V6H14V4ZM14 6V11H8V6H14ZM8 13H16V18H8V13Z" fill="currentColor"/></svg>',
      italic: '<svg width="24" height="24" viewBox="0 0 24 24" fill="none"><path fill-rule="evenodd" clip-rule="evenodd" d="M12 4H18V6H15V10H13V6H12V4ZM11 14V10H13V14H11ZM11 14V18H12V20H6V18H9V14H11Z" fill="currentColor"/></svg>',
      strikethrough: '<svg width="24" height="24" viewBox="0 0 24 24" fill="none"><path fill-rule="evenodd" clip-rule="evenodd" d="M7 4H17H19V8H17V6H7V4ZM7 6V9H5V6H7ZM7 18H17V20H7H5V16H7V18ZM17 13H3V11H21V13H19V18H17V13Z" fill="currentColor"/></svg>',
      quote: '<svg width="24" height="24" viewBox="0 0 24 24" fill="none"><path d="M17 5L19 5L19 7L17 7L17 5ZM7 5L9 5L9 7L7 7L7 5ZM15 7L17 7L17 9L15 9L15 7ZM5 7L7 7L7 9L5 9L5 7ZM13 9L15 9L15 11L19 11L19 13L15 13L15 17L13 17L13 9ZM3 9L5 9L5 11L9 11L9 13L5 13L5 17L3 17L3 9ZM19 13L21 13L21 17L19 17L19 13ZM9 13L11 13L11 17L9 17L9 13ZM15 17L19 17L19 19L15 19L15 17ZM5 17L9 17L9 19L5 19L5 17Z" fill="currentColor"/></svg>',
      orderedList: '<svg width="24" height="24" viewBox="0 0 24 24" fill="none"><path d="M5 19H7V21H3V17H5V19ZM22 18H10V16H22V18ZM7 17H5V15H3V13H7V17ZM22 13H10V11H22V13ZM7 11H5V5H3V3H7V11ZM22 8H10V6H22V8Z" fill="currentColor"/></svg>',
      bulletList: '<svg width="24" height="24" viewBox="0 0 24 24" fill="none"><path fill-rule="evenodd" clip-rule="evenodd" d="M6 6H4V8H6V6ZM20 6H8V8H20V6ZM4 11H6V13H4V11ZM20 11H8V13H20V11ZM4 16H6V18H4V16ZM20 16H8V18H20V16Z" fill="currentColor"/></svg>',
      emoji: '<svg width="24" height="24" viewBox="0 0 24 24" fill="none"><path d="M18 22H6V20H18V22ZM6 20H4V18H6V20ZM20 20H18V18H20V20ZM4 18H2V6H4V18ZM22 18H20V6H22V18ZM15 17H9V15H15V17ZM9 15H7V13H9V15ZM17 15H15V13H17V15ZM10 10H8V8H10V10ZM16 10H14V8H16V10ZM6 6H4V4H6V6ZM20 6H18V4H20V6ZM18 4H6V2H18V4Z" fill="currentColor"/></svg>',
      attachment: '<svg width="24" height="24" viewBox="0 0 24 24" fill="none"><path d="M7 3V17H5V3H7ZM19 3V19H17V3H19ZM11 9V19H9V9H11ZM15 9V17H13V9H15ZM17 3V5H7V3H17ZM15 7V9H9V7H15ZM19 19V21H9V19H19Z" fill="currentColor"/></svg>',
      send: '<svg width="24" height="24" viewBox="0 0 24 24" fill="none"><path d="M4 19H8V21H2V13H4V19ZM12 19H8V17H12V19ZM16 17H12V15H16V17ZM20 15H16V13H20V15ZM10 13H4V11H10V13ZM22 13H20V11H22V13ZM8 5H4V11H2V3H8V5ZM20 11H16V9H20V11ZM16 9H12V7H16V9ZM12 7H8V5H12V7Z" fill="currentColor"/></svg>',
    };
  }

  static createSpeakeasyOverTypeEditor(options = {}) {
    const {
      selector,
      placeholder,
      getOverType,
      getToolbarButtons,
      getSyntaxHighlighter,
      onChange,
      onKeydown,
      minHeight = '80px',
      maxHeight = '200px',
      documentObject = document
    } = options;
    if (!selector || typeof selector !== 'string') {
      throw new Error('[InputController] createSpeakeasyOverTypeEditor requires selector');
    }
    if (typeof getOverType !== 'function') {
      throw new Error('[InputController] createSpeakeasyOverTypeEditor requires getOverType');
    }
    if (typeof getToolbarButtons !== 'function') {
      throw new Error('[InputController] createSpeakeasyOverTypeEditor requires getToolbarButtons');
    }
    if (typeof getSyntaxHighlighter !== 'function') {
      throw new Error('[InputController] createSpeakeasyOverTypeEditor requires getSyntaxHighlighter');
    }

    const OverTypeClass = getOverType();
    if (typeof OverTypeClass !== 'function') {
      throw new Error('[InputController] OverType is required');
    }

    const codeHighlighter = (code, lang) => {
      const syntaxHighlighter = getSyntaxHighlighter();
      const language = InputController._resolveHighlightLanguage(syntaxHighlighter, lang);
      if (syntaxHighlighter && language) {
        try { return syntaxHighlighter.highlight(code, { language }).value; }
        catch { return syntaxHighlighter.highlightAuto(code).value; }
      }
      if (syntaxHighlighter) {
        return syntaxHighlighter.highlightAuto(code).value;
      }
      return code;
    };

    const styleWindow = documentObject.defaultView || window;
    const style = styleWindow.getComputedStyle(documentObject.documentElement);
    const tb = getToolbarButtons() ?? {};
    const pixelIcons = InputController._getPixelToolbarIcons();
    const strikethroughBtn = {
      name: 'strikethrough',
      actionId: 'toggleStrikethrough',
      icon: pixelIcons.strikethrough,
      title: 'Strikethrough',
      action: ({ editor: ed }) => {
        const ta = ed.textarea;
        const start = ta.selectionStart;
        const end = ta.selectionEnd;
        const selected = ta.value.substring(start, end);
        const commandDocument = ta.ownerDocument || documentObject;
        if (selected.startsWith('~~') && selected.endsWith('~~') && selected.length > 4) {
          ta.setSelectionRange(start, end);
          commandDocument.execCommand('insertText', false, selected.slice(2, -2));
        } else {
          commandDocument.execCommand('insertText', false, '~~' + selected + '~~');
          if (!selected) ta.setSelectionRange(start + 2, start + 2);
        }
        ta.dispatchEvent(new Event('input', { bubbles: true }));
      }
    };
    const btn = (base, icon) => base ? { ...base, icon } : null;
    const toolbarButtons = [
      btn(tb.bold, pixelIcons.bold),
      btn(tb.italic, pixelIcons.italic),
      strikethroughBtn,
      tb.separator,
      btn(tb.quote, pixelIcons.quote),
      tb.separator,
      btn(tb.orderedList, pixelIcons.orderedList),
      btn(tb.bulletList, pixelIcons.bulletList),
    ].filter(Boolean);

    return new OverTypeClass(selector, {
      placeholder,
      autoResize: true,
      minHeight,
      maxHeight,
      toolbar: true,
      toolbarButtons,
      onChange,
      onKeydown,
      codeHighlighter,
      showStats: false,
      fontSize: '14px',
      theme: InputController._buildEditorTheme(style)
    });
  }

  _clearElement(element) {
    if (element) {
      element.replaceChildren();
    }
  }

  _createIconElement(className) {
    const icon = document.createElement('i');
    icon.className = className;
    icon.setAttribute('aria-hidden', 'true');
    return icon;
  }

  _setup() {
    const sendBtn = document.getElementById('btn_sendMessage');
    if (sendBtn) {
      this._bindSendButton(sendBtn);
    }

    // Initialize OverType editor
    this._initEditor();

    // Attach the input listeners when the controller starts.
    this._setupEditorEvents();

    // Emoji picker wiring is initialized on first button click.
    this._setupEmojiPicker();
  }

  _initEditor() {
    const container = document.getElementById('messageEditor');
    if (!container) {
      throw new Error('[InputController] #messageEditor is required');
    }
    const [editor] = InputController.createSpeakeasyOverTypeEditor({
      selector: '#messageEditor',
      placeholder: 'Type a message...',
      minHeight: '80px',
      maxHeight: '200px',
      getOverType: this.getOverType,
      getToolbarButtons: this.getToolbarButtons,
      getSyntaxHighlighter: this.getSyntaxHighlighter,
      onChange: (content) => { this._onEditorChange(content); },
      onKeydown: (event, ed) => { this._onEditorKeydown(event, ed); }
    });

    this.editor = editor;
    this._textarea = editor?.textarea || null;

    // Inject attach and emoji buttons into the OverType toolbar
    this._injectToolbarButtons();
  }

  static _resolveHighlightLanguage(highlighter, lang) {
    const language = String(lang || '').trim();
    if (!language || typeof highlighter?.getLanguage !== 'function') {
      return null;
    }
    return highlighter.getLanguage(language) ? language : null;
  }

  _injectToolbarButtons() {
    const toolbar = document.querySelector('#messageEditor .overtype-toolbar');
    if (!toolbar) return;

    const pixelEmoji = '<svg width="24" height="24" viewBox="0 0 24 24" fill="none"><path d="M18 22H6V20H18V22ZM6 20H4V18H6V20ZM20 20H18V18H20V20ZM4 18H2V6H4V18ZM22 18H20V6H22V18ZM15 17H9V15H15V17ZM9 15H7V13H9V15ZM17 15H15V13H17V15ZM10 10H8V8H10V10ZM16 10H14V8H16V10ZM6 6H4V4H6V6ZM20 6H18V4H20V6ZM18 4H6V2H18V4Z" fill="currentColor"/></svg>';
    const pixelAttach = '<svg width="24" height="24" viewBox="0 0 24 24" fill="none"><path d="M7 3V17H5V3H7ZM19 3V19H17V3H19ZM11 9V19H9V9H11ZM15 9V17H13V9H15ZM17 3V5H7V3H17ZM15 7V9H9V7H15ZM19 19V21H9V19H19Z" fill="currentColor"/></svg>';
    const pixelSend = '<svg width="24" height="24" viewBox="0 0 24 24" fill="none"><path d="M4 19H8V21H2V13H4V19ZM12 19H8V17H12V19ZM16 17H12V15H16V17ZM20 15H16V13H20V15ZM10 13H4V11H10V13ZM22 13H20V11H22V13ZM8 5H4V11H2V3H8V5ZM20 11H16V9H20V11ZM16 9H12V7H16V9ZM12 7H8V5H12V7Z" fill="currentColor"/></svg>';

    // Emoji picker button (left group, after formatting buttons)
    const emojiBtn = document.createElement('button');
    emojiBtn.id = 'btn_emojiPicker';
    emojiBtn.className = 'overtype-toolbar-button';
    emojiBtn.type = 'button';
    emojiBtn.title = 'Add emoji';
    emojiBtn.setAttribute('aria-label', 'Add emoji');
    emojiBtn.innerHTML = pixelEmoji;
    toolbar.appendChild(emojiBtn);

    // Spacer pushes remaining buttons to the right
    const spacer = document.createElement('div');
    spacer.style.flex = '1';
    toolbar.appendChild(spacer);

    // Attach file button (right group)
    const attachBtn = document.createElement('button');
    attachBtn.id = 'btn_attachFile';
    attachBtn.className = 'overtype-toolbar-button';
    attachBtn.type = 'button';
    attachBtn.title = 'Attach file';
    attachBtn.setAttribute('aria-label', 'Attach file');
    attachBtn.innerHTML = pixelAttach;
    toolbar.appendChild(attachBtn);
    this._bindAttachmentButton(attachBtn);

    // Move send button into toolbar (right group)
    const sendBtn = document.getElementById('btn_sendMessage');
    if (sendBtn) {
      this._bindSendButton(sendBtn);
      sendBtn.innerHTML = pixelSend;
      sendBtn.className = 'overtype-toolbar-button';
      sendBtn.style.cssText = '';
      toolbar.appendChild(sendBtn);
    }
  }

  _bindSendButton(sendBtn) {
    if (!sendBtn || this._sendButtonsBound.has(sendBtn)) {
      return;
    }

    this._markConversationSendReplyOwner(sendBtn);
    sendBtn.addEventListener('click', (event) => {
      event.preventDefault();
      this._send().catch((error) => this._showSendError(error));
    });
    this._sendButtonsBound.add(sendBtn);
  }

  _bindAttachmentButton(attachBtn) {
    if (!attachBtn || this._attachmentButtonsBound.has(attachBtn)) {
      return;
    }

    this._markConversationSendReplyOwner(attachBtn);
    attachBtn.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      this._triggerFileUpload();
    });
    this._attachmentButtonsBound.add(attachBtn);
  }

  _triggerFileUpload() {
    const chatUI = this.getChatUI();
    if (!chatUI || typeof chatUI !== 'object') {
      throw new Error('[InputController] ChatUI dependency is required for file upload');
    }
    if (!chatUI.fileUploadHandler || typeof chatUI.fileUploadHandler.triggerUpload !== 'function') {
      throw new Error('[InputController] ChatUI fileUploadHandler.triggerUpload is required');
    }
    chatUI.fileUploadHandler.triggerUpload();
  }

  _showSendError(error) {
    const message = error?.message || String(error);
    const textarea = this._getTextarea();
    if (textarea?.dataset) {
      textarea.dataset.lastSendError = message;
    }
    let status = document.getElementById('messageComposerStatus');
    const editor = document.getElementById('messageEditor');
    if (!status && editor?.parentNode) {
      status = document.createElement('div');
      status.id = 'messageComposerStatus';
      status.className = 'message-composer-status';
      editor.parentNode.insertBefore(status, editor.nextSibling);
    }
    if (status) {
      status.textContent = message;
      status.dataset.state = 'error';
    }
  }

  _setupEditorEvents() {
    if (this._editorEventsInitialized) {
      return;
    }

    const editorHost = document.getElementById('messageEditor');
    if (!editorHost) {
      throw new Error('[InputController] #messageEditor is required for composer event delegation');
    }
    const ta = this._getTextarea();
    if (ta) {
      this._markConversationSendReplyOwner(ta);
    }
    // Keep the typing listener active across input updates.
    const isComposerTarget = (event) => Boolean(event?.target?.matches?.('.overtype-input'));

    // Encrypted ephemeral typing indicator
    editorHost.addEventListener('input', (event) => {
      if (!isComposerTarget(event)) return;
      this._handleTypingInput();
    }, true);

    editorHost.addEventListener('keydown', (event) => {
      if (!isComposerTarget(event)) return;
      const handled = this._onEditorKeydown(event, this.editor);
      if (handled) {
        event.stopImmediatePropagation();
      }
    }, true);

    // Mention triggers on click/blur (blur does not bubble: use capture)
    editorHost.addEventListener('click', (event) => {
      if (!isComposerTarget(event)) return;
      this._maybeTriggerMention();
    }, true);
    editorHost.addEventListener('blur', (event) => {
      if (!isComposerTarget(event)) return;
      this._hideMention();
    }, true);

    // Paste handling for file attachments
    editorHost.addEventListener('paste', (e) => {
      if (!isComposerTarget(e)) return;
      const items = e.clipboardData?.items;
      if (!items) return;
      for (const item of items) {
        if (item.kind === 'file') {
          // Delegate to ChatUI/FileAttachmentController
          const chatUI = this.getChatUI();
          if (chatUI?.handlePasteEvent) {
            chatUI.handlePasteEvent(e);
          }
          return;
        }
      }
    });

    // Drag-and-drop for files onto the editor
    editorHost.addEventListener('dragover', (e) => {
      if (!isComposerTarget(e)) return;
      if (e.dataTransfer?.types?.includes('Files')) {
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
      }
    });

    this._editorEventsInitialized = true;
  }

  _handleTypingInput() {
    if (!this._getComposerText().trim()) {
      this._stopTypingNow();
      return;
    }

    this._typingStopAt = Date.now() + 1500;
    if (!this._typingActive) {
      this._typingActive = true;
      this._sendTypingState(true);
      this._typingLastSentAt = Date.now();
    } else if (Date.now() - this._typingLastSentAt >= 4000) {
      // Watchers expire typing rows 6s after the last received event
      // (TYPING_ROW_STALE_MS in createConversationRenderer); refresh below
      // that so continuous typing doesn't flicker off mid-message.
      this._sendTypingState(true);
      this._typingLastSentAt = Date.now();
    }

    if (!this._typingStopTimer) {
      this._typingStopTimer = setTimeout(() => this._scheduleTypingStopCheck(), 1500);
    }
  }

  _scheduleTypingStopCheck() {
    this._typingStopTimer = null;
    const remainingMs = this._typingStopAt - Date.now();
    if (remainingMs > 0) {
      this._typingStopTimer = setTimeout(() => this._scheduleTypingStopCheck(), remainingMs);
      return;
    }

    if (this._typingActive) {
      this._typingActive = false;
      this._sendTypingState(false);
    }
  }

  _sendTypingState(isTyping) {
    const roomId = (this.getCurrentRoomId() || '');
    if (!roomId) {
      this.getAppLogger()?.client?.debug?.('[InputController] Skipped typing state: no current room', { isTyping });
      return;
    }
    if (typeof this.gateway.isRequestReady === 'function' && !this.gateway.isRequestReady()) {
      // Typing is best-effort presence; a detached/disconnected transport is an
      // expected state during reconnects, not an error to surface.
      this.getAppLogger()?.client?.debug?.('[InputController] Skipped typing state: transport not ready', { isTyping });
      return;
    }
    Promise.resolve()
      .then(() => this.gateway.sendTyping({ roomId, isTyping }))
      .catch((error) => {
        this.getAppLogger()?.client?.error?.('[InputController] Failed to send typing state', {
          roomId,
          isTyping,
          error: error?.message || String(error),
          code: error?.code || null
        });
      });
  }

  cancelPendingTyping() {
    if (this._typingStopTimer) {
      clearTimeout(this._typingStopTimer);
      this._typingStopTimer = null;
    }
    this._typingStopAt = 0;
    this._typingActive = false;
  }

  _stopTypingNow() {
    if (this._typingStopTimer) {
      clearTimeout(this._typingStopTimer);
      this._typingStopTimer = null;
    }
    this._typingStopAt = 0;

    if (!this._typingActive) {
      return;
    }

    this._typingActive = false;
    this._sendTypingState(false);
  }

  _getTextarea() {
    if (this._textarea?.isConnected) return this._textarea;
    if (this.editor?.textarea) {
      this._textarea = this.editor.textarea;
      return this._textarea;
    }
    this._textarea = document.querySelector('#messageEditor .overtype-input');
    return this._textarea;
  }

  _markConversationSendReplyOwner(element) {
    if (!element) {
      return;
    }
    element.dataset.clientV2Owner = CLIENT_V2_CONVERSATION_SEND_REPLY_OWNER;
    element.dataset.renderOwner = CLIENT_V2_CONVERSATION_SEND_REPLY_OWNER;
  }

  _getComposerText() {
    const ta = this._getTextarea();
    if (ta?.isConnected) {
      return String(ta.value ?? '');
    }
    if (this.editor && typeof this.editor.getValue === 'function') {
      return String(this.editor.getValue() ?? '');
    }
    return '';
  }

  _clearComposer() {
    const ta = this._getTextarea();
    if (this.editor?.textarea?.isConnected && this.editor.textarea === ta) {
      this.editor.setValue('');
    } else if (ta?.isConnected) {
      ta.value = '';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    } else if (this.editor && typeof this.editor.setValue === 'function') {
      this.editor.setValue('');
    }
    this._pendingMentions = [];
    this._hideMention();
  }

  _onEditorChange(content) {
    this._maybeTriggerMention();
  }

  _onEditorKeydown(event, ed) {
    // Enter without Shift sends the message
    if (event.key === 'Enter' && !event.shiftKey && !event.metaKey && !event.ctrlKey) {
      // If mention menu is open, choose the current selection
      if (this._mention.active && this._mention.list.length) {
        event.preventDefault();
        this._applyMentionSelection(this._mention.index);
        return true;
      }
      event.preventDefault();
      this._send().catch((error) => this._showSendError(error));
      return true;
    }

    // Navigation within mention list
    if (this._mention.active && this._mention.list.length) {
      if (event.key === 'ArrowDown') { event.preventDefault(); this._moveMention(1); return true; }
      else if (event.key === 'ArrowUp') { event.preventDefault(); this._moveMention(-1); return true; }
      else if (event.key === 'Escape') { this._hideMention(); }
    }

    return false;
  }

  async _send() {
    const text = this._getComposerText().trim();
    if (!text) return null;
    const mentions = this._extractMentions(text);
    const metadata = { timestamp: Date.now(), mentions };
    const roomId = (this.getCurrentRoomId() || '');
    if (!roomId) {
      throw new Error('[InputController] send requires roomId');
    }
    // Clear the composer immediately: the message renders as a pending row and
    // reconciles (or surfaces a failure) via the conversation state.
    this._stopTypingNow();
    this._clearComposer();
    const status = document.getElementById('messageComposerStatus');
    if (status) {
      status.textContent = '';
      status.dataset.state = '';
    }
    return await this.gateway.sendMessage({
      roomId,
      message: text,
      metadata
    });
  }

  _insertEmoji(emoji) {
    if (!emoji) return;
    const ta = this._getTextarea();
    if (!ta) return;
    const start = ta.selectionStart || 0;
    const end = ta.selectionEnd || start;
    const commandDocument = ta.ownerDocument || document;
    // Use execCommand to support undo
    ta.focus();
    ta.setSelectionRange(start, end);
    commandDocument.execCommand('insertText', false, emoji);
    // Trigger OverType update
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  }

  _setupEmojiPicker() {
    if (!this._emojiBtn?.isConnected) {
      this._emojiBtn = document.getElementById('btn_emojiPicker');
    }
    if (!this._emojiBtn || this._emojiBtn.dataset.inputControllerBound === '1') {
      return;
    }

    this._emojiBtn.dataset.inputControllerBound = '1';
    this._emojiBtn.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      this._toggleEmojiPickerFromButton().catch((error) => {
        console.error('[InputController] Failed to open emoji picker', error);
        this._showSendError(error);
      });
    });
  }

  async _toggleEmojiPickerFromButton() {
    this._getEmojiPickerController().toggle(this._emojiBtn);
    void this.getChatUI().requestCustomEmojiCatalogRefresh();
  }

  _getEmojiPickerController() {
    if (this._emojiPickerController) {
      return this._emojiPickerController;
    }

    this._emojiPickerController = new EmojiPickerController({
      documentObject: document,
      getViewportSize: this.getViewportSize,
      getCustomEmojiCatalog: () => this._getCustomEmojiCatalogForPicker(),
      getCustomEmojiCatalogStatus: () => this.getChatUI().customEmojiCatalogStatus,
      retryCustomEmojiCatalog: () => this.getChatUI().requestCustomEmojiCatalogRefresh({ force: true }),
      subscribeCustomEmojiCatalog: listener => this.getChatUI().subscribeCustomEmojiCatalog(listener),
      hydrateAuthenticatedImagesWithin: (rootElement) => this._hydrateEmojiPickerImages(rootElement),
      onInsert: (value) => {
        this._insertEmoji(value);
        this._getTextarea()?.focus();
      }
    });
    return this._emojiPickerController;
  }

  _getCustomEmojiCatalogForPicker() {
    const chatUI = this.getChatUI();
    if (!chatUI || typeof chatUI !== 'object') {
      throw new Error('[InputController] ChatUI dependency is required for custom emoji catalog');
    }
    if (!Array.isArray(chatUI.customEmojiCatalog)) {
      throw new Error('[InputController] ChatUI customEmojiCatalog must be an array');
    }
    if (typeof chatUI.getAuthenticatedAssetPath !== 'function') {
      throw new Error('[InputController] ChatUI getAuthenticatedAssetPath is required for custom emoji catalog');
    }
    const helper = chatUI.getAuthenticatedAssetPath();
    if (!helper || typeof helper.normalizeCustomEmojiAssetPath !== 'function') {
      throw new Error('[InputController] AuthenticatedAssetPath.normalizeCustomEmojiAssetPath is required');
    }

    return chatUI.customEmojiCatalog
      .filter(emoji => emoji.retired === false)
      .map((emoji) => {
        const shortcode = String(emoji?.shortcode || '').trim().toLowerCase();
        const contentUrl = helper.normalizeCustomEmojiAssetPath(emoji?.contentUrl);
        if (!contentUrl) {
          return null;
        }
        return { shortcode, contentUrl, retired: false };
      })
      .filter(Boolean);
  }

  _hydrateEmojiPickerImages(rootElement) {
    const chatUI = this.getChatUI();
    if (!chatUI || typeof chatUI.loadAuthenticatedImagesWithin !== 'function') {
      throw new Error('[InputController] ChatUI loadAuthenticatedImagesWithin is required for custom emoji picker images');
    }
    void chatUI.loadAuthenticatedImagesWithin(rootElement);
  }

  // ===== Mention helpers =====
  _buildMentionDropdown() {
    if (this._mentionEl) return;
    const el = document.createElement('div');
    el.id = 'mentionDropdown';
    Object.assign(el.style, {
      position: 'absolute', zIndex: 9999, background: 'var(--fieldset-bg)',
      border: '1px solid var(--border-color)', color: 'var(--text-color)',
      display: 'none', minWidth: '180px', maxHeight: '180px', overflowY: 'auto',
      boxShadow: '0 2px 6px rgba(0,0,0,0.2)'
    });
    document.body.appendChild(el);
    this._mentionEl = el;
  }

  _getKnownUsers() {
    const users = new Map();

    const addUser = (userId, displayName) => {
      const id = (userId ?? '');
      const name = String(displayName ?? '').trim();
      if (id && name && !users.has(id)) {
        users.set(id, { id, name });
      }
    };

    const rc = this.getActiveVoiceSession();
    const stateManager = rc?.stateManager ?? null;
    const voicePeers = typeof stateManager?.getAllPeers === 'function' ? stateManager.getAllPeers() : [];
    if (!Array.isArray(voicePeers)) {
      throw new Error('[InputController] Active voice session peers must be an array');
    }
    for (const peer of voicePeers) {
      addUser(peer?.userId, peer?.displayName);
    }

    const rooms = this.getRoomsData();
    if (!Array.isArray(rooms)) {
      throw new Error('[InputController] rooms data must be an array');
    }
    for (const room of rooms) {
      const peers = room?.peers ?? [];
      if (!Array.isArray(peers)) {
        throw new Error('[InputController] room peers must be an array');
      }
      for (const peer of peers) {
        addUser(peer?.userId, peer?.displayName);
      }
    }

    const roomId = this.getCurrentRoomId();
    if (roomId && this.store) {
      const msgs = this.store.getMessages(String(roomId));
      for (const message of msgs) {
        addUser(message?.userId, message?.userDisplayName);
      }
    }
    return Array.from(users.values());
  }

  _maybeTriggerMention() {
    const ta = this._getTextarea();
    if (!ta) return;
    const pos = ta.selectionStart || 0;
    const val = ta.value;
    let start = pos - 1;
    while (start >= 0 && !['\n','\r',' '].includes(val[start])) start--;
    const wordStart = start + 1;
    const token = val.substring(wordStart, pos);
    if (token.startsWith('@')) {
      const query = token.substring(1).toLowerCase();
      const list = this._getKnownUsers().filter(u => u.name.toLowerCase().includes(query));
      this._mention = { active: true, start: wordStart, caret: pos, query, list, index: 0 };
      this._renderMentionDropdown();
    } else {
      this._hideMention();
    }
  }

  _renderMentionDropdown() {
    if (!this._mentionEl) {
      this._buildMentionDropdown();
    }
    const ta = this._getTextarea();
    if (!ta || !this._mentionEl) return;
    const list = this._mention.list;
    if (!this._mention.active || list.length === 0) { this._hideMention(); return; }
    this._clearElement(this._mentionEl);
    list.forEach((u, idx) => {
      const item = document.createElement('div');
      item.textContent = u.name;
      item.dataset.index = String(idx);
      item.style.padding = '6px 8px';
      item.style.cursor = 'pointer';
      item.style.background = (idx === this._mention.index) ? 'var(--tab-hover-bg)' : 'transparent';
      item.addEventListener('mouseenter', () => { this._mention.index = idx; this._renderMentionDropdown(); });
      item.addEventListener('mousedown', (e) => { e.preventDefault(); this._applyMentionSelection(idx); });
      this._mentionEl.appendChild(item);
    });
    const rect = ta.getBoundingClientRect();
    const offsets = this.getScrollOffsets();
    this._mentionEl.style.left = `${rect.left + offsets.x}px`;
    this._mentionEl.style.top = `${rect.bottom + offsets.y + 2}px`;
    this._mentionEl.style.display = 'block';
  }

  _moveMention(delta) { const n = this._mention.list.length; this._mention.index = (this._mention.index + delta + n) % n; this._renderMentionDropdown(); }

  _applyMentionSelection(idx) {
    const ta = this._getTextarea();
    if (!ta) return;
    const user = this._mention.list[idx];
    if (!user) return;
    const before = ta.value.substring(0, this._mention.start);
    const after = ta.value.substring(this._mention.caret);
    const insertion = `@${user.name} `;
    ta.value = before + insertion + after;
    const cursor = (before + insertion).length;
    ta.setSelectionRange(cursor, cursor);
    ta.focus();
    // Trigger OverType preview update
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    this._pendingMentions = this._pendingMentions ?? [];
    if (!this._pendingMentions.find(m => m.id === user.id)) this._pendingMentions.push(user);
    this._hideMention();
  }

  _hideMention() { if (this._mentionEl) this._mentionEl.style.display = 'none'; this._mention.active = false; }

  _extractMentions(text) {
    const picked = (this._pendingMentions ?? []).map(m => m.id);
    if (picked.length) return picked;
    const users = this._getKnownUsers();
    const set = new Set();
    const regex = /@([A-Za-z0-9_\-\.]+)/g;
    let match;
    while ((match = regex.exec(text)) !== null) {
      const name = match[1].trim().toLowerCase();
      let found = users.find(u => u.name.toLowerCase() === name);
      if (!found) {
        found = users.find(u => u.name.toLowerCase().startsWith(name));
      }
      if (found) set.add(found.id);
    }
    return Array.from(set);
  }

  /** Called by ThemeManager when the theme changes to update OverType colors */
  updateEditorTheme() {
    if (!this.editor) return;
    const style = getComputedStyle(document.documentElement);
    this.editor.setTheme(InputController._buildEditorTheme(style));
  }
}
