function escapeHtmlText(html) {
  return html.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}

function requireMarked(markedLibrary) {
  if (
    !markedLibrary
    || typeof markedLibrary.parse !== 'function'
    || typeof markedLibrary.setOptions !== 'function'
    || typeof markedLibrary.Renderer !== 'function'
  ) {
    throw new Error('[Markdown] marked dependency is required');
  }
  return markedLibrary;
}

function requireDOMPurify(domPurifyLibrary) {
  if (
    !domPurifyLibrary
    || typeof domPurifyLibrary.sanitize !== 'function'
    || typeof domPurifyLibrary.addHook !== 'function'
  ) {
    throw new Error('[Markdown] DOMPurify dependency with addHook() is required');
  }
  return domPurifyLibrary;
}

function requireMarkdownPayload(payload) {
  if (!payload || typeof payload !== 'object') {
    throw new Error('[Markdown] renderMarkdown requires payload object');
  }
  if (typeof payload.text !== 'string') {
    throw new Error('[Markdown] renderMarkdown requires string text');
  }
  return payload.text;
}

function applySanitizedNodeAttributes(node) {
    if (!node || !node.tagName || typeof node.setAttribute !== 'function') {
      return;
    }

    if (node.hasAttribute('class')) {
      const tokens = node.getAttribute('class').split(/\s+/).filter((token) => /^(hljs(-[A-Za-z0-9_-]+)?|language-[A-Za-z0-9_+#.-]+|[a-z]+_+)$/.test(token));
      if (tokens.length > 0) node.setAttribute('class', tokens.join(' '));
      else node.removeAttribute('class');
    }

    if (node.tagName === 'A') {
      node.setAttribute('target', '_blank');
      node.setAttribute('rel', 'noopener noreferrer');
    }

    if (node.tagName === 'INPUT' && node.getAttribute('type') === 'checkbox') {
      node.setAttribute('disabled', '');
    }
}

function resolveHighlightLanguage(highlighter, lang) {
    const language = String(lang || '').trim();
    if (!language || typeof highlighter?.getLanguage !== 'function') {
      return null;
    }
    return highlighter.getLanguage(language) ? language : null;
}

export function createMarkdownRenderer(options = {}) {
  if (!options || typeof options !== 'object') {
    throw new Error('[Markdown] createMarkdownRenderer requires options object');
  }

  const markedLib = requireMarked(options.marked);
  const domPurify = requireDOMPurify(options.domPurify);
  const syntaxHighlighter = options.syntaxHighlighter || null;
  let initialized = false;

  function init() {
    if (initialized) {
      return;
    }

    const renderer = new markedLib.Renderer();
    renderer.html = (html) => escapeHtmlText(html);
    markedLib.setOptions({
      renderer,
      breaks: true,
      gfm: true,
      headerIds: false,
      mangle: false,
      highlight: (code, lang) => {
        const language = resolveHighlightLanguage(syntaxHighlighter, lang);
        if (syntaxHighlighter && language) {
          try { return syntaxHighlighter.highlight(code, { language }).value; }
          catch { return code; }
        }
        if (syntaxHighlighter && typeof syntaxHighlighter.highlightAuto === 'function') {
          try { return syntaxHighlighter.highlightAuto(code).value; }
          catch { return code; }
        }
        return code;
      }
    });

    domPurify.addHook('afterSanitizeAttributes', (node) => {
      applySanitizedNodeAttributes(node);
    });

    initialized = true;
  }

  function renderMarkdown(payload) {
    const text = requireMarkdownPayload(payload);
    if (!text) return '';

    init();
    const rawHtml = markedLib.parse(text);

    return domPurify.sanitize(rawHtml, {
      ALLOWED_TAGS: [
        'p', 'br', 'strong', 'b', 'em', 'i', 's', 'del', 'code', 'pre',
        'blockquote', 'ul', 'ol', 'li', 'a', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
        'table', 'thead', 'tbody', 'tr', 'th', 'td', 'hr', 'input', 'span'
      ],
      ALLOWED_ATTR: [
        'href', 'target', 'rel', 'class', 'type', 'checked', 'disabled'
      ],
      ADD_ATTR: ['target'],
      ALLOW_DATA_ATTR: false,
      FORBID_TAGS: ['style', 'script', 'iframe', 'form']
    });
  }

  return Object.freeze({
    renderMarkdown
  });
}
