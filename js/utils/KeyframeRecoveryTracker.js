'use strict';

class KeyframeRecoveryTracker {
    constructor(options = {}) {
        this._now = typeof options.now === 'function' ? options.now : () => Date.now();
        this._minRequestIntervalMs = Number.isFinite(Number(options.minRequestIntervalMs))
            ? Math.max(0, Math.round(Number(options.minRequestIntervalMs)))
            : 250;
        this._maxBurstRequests = Number.isFinite(Number(options.maxBurstRequests))
            ? Math.max(1, Math.round(Number(options.maxBurstRequests)))
            : 3;
        this._staleRequestMs = Number.isFinite(Number(options.staleRequestMs))
            ? Math.max(this._minRequestIntervalMs, Math.round(Number(options.staleRequestMs)))
            : 3000;

        this._burstSequence = 0;
        this.reset();
    }

    reset() {
        this._burstId = null;
        this._pendingSource = null;
        this._currentBurstLastForwardAtMs = null;
        this._forwardAdmission = null;
        this._state = {
            pendingRequest: false,
            pendingSinceMs: null,
            lastRequestAtMs: null,
            lastRequestSource: null,
            lastObservedKeyframeAtMs: null,
            lastObservedKeyframeTimestampUs: null,
            lastObservedWidth: null,
            lastObservedHeight: null,
            lastObservedSource: null,
            burstCount: 0,
            forwardedRequests: 0,
            suppressedRequests: 0,
            observedKeyframes: 0,
            lastRequestToKeyframeMs: null,
            lastForwardToKeyframeMs: null,
            maxRequestToKeyframeMs: 0,
            latencySamples: 0
        };
    }

    request(metadata = {}) {
        const now = this._now();
        const state = this._state;

        if (state.pendingRequest && (now - state.pendingSinceMs) > this._staleRequestMs) {
            this._retirePendingBurst();
        }

        if (!state.pendingRequest) {
            if (this._burstSequence >= Number.MAX_SAFE_INTEGER) {
                throw new Error('Keyframe recovery burst identity is exhausted');
            }
            this._burstId = ++this._burstSequence;
            state.pendingRequest = true;
            state.pendingSinceMs = now;
            state.burstCount = 0;
        }
        this._pendingSource = typeof metadata.source === 'string' ? metadata.source : null;
        const decision = this.flushPendingRequest(this._burstId);
        if (decision.disposition === 'deferred' || decision.disposition === 'exhausted') {
            state.suppressedRequests += 1;
            decision.snapshot = this.getSnapshot();
        }
        return decision;
    }

    _retirePendingBurst() {
        this._state.pendingRequest = false;
        this._state.pendingSinceMs = null;
        this._state.burstCount = 0;
        this._burstId = null;
        this._pendingSource = null;
        this._currentBurstLastForwardAtMs = null;
        this._forwardAdmission = null;
    }

    flushPendingRequest(burstId) {
        if (!Number.isSafeInteger(burstId) || burstId < 1) {
            throw new TypeError('Keyframe recovery burst identity is invalid');
        }
        const now = this._now();
        const state = this._state;
        let disposition = 'forward';
        let nextEligibleAtMs = null;
        if (!state.pendingRequest || burstId !== this._burstId) {
            disposition = 'retired';
        } else if (now - state.pendingSinceMs > this._staleRequestMs) {
            this._retirePendingBurst();
            disposition = 'stale';
        } else if (state.burstCount >= this._maxBurstRequests) {
            disposition = 'exhausted';
        } else if (state.lastRequestAtMs !== null && now - state.lastRequestAtMs < this._minRequestIntervalMs) {
            disposition = 'deferred';
            nextEligibleAtMs = state.lastRequestAtMs + this._minRequestIntervalMs;
        }
        if (disposition === 'forward') {
            this._forwardAdmission = { burstId, source: this._pendingSource };
        } else if (this._forwardAdmission?.burstId === burstId) {
            this._forwardAdmission = null;
        }
        return { disposition, burstId, nextEligibleAtMs, snapshot: this.getSnapshot() };
    }

