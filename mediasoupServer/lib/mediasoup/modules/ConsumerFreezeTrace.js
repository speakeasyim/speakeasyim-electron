         export async function attachConsumerFreezeTraceDiagnostics(consumer, roomCore, peerId) {
    if (process.env.ENABLE_FREEZE_TRACE_EVENTS !== '1' || consumer.kind !== 'video') {
        return;
    }
    await consumer.enableTraceEvent(['nack', 'pli', 'fir', 'keyframe']);
    consumer.on('trace', (trace) => {
        roomCore.emit('consumerTrace', {
            consumerId: consumer.id,
            peerId,
            ts: Date.now(),
            workerTs: trace.timestamp,
            type: trace.type,
            direction: trace.direction,
            info: trace.info
        });
    });
}
