import { createChatSupportServices } from '../services/createChatSupportServices.js';

export function createChatBootstrapAdapter(options = {}) {
    if (!options || typeof options !== 'object') {
      throw new Error('createChatBootstrapAdapter requires an options object');
    }

    const runtimeObject = options.runtimeObject;
    const awaitBrowserDownloadOutcome = options.awaitBrowserDownloadOutcome;
    const documentObject = options.documentObject;
    const setTimeoutFn = options.setTimeoutFn;
    const clearTimeoutFn = options.clearTimeoutFn;
    const requestAnimationFrameFn = options.requestAnimationFrameFn;
    const cancelAnimationFrameFn = options.cancelAnimationFrameFn;
    const webSocketOpenState = Number(options.webSocketOpenState);
    const chatPresentationDependencies = options.chatPresentationDependencies;
    const chatTransportDependencies = options.chatTransportDependencies;
    const socketGateway = options.socketGateway;
    const chatDTO = options.chatDTO;
    const authSessionState = options.authSessionState;
    const resolveServerAuthUrl = options.resolveServerAuthUrl;
    const getActiveVoiceSession = options.getActiveVoiceSession;
    const getNotificationDeliveryService = options.getNotificationDeliveryService;
    const getClientV2ConversationCryptoManager = options.getClientV2ConversationCryptoManager;
    const getClientV2ConversationSendReplyOwner = options.getClientV2ConversationSendReplyOwner;
    const getClientV2ConversationControlOwner = options.getClientV2ConversationControlOwner;
    const getClientV2ConversationNavigationOwner = options.getClientV2ConversationNavigationOwner;
    const getActiveConversationRoomId = options.getActiveConversationRoomId;
    const getSocket = options.getSocket;

    if (typeof awaitBrowserDownloadOutcome !== 'function') {
      throw new Error('createChatBootstrapAdapter requires function dependency: awaitBrowserDownloadOutcome');
    }
    if (!runtimeObject || typeof runtimeObject !== 'object') {
      throw new Error('createChatBootstrapAdapter requires object dependency: runtimeObject');
    }
    if (!documentObject || typeof documentObject.createElement !== 'function') {
      throw new Error('createChatBootstrapAdapter requires documentObject with createElement()');
    }
    if (typeof setTimeoutFn !== 'function') {
      throw new Error('createChatBootstrapAdapter requires function dependency: setTimeoutFn');
    }
    if (typeof clearTimeoutFn !== 'function') {
      throw new Error('createChatBootstrapAdapter requires function dependency: clearTimeoutFn');
    }
    if (typeof requestAnimationFrameFn !== 'function') {
      throw new Error('createChatBootstrapAdapter requires function dependency: requestAnimationFrameFn');
    }
    if (typeof cancelAnimationFrameFn !== 'function') {
      throw new Error('createChatBootstrapAdapter requires function dependency: cancelAnimationFrameFn');
    }
    if (!Number.isFinite(webSocketOpenState)) {
      throw new Error('createChatBootstrapAdapter requires numeric dependency: webSocketOpenState');
    }

    if (
      !chatPresentationDependencies
      || typeof chatPresentationDependencies !== 'object'
      || typeof chatPresentationDependencies.renderMarkdown !== 'function'
      || !chatPresentationDependencies.messageRenderer
      || typeof chatPresentationDependencies.messageRenderer.configure !== 'function'
      || typeof chatPresentationDependencies.messageRenderer.createMessageElement !== 'function'
      || typeof chatPresentationDependencies.messageRenderer.setCustomEmojiCatalog !== 'function'
      || typeof chatPresentationDependencies.messageRenderer.clearCustomEmojiCatalog !== 'function'
      || typeof chatPresentationDependencies.messageRenderer.clearAttachmentNotices !== 'function'
      || typeof chatPresentationDependencies.EmbedControllerClass !== 'function'
      || !chatPresentationDependencies.externalUrlPolicy
      || typeof chatPresentationDependencies.externalUrlPolicy.normalize !== 'function'
      || typeof chatPresentationDependencies.AttachmentBlobCacheClass !== 'function'
      || typeof chatPresentationDependencies.FileAttachmentControllerClass !== 'function'
      || typeof chatPresentationDependencies.MediaPlaybackControllerClass !== 'function'
      || typeof chatPresentationDependencies.EmojiPickerControllerClass !== 'function'
      || typeof chatPresentationDependencies.InputControllerClass !== 'function'
      || typeof chatPresentationDependencies.ReactionsControllerClass !== 'function'
      || typeof chatPresentationDependencies.getSyntaxHighlighter !== 'function'
      || typeof chatPresentationDependencies.getToolbarButtons !== 'function'
      || typeof chatPresentationDependencies.getOverType !== 'function'
    ) {
      throw new Error('createChatBootstrapAdapter requires chat presentation dependencies');
    }
    if (
      !chatTransportDependencies
      || typeof chatTransportDependencies !== 'object'
      || typeof chatTransportDependencies.ChatGatewayClass !== 'function'
      || typeof chatTransportDependencies.FileUploadHandlerClass !== 'function'
    ) {
      throw new Error('createChatBootstrapAdapter requires chat transport dependencies');
    }
    if (!chatDTO || typeof chatDTO.normalizeChatMessageDTO !== 'function') {
      throw new Error('createChatBootstrapAdapter requires chatDTO dependency');
    }
    if (
      !authSessionState
      || authSessionState.source !== 'client-v2-auth-session-state'
      || typeof authSessionState.getCurrentUser !== 'function'
      || typeof authSessionState.getCurrentUserId !== 'function'
      || typeof authSessionState.getAuthToken !== 'function'
    ) {
      throw new Error('createChatBootstrapAdapter requires Client V2 auth session state');
    }
    if (typeof resolveServerAuthUrl !== 'function') {
      throw new Error('createChatBootstrapAdapter requires resolveServerAuthUrl dependency');
    }
    const getActiveServerOrigin = () => new URL(resolveServerAuthUrl('/')).origin;
    if (typeof getActiveVoiceSession !== 'function') {
      throw new Error('createChatBootstrapAdapter requires getActiveVoiceSession dependency');
    }
    if (typeof getNotificationDeliveryService !== 'function') {
      throw new Error('createChatBootstrapAdapter requires getNotificationDeliveryService dependency');
    }
    if (typeof getClientV2ConversationCryptoManager !== 'function') {
      throw new Error('createChatBootstrapAdapter requires getClientV2ConversationCryptoManager dependency');
    }
    if (typeof getClientV2ConversationSendReplyOwner !== 'function') {
      throw new Error('createChatBootstrapAdapter requires getClientV2ConversationSendReplyOwner dependency');
    }
    if (typeof getClientV2ConversationControlOwner !== 'function') {
      throw new Error('createChatBootstrapAdapter requires getClientV2ConversationControlOwner dependency');
    }
    if (typeof getClientV2ConversationNavigationOwner !== 'function') {
      throw new Error('createChatBootstrapAdapter requires getClientV2ConversationNavigationOwner dependency');
    }
    if (typeof getActiveConversationRoomId !== 'function') {
      throw new Error('createChatBootstrapAdapter requires getActiveConversationRoomId dependency');
    }
    if (typeof getSocket !== 'function') {
      throw new Error('createChatBootstrapAdapter requires getSocket dependency');
    }
    if (!socketGateway || typeof socketGateway.subscribeInboundEvents !== 'function') {
      throw new Error('createChatBootstrapAdapter requires socketGateway dependency');
    }
    const renderMarkdownToHtml = (text) => chatPresentationDependencies.renderMarkdown({ text });

    const sanitizeUrl = (url) => chatPresentationDependencies.externalUrlPolicy.normalize(url);
    const authenticatedAssetPath = chatPresentationDependencies.authenticatedAssetPath || null;
    if (!authenticatedAssetPath || typeof authenticatedAssetPath.normalizeUserAvatarAssetPath !== 'function') {
      throw new Error('ChatBootstrapAdapter requires authenticatedAssetPath dependency');
    }
    const getClientV2SocketGateway = () => {
      return socketGateway;
    };
    const waitForClientV2Owner = async (ownerGetter, ownerName, timeoutMs = 10000) => {
      const readOwner = () => {
        try {
          const owner = ownerGetter();
          return { owner: owner && typeof owner === 'object' ? owner : null, error: null };
        } catch (error) {
          return { owner: null, error };
        }
      };
      const current = readOwner();
      if (current.owner) {
        return current.owner;
      }
      return await new Promise((resolve, reject) => {
        let timeoutId = null;
        const cleanup = () => {
          runtimeObject.removeEventListener('client-v2-kernel-ready', onKernelReady);
          clearTimeoutFn(timeoutId);
        };
        const onKernelReady = () => {
          const next = readOwner();
          if (next.owner) {
            cleanup();
            resolve(next.owner);
          }
        };
        timeoutId = setTimeoutFn(() => {
          cleanup();
          const last = readOwner();
          if (last.owner) {
            resolve(last.owner);
            return;
          }
          const cause = last.error ? `: ${last.error.message}` : '';
          reject(new Error(`${ownerName} was unavailable after ${timeoutMs}ms${cause}`));
        }, Math.max(0, Number(timeoutMs || 0)));
        runtimeObject.addEventListener('client-v2-kernel-ready', onKernelReady);
      });
    };

    const createGateway = () => new chatTransportDependencies.ChatGatewayClass({
      getSocket,
      getLogger: () => runtimeObject.appLogger || null,
      getCurrentUserId: () => authSessionState.getCurrentUserId(),
      getClientId: () => runtimeObject.clientId || null,
      getClientV2SocketGateway,
      getClientV2ConversationCryptoManager,
      getClientV2ConversationSendReplyOwner,
      getClientV2ConversationControlOwner,
      getClientV2ConversationNavigationOwner,
      waitForClientV2ConversationSendReplyOwner: (timeoutMs) => (
        waitForClientV2Owner(getClientV2ConversationSendReplyOwner, 'Client V2 conversation send/reply owner', timeoutMs)
      ),
      waitForClientV2ConversationControlOwner: (timeoutMs) => (
        waitForClientV2Owner(getClientV2ConversationControlOwner, 'Client V2 conversation control owner', timeoutMs)
      ),
      waitForClientV2ConversationNavigationOwner: (timeoutMs) => (
        waitForClientV2Owner(getClientV2ConversationNavigationOwner, 'Client V2 conversation navigation owner', timeoutMs)
      ),
      webSocketOpenState,
      chatDTO
    });

    return {
      createChatServices() {
        return createChatSupportServices({
          awaitBrowserDownloadOutcome,
          runtimeObject,
          documentObject,
          createGateway,
          authenticatedAssetPath,
          chatPresentationDependencies,
          chatTransportDependencies,
          authSessionState,
          getActiveVoiceSession,
          getNotificationDeliveryService,
          getClientV2ConversationCryptoManager,
          getClientV2ConversationSendReplyOwner,
          getClientV2ConversationControlOwner,
          getClientV2ConversationNavigationOwner,
          getActiveConversationRoomId,
          getActiveServerOrigin,
          resolveServerAuthUrl,
          renderMarkdownToHtml,
          sanitizeUrl,
          openExternalUrl: (url, target = '_blank') => runtimeObject.open(url, target),
          scheduleTask: (handler, delay = 0) => setTimeoutFn(handler, delay),
          cancelScheduledTask: (handle) => clearTimeoutFn(handle),
          scheduleAnimationFrame: (callback) => requestAnimationFrameFn(callback),
          cancelScheduledAnimationFrame: (handle) => cancelAnimationFrameFn(handle),
          addRuntimeEventListener: (eventName, handler) => runtimeObject.addEventListener(eventName, handler)
        });
      }
    };
}

export function initializeChatBootstrap(options = {}) {
    const adapter = createChatBootstrapAdapter(options);
    const runtimeObject = options.runtimeObject;

    runtimeObject.chatServices = adapter.createChatServices();
    console.log('[Chat] Client V2 chat services initialized');

    return runtimeObject.chatServices;
}
