// Shared payload-shape validator: injected into the secure-storage and native-sender IPC factories.
function validateExactObjectPayload(payload, expectedKeys, channelName) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        throw new Error(`${channelName} payload must be an object`);
    }

    const actualKeys = Object.keys(payload).sort();
    const sortedExpectedKeys = [...expectedKeys].sort();
    if (
        actualKeys.length !== sortedExpectedKeys.length ||
        actualKeys.some((key, index) => key !== sortedExpectedKeys[index])
    ) {
        throw new Error(`${channelName} payload shape is invalid`);
    }
}

module.exports = { validateExactObjectPayload };
