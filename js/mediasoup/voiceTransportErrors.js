export function createVoiceSocketUnavailableError() {
    const error = new Error('Invalid WebSocket connection');
    error.code = 'SOCKET_SEND_UNAVAILABLE';
    return error;
}