    recordForwardedRequest(burstId) {
        const state = this._state;
        const admission = this._forwardAdmission;
        if (!state.pendingRequest || burstId !== this._burstId || admission?.burstId !== burstId) {
            throw new Error('Keyframe request forwarding has no current admission');
        }
        this._forwardAdmission = null;
        state.lastRequestAtMs = this._now();
        state.lastRequestSource = admission.source;
        this._currentBurstLastForwardAtMs = state.lastRequestAtMs;
        state.burstCount += 1;
        state.forwardedRequests += 1;
        return this.getSnapshot();
    }

    observeKeyframe(metadata = {}) {
        const now = this._now();
        const state = this._state;

        state.observedKeyframes += 1;
        state.lastObservedKeyframeAtMs = now;
        state.lastObservedKeyframeTimestampUs = Number.isFinite(Number(metadata.timestampUs))
            ? Number(metadata.timestampUs)
            : null;
        state.lastObservedWidth = Number.isFinite(Number(metadata.width))
            ? Math.round(Number(metadata.width))
            : null;
        state.lastObservedHeight = Number.isFinite(Number(metadata.height))
            ? Math.round(Number(metadata.height))
            : null;
        state.lastObservedSource = typeof metadata.source === 'string' ? metadata.source : null;

        let requestToKeyframeMs = null;
        let lastForwardToKeyframeMs = null;
        if (state.pendingRequest && state.pendingSinceMs !== null) {
            requestToKeyframeMs = Math.max(0, now - state.pendingSinceMs);
            state.lastRequestToKeyframeMs = requestToKeyframeMs;
            state.maxRequestToKeyframeMs = Math.max(state.maxRequestToKeyframeMs, requestToKeyframeMs);
            state.latencySamples += 1;
        }
        if (state.pendingRequest) {
            lastForwardToKeyframeMs = this._currentBurstLastForwardAtMs === null
                ? null
                : Math.max(0, now - this._currentBurstLastForwardAtMs);
            state.lastForwardToKeyframeMs = lastForwardToKeyframeMs;
        }

        this._retirePendingBurst();

        return {
            recovered: requestToKeyframeMs !== null,
            requestToKeyframeMs,
            lastForwardToKeyframeMs,
            snapshot: this.getSnapshot()
        };
    }

    getSnapshot(extra = {}) {
        const state = this._state;
        const now = this._now();
        const pendingAgeMs = state.pendingRequest && state.pendingSinceMs !== null
            ? Math.max(0, now - state.pendingSinceMs)
            : 0;

        return {
            pendingRequest: state.pendingRequest,
            pendingSinceMs: state.pendingSinceMs,
            pendingAgeMs,
            lastRequestAtMs: state.lastRequestAtMs,
            lastRequestSource: state.lastRequestSource,
            lastObservedKeyframeAtMs: state.lastObservedKeyframeAtMs,
            lastObservedKeyframeTimestampUs: state.lastObservedKeyframeTimestampUs,
            lastObservedWidth: state.lastObservedWidth,
            lastObservedHeight: state.lastObservedHeight,
            lastObservedSource: state.lastObservedSource,
            burstCount: state.burstCount,
            forwardedRequests: state.forwardedRequests,
            suppressedRequests: state.suppressedRequests,
            observedKeyframes: state.observedKeyframes,
            lastRequestToKeyframeMs: state.lastRequestToKeyframeMs,
            lastForwardToKeyframeMs: state.lastForwardToKeyframeMs,
            maxRequestToKeyframeMs: state.maxRequestToKeyframeMs,
            latencySamples: state.latencySamples,
            minRequestIntervalMs: this._minRequestIntervalMs,
            maxBurstRequests: this._maxBurstRequests,
            staleRequestMs: this._staleRequestMs,
            ...extra
        };
    }
}

module.exports = KeyframeRecoveryTracker;
