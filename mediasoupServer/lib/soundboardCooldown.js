const cooldowns = new Map();
const MAX_COOLDOWN_MS = 30_000;
let lastSweepAt = 0;

function keyFor(userId, roomId) {
    return `${userId}\u0000${roomId}`;
}

export function consumeSoundboardTriggerCooldown({ userId, roomId, cooldownMs, now = Date.now() }) {
    if (typeof userId !== 'string' || userId.trim() !== userId || userId.length === 0) {
        throw new TypeError('soundboard cooldown userId must be canonical');
    }
    if (typeof roomId !== 'string' || roomId.trim() !== roomId || roomId.length === 0) {
        throw new TypeError('soundboard cooldown roomId must be canonical');
    }
    if (!Number.isSafeInteger(cooldownMs) || cooldownMs < 0 || cooldownMs > MAX_COOLDOWN_MS) {
        throw new TypeError('soundboard cooldownMs must be a safe integer from 0 to 30000');
    }
    if (!Number.isSafeInteger(now) || now < 0) {
        throw new TypeError('soundboard cooldown now must be a non-negative safe integer');
    }
    if (now - lastSweepAt >= MAX_COOLDOWN_MS) {
        for (const [key, triggeredAt] of cooldowns) {
            if (now - triggeredAt >= MAX_COOLDOWN_MS) {
                cooldowns.delete(key);
            }
        }
        lastSweepAt = now;
    }
    const key = keyFor(userId, roomId);
    const lastTrigger = cooldowns.get(key);
    if (lastTrigger !== undefined && now - lastTrigger < cooldownMs) {
        return false;
    }
    cooldowns.set(key, now);
    return true;
}

export function clearSoundboardTriggerCooldowns() {
    cooldowns.clear();
    lastSweepAt = 0;
}
