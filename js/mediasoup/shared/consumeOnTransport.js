import { mediaResult, normalizeMediaSdkOutcome } from '../voiceOwnerResults.js';

export async function consumeOnTransport(transport, options, scope, signalingOwner) {
    if (transport.closed) return mediaResult('target-gone', 'receive-transport-closed');
    let consumerArrived = false;
    let onClose;
    const closed = new Promise(resolve => {
        onClose = () => { if (!consumerArrived) resolve(mediaResult('target-gone', 'receive-transport-closed')); };
    });
    transport.observer.once('close', onClose);
    const acquiring = scope.wait('consume', () => normalizeMediaSdkOutcome(transport.consume(options), signalingOwner, transport), consumer => {
        if (!consumer.disposition) return consumer.close();
    }).then(result => { consumerArrived = true; return result; });
    try { return await Promise.race([acquiring, closed]); }
    finally { transport.observer.off('close', onClose); }
}
