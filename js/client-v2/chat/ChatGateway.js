import { assertEndPendingPrivateRoomInviteRequest, assertPrivateRoomPendingInvitePageRequest } from '../../../shared/chatDtoContract.mjs';
import { assertPendingPrivateRoomInvitePageRequest } from '../../../shared/chatDtoContract.mjs';
import { normalizePrivateRoomReservationRequest } from '../../../shared/roomDtoContract.mjs';

export class ChatGateway {
  constructor(options) {
    if (!options || typeof options !== 'object') {
      throw new Error('ChatGateway requires an options object');
    }

    const requiredFunctions = [
      'getSocket',
      'getClientV2SocketGateway',
      'getClientV2ConversationCryptoManager',
      'getClientV2ConversationSendReplyOwner',
      'getClientV2ConversationControlOwner',
      'getClientV2ConversationNavigationOwner',
      'waitForClientV2ConversationSendReplyOwner',
      'waitForClientV2ConversationControlOwner',
      'waitForClientV2ConversationNavigationOwner'
    ];

    for (const dependencyName of requiredFunctions) {
      if (typeof options[dependencyName] !== 'function') {
        throw new Error(`ChatGateway requires function option: ${dependencyName}`);
      }
    }

    if (!options.chatDTO || typeof options.chatDTO.normalizeChatMessageEditedDTO !== 'function') {
      throw new Error('ChatGateway requires canonical chatDTO');
    }
    const webSocketOpenState = Number(options.webSocketOpenState);
    if (!Number.isFinite(webSocketOpenState)) {
      throw new Error('ChatGateway requires numeric option: webSocketOpenState');
    }

    this.getSocket = options.getSocket;
    this.getClientV2SocketGateway = options.getClientV2SocketGateway;
    this.getClientV2ConversationCryptoManager = options.getClientV2ConversationCryptoManager;
    this.getClientV2ConversationSendReplyOwner = options.getClientV2ConversationSendReplyOwner;
    this.getClientV2ConversationControlOwner = options.getClientV2ConversationControlOwner;
    this.getClientV2ConversationNavigationOwner = options.getClientV2ConversationNavigationOwner;
    this.waitForClientV2ConversationSendReplyOwner = options.waitForClientV2ConversationSendReplyOwner;
    this.waitForClientV2ConversationControlOwner = options.waitForClientV2ConversationControlOwner;
    this.waitForClientV2ConversationNavigationOwner = options.waitForClientV2ConversationNavigationOwner;
    this.webSocketOpenState = webSocketOpenState;
    this.chatDTO = options.chatDTO;
    this.roomId = null;
    this.joinedRooms = new Set();
  }

  // Public API
  isConnected() {
    const socket = this.getSocket();
    return !!socket && socket.readyState === this.webSocketOpenState;
  }

  isRequestReady() {
    const socketGateway = this.getClientV2SocketGateway();
    const gatewayState = typeof socketGateway.getState === 'function'
      ? socketGateway.getState()
      : null;
    return this.isConnected() && gatewayState?.attached === true;
  }

