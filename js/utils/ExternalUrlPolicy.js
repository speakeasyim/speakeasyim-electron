export const ExternalUrlPolicy = Object.freeze({
    _hasControlCharacters(value) {
      for (let index = 0; index < value.length; index += 1) {
        const code = value.charCodeAt(index);
        if (code <= 0x1f || code === 0x7f) {
          return true;
        }
      }
      return false;
    },

    _looksLikeAbsoluteHost(value) {
      const authority = String(value).trim().split('/')[0];
      if (!authority) {
        return false;
      }

      if (authority.startsWith('[')) {
        return authority.includes(']');
      }

      const host = authority.split('@').pop().split(':')[0].toLowerCase();
      return (
        host.includes('.')
        || host === 'localhost'
      );
    },

    _parseHttpUrl(candidate) {
      let parsed;
      try {
        parsed = new URL(candidate);
      } catch (_) {
        return null;
      }

      if (
        (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
        || !parsed.hostname
        || parsed.username
        || parsed.password
      ) {
        return null;
      }

      return parsed;
    },

    normalize(url) {
      if (!url || typeof url !== 'string') return null;
      const trimmed = url.trim();
      if (!trimmed || this._hasControlCharacters(trimmed) || trimmed.includes('\\')) return null;
      if (
        trimmed.startsWith('//')
        || trimmed.startsWith('/')
        || trimmed.startsWith('./')
        || trimmed.startsWith('../')
        || trimmed.startsWith('#')
        || trimmed.startsWith('?')
      ) {
        return null;
      }

      const parsed = this._parseHttpUrl(trimmed)
        || (this._looksLikeAbsoluteHost(trimmed) ? this._parseHttpUrl(`https://${trimmed}`) : null);
      return parsed ? parsed.toString() : null;
    }
});
