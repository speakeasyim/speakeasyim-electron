import { memoizedImport } from './memoizedImport.js';

export const loadPeerRealtimeDependencies = memoizedImport(async () => {
    const [{ peerConnections }, { sendSocketMessage }] = await Promise.all([
        import('../../../lib/mediasoup/peerManager.js'),
        import('../../../lib/socketMessageUtils.js')
    ]);

    return {
        peerConnections,
        sendSocketMessage
    };
});