  async waitForRequestReady(timeoutMs = 10000) {
    if (this.isRequestReady()) {
      return true;
    }

    const socketGateway = this.getClientV2SocketGateway();
    if (typeof socketGateway.subscribe !== 'function') {
      throw new Error('ChatGateway requires a socket gateway with subscribe()');
    }

    return await new Promise((resolve) => {
      let settled = false;
      let unsubscribe = null;
      const finish = (ready) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timeoutId);
        unsubscribe?.();
        resolve(ready);
      };
      const timeoutId = setTimeout(() => finish(false), Math.max(0, Number(timeoutMs ?? 0)));
      unsubscribe = socketGateway.subscribe(() => {
        if (this.isRequestReady()) {
          finish(true);
        }
      });
      if (settled) {
        unsubscribe();
      }
    });
  }

  _requestTransportUnavailableError(methodName) {
    return Object.assign(new Error(`Client V2 socket transport is unavailable for ${methodName}`), {
      code: 'CLIENT_V2_SOCKET_TRANSPORT_UNAVAILABLE'
    });
  }

  _setLocalRoom(roomId) {
    const normalizedRoomId = (roomId ?? '');
    if (!normalizedRoomId) {
      throw new Error('ChatGateway requires roomId');
    }
    this.roomId = normalizedRoomId;
    this.joinedRooms.add(normalizedRoomId);
    return normalizedRoomId;
  }

  async _getControlOwner() {
    const owner = await this.waitForClientV2ConversationControlOwner(10000);
    if (!owner || typeof owner !== 'object') {
      throw new Error('Client V2 conversation control owner is unavailable');
    }
    return owner;
  }

  async _getSendReplyOwner() {
    const owner = await this.waitForClientV2ConversationSendReplyOwner(10000);
    if (!owner || typeof owner !== 'object') {
      throw new Error('Client V2 conversation send/reply owner is unavailable');
    }
    return owner;
  }

  async _getNavigationOwner() {
    const owner = await this.waitForClientV2ConversationNavigationOwner(10000);
    if (!owner || typeof owner !== 'object') {
      throw new Error('Client V2 conversation navigation owner is unavailable');
    }
    return owner;
  }

  async _runControl(methodName, ...args) {
    if (!['editMessage', 'deleteMessage', 'addReaction', 'removeReaction', 'uploadFile', 'deleteFileAttachment', 'votePoll'].includes(methodName)) {
      const requestReady = await this.waitForRequestReady(10000);
      if (!requestReady) throw this._requestTransportUnavailableError(methodName);
    }
    const owner = await this._getControlOwner();
    const method = owner[methodName];
    if (typeof method !== 'function') {
      throw new Error(`Client V2 conversation control owner missing method: ${methodName}`);
    }
    return await method(...args);
  }

  async _runSendReply(methodName, ...args) {
    const owner = await this._getSendReplyOwner();
    const method = owner[methodName];
    if (typeof method !== 'function') {
      throw new Error(`Client V2 conversation send/reply owner missing method: ${methodName}`);
    }
    return await method(...args);
  }

  async joinRoomConversationSilently({ roomId } = {}) {
    const normalizedRoomId = (roomId ?? '');
    if (!normalizedRoomId) {
      throw new Error('ChatGateway requires roomId');
    }
    this.joinedRooms.add(normalizedRoomId);
    const owner = await this._getNavigationOwner();
    if (typeof owner.joinRoomConversationSilently !== 'function') {
      throw new Error('Client V2 conversation navigation owner missing method: joinRoomConversationSilently');
    }
    return await owner.joinRoomConversationSilently({ roomId: normalizedRoomId });
  }

  async openConversation({ roomId, roomName, kind, limit = 50, timeoutMs } = {}) {
    const normalizedRoomId = (roomId ?? '');
    if (!normalizedRoomId) {
      throw new Error('ChatGateway.openConversation requires roomId');
    }
    const requestReady = await this.waitForRequestReady(10000);
    if (!requestReady) {
      throw this._requestTransportUnavailableError('openConversation');
    }
    this._setLocalRoom(normalizedRoomId);
    const owner = await this._getNavigationOwner();
    if (typeof owner.openConversation !== 'function') {
      throw new Error('Client V2 conversation navigation owner missing method: openConversation');
    }
    return await owner.openConversation({
      roomId: normalizedRoomId,
      roomName,
      kind,
      limit,
      timeoutMs
    });
  }

  setActiveRoom(roomId) {
    return this._setLocalRoom(roomId);
  }

  async getMessageHistory({ roomId, limit = 50, before = null } = {}) {
    return await this._runControl('loadHistory', {
      roomId,
      limit,
      anchorMessageId: before,
      returnShape: 'array'
    });
  }

  async requestHistory({ roomId, limit = 50, before = null } = {}) {
    return await this._runControl('loadHistory', {
      roomId,
      limit,
      anchorMessageId: before,
      returnShape: 'wrapped'
    });
  }

  async sendMessage({ roomId, message, metadata = {} } = {}) {
    const result = await this._runSendReply('sendMessage', {
      roomId,
      text: message,
      metadata
    });
    if (result?.status === 'queued' || result?.status === 'indeterminate' || result?.outcome === 'refused') return result;
    return result?.message ?? null;
  }

  async editMessage({ roomId, messageId, message, metadata = {} } = {}) {
    return await this._runControl('editMessage', {
      roomId,
      messageId,
      text: message,
      metadata
    });
  }

  async deleteMessage({ roomId, messageId } = {}) {
    return await this._runControl('deleteMessage', { roomId, messageId });
  }

  async addReaction({ roomId, messageId, reaction } = {}) {
    return await this._runControl('addReaction', { roomId, messageId, reaction });
  }

  async removeReaction({ roomId, messageId, reaction } = {}) {
    return await this._runControl('removeReaction', { roomId, messageId, reaction });
  }

  async sendTyping({ roomId, isTyping } = {}) {
    return await this._runControl('setConversationTyping', { roomId, isTyping });
  }

  async sendTypingIndicator(payload = {}) {
    return await this.sendTyping(payload);
  }

  async getUnreadCounts({ roomIds } = {}) {
    const owner = await this._getNavigationOwner();
    if (typeof owner.getUnreadCounts !== 'function') {
      throw new Error('Client V2 conversation navigation owner missing method: getUnreadCounts');
    }
    return await owner.getUnreadCounts({ roomIds });
  }

  async markAsRead({ roomId, lastReadMessageId = null } = {}) {
    const owner = await this._getNavigationOwner();
    if (typeof owner.markAsRead !== 'function') {
      throw new Error('Client V2 conversation navigation owner missing method: markAsRead');
    }
    return await owner.markAsRead({ roomId, lastReadMessageId });
  }

  async requestLinkPreview({ roomId, messageId, url } = {}) {
    const response = await this._runControl('requestLinkPreview', { roomId, messageId, url });
    return this.chatDTO.normalizeLinkPreviewResponseDTO(response);
  }

  async uploadFileAttachment(uploadData) {
    return await this._runControl('uploadFile', uploadData);
  }

  async uploadFile(uploadData) {
    return await this.uploadFileAttachment(uploadData);
  }

  async listMessageAttachments({ roomId, messageId } = {}) {
    const response = await this._runControl('listMessageAttachments', { roomId, messageId });
    return this.chatDTO.normalizeMessageAttachmentListDTO(response);
  }

  async deleteFileAttachment({ roomId, messageId, fileId } = {}) {
    return this.chatDTO.normalizeMessageAttachmentDeletedDTO(
      await this._runControl('deleteFileAttachment', { roomId, messageId, fileId })
    );
  }

  // ---- User search / presence ----
  async searchUsers(query, limit = 10) {
    return await this._runControl('searchUsers', query, limit);
  }

  async searchPrivateRoomAddCandidates({ roomId, query, limit = 10 } = {}) {
    return await this._runControl('searchPrivateRoomAddCandidates', { roomId, query, limit });
  }

  async endPendingPrivateRoomInvite(payload) {
    return await this._runControl('endPendingPrivateRoomInvite', assertEndPendingPrivateRoomInviteRequest(payload));
  }
  async listPrivateRoomPendingInvites(payload) {
    return await this._runControl('listPrivateRoomPendingInvites', assertPrivateRoomPendingInvitePageRequest(payload));
  }

  async listPendingPrivateRoomInvites(pageRequest) {
    return await this._runControl(
      'listPendingPrivateRoomInvites',
      assertPendingPrivateRoomInvitePageRequest(
        pageRequest,
        '[ClientV2] ChatGateway pending invite page request'
      )
    );
  }

  async joinPendingPrivateRoomInvite({ roomId, authorizationId } = {}) {
    return await this._runControl('joinPendingPrivateRoomInvite', { roomId, authorizationId });
  }

  async invitePrivateRoomMembers({ roomId, targetUserIds } = {}) {
    return await this._runControl('invitePrivateRoomMembers', { roomId, targetUserIds });
  }

  async preparePrivateRoomPurge({ roomId } = {}) {
    return await this._runControl('preparePrivateRoomPurge', { roomId });
  }

  async confirmPrivateRoomPurge({ roomId, purgeOperationId, proof } = {}) {
    return await this._runControl('confirmPrivateRoomPurge', { roomId, purgeOperationId, proof });
  }

  async getOnlineUsers(options = {}) {
    return await this._runControl('getOnlineUsers', options);
  }

  async createForumRoom({ name, maxFileSize = null } = {}) {
    return await this._runControl('createForumRoom', { name, maxFileSize });
  }

  async reservePrivateConversation(request) {
    return await this._runControl(
      'reservePrivateConversation',
      normalizePrivateRoomReservationRequest(
        request,
        '[ClientV2] ChatGateway reservePrivateConversation request'
      )
    );
  }

  async createReservedRoomAdmissionAuthorizationChallenges(payload = {}) {
    return await this._runControl('createReservedRoomAdmissionAuthorizationChallenges', payload);
  }

  async storeReservedRoomAdmissionAuthorizations(payload = {}) {
    return await this._runControl('storeReservedRoomAdmissionAuthorizations', payload);
  }

  async createPrivateRoomAdmissionAuthorizationChallenges(payload = {}) {
    return await this._runControl('createPrivateRoomAdmissionAuthorizationChallenges', payload);
  }

  async addPrivateRoomMember(payload = {}) {
    return await this._runControl('addPrivateRoomMember', payload);
  }

  async getForumSnapshot({ roomId } = {}) {
    return await this._runControl('getForumSnapshot', { roomId });
  }

  async createForumBoard(payload = {}) {
    return await this._runControl('createForumBoard', payload);
  }

  async updateForumBoard(payload = {}) {
    return await this._runControl('updateForumBoard', payload);
  }

  async deleteForumBoard(payload = {}) {
    return await this._runControl('deleteForumBoard', payload);
  }

  async createForumThread(payload = {}) {
    return await this._runControl('createForumThread', payload);
  }

  async updateForumThread(payload = {}) {
    return await this._runControl('updateForumThread', payload);
  }

  async deleteForumThread(payload = {}) {
    return await this._runControl('deleteForumThread', payload);
  }

  async getForumThreadSnapshot(payload = {}) {
    return await this._runControl('getForumThreadSnapshot', payload);
  }

  async loadForumThreadHistory(payload = {}) {
    return await this._runControl('loadForumThreadHistory', payload);
  }

  async createForumReply(payload = {}) {
    return await this._runControl('createForumReply', payload);
  }

  async createForumPollReply(payload = {}) {
    return await this._runControl('createForumPollReply', payload);
  }

  async markForumThreadRead(payload = {}) {
    return await this._runControl('markForumThreadRead', payload);
  }

  async getForumUnreadCounts(payload = {}) {
    return await this._runControl('getForumUnreadCounts', payload);
  }

  // ---- Polls ----
  async createPoll(payload = {}) {
    return await this._runSendReply('createPoll', payload);
  }

  async votePoll(options = {}) {
    return await this._runControl('votePoll', options);
  }

  async getPollResults(options = {}) {
    return await this._runControl('getPollResults', options);
  }

  resetState() {
    this.roomId = null;
    this.joinedRooms.clear();
  }
}
