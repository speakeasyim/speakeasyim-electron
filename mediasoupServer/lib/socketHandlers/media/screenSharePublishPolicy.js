export function isScreenShareProduceRequest(appData = {}) {
  return appData?.share === true;
}

// one canonical screen-share-publish capability decision. The client
// feature-detects getDisplayMedia at handshake (Electron bridge implies true),
// buildClientSessionContext stores it, the welcome payload echoes it to the UI
// gate, and produce-time enforcement reads the SAME field here.
export function canSessionPublishScreenShare(socket) {
  return socket?.clientContext?.capabilities?.canPublishScreenShare === true;
}

export function getScreenSharePublishUnsupportedMessage() {
  return 'This client cannot publish screen shares (no display-capture support). Watching screenshares, voice chat, and text chat remain supported.';
}
