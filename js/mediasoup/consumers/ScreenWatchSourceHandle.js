function createDeferred() {
    let resolve;
    let reject;
    const promise = new Promise((resolvePromise, rejectPromise) => {
        resolve = resolvePromise;
        reject = rejectPromise;
    });
    promise.catch(() => {});
    return { promise, resolve, reject };
}

export class ScreenWatchSourceHandle {
    constructor(options = {}) {
        const {
            producerId = null,
            roomId = null,
            roomName = null,
            peerDisplayName = null,
            backend = 'watch',
            onClose = null
        } = options;

        this.producerId = producerId;
        this.roomId = roomId;
        this.roomName = roomName;
        this.peerDisplayName = peerDisplayName;
        this.backend = backend;
        this.closed = false;

        this._videoTrack = null;
        this._audioTrack = null;
        this._lifecycleState = null;
        this._onClose = typeof onClose === 'function' ? onClose : null;
        this._events = new Map();
        this._videoOwnerBinding = createDeferred();
        this._videoPresentationOwner = null;
        this._videoTrackId = null;
    }

    on(eventName, listener) {
        if (typeof listener !== 'function') {
            throw new TypeError('ScreenWatchSourceHandle listener must be a function');
        }

        const listeners = this._events.get(eventName) || [];
        listeners.push(listener);
        this._events.set(eventName, listeners);
        return this;
    }

    off(eventName, listener) {
        return this.removeListener(eventName, listener);
    }

    removeListener(eventName, listener) {
        const listeners = this._events.get(eventName);
        if (!listeners) {
            return this;
        }

        const nextListeners = listeners.filter((candidate) => candidate !== listener);
        if (nextListeners.length > 0) {
            this._events.set(eventName, nextListeners);
        } else {
            this._events.delete(eventName);
        }
        return this;
    }

    emit(eventName, ...args) {
        const listeners = this._events.get(eventName);
        if (!listeners) {
            return false;
        }

        for (const listener of [...listeners]) {
            listener(...args);
        }
        return true;
    }

    getTracks() {
        return {
            videoTrack: this._videoTrack || null,
            audioTrack: this._audioTrack || null
        };
    }

    getLifecycleState() {
        return this._lifecycleState
            ? { ...this._lifecycleState }
            : null;
    }

    _bindVideoPresentationOwner(owner) {
        if (!owner || typeof owner !== 'object' || Array.isArray(owner)) {
            throw new TypeError('Screen watch video presentation owner must be an object');
        }
        const keys = Object.keys(owner).sort();
        if (keys.length !== 2 || keys[0] !== 'firstDraw' || keys[1] !== 'ready') {
            throw new TypeError('Screen watch video presentation owner has unexpected fields');
        }
        if (typeof owner.ready?.then !== 'function' || typeof owner.firstDraw?.then !== 'function') {
            throw new TypeError('Screen watch video presentation owner requires ready and firstDraw promises');
        }
        if (this.closed) {
            throw new Error('Screen watch source handle is closed');
        }
        if (this._videoPresentationOwner) {
            throw new Error('Screen watch video presentation owner is already bound');
        }
        this._videoPresentationOwner = Object.freeze({
            ready: Promise.resolve(owner.ready),
            firstDraw: Promise.resolve(owner.firstDraw)
        });
        this._videoPresentationOwner.ready.catch(() => {});
        this._videoPresentationOwner.firstDraw.catch(() => {});
        this._videoOwnerBinding.resolve(this._videoPresentationOwner);
    }

    async waitForVideoPresentationOwnerReady() {
        const owner = await this._videoOwnerBinding.promise;
        if (owner === null) return null;
        return await owner.ready;
    }

    _failVideoPresentationOwnerBinding(error) {
        this._videoOwnerBinding.reject(error);
    }

    close(reason = 'closed') {
        if (this.closed) {
            return;
        }

        this._onClose?.(reason);

        if (!this.closed) {
            this._end(reason);
        }
    }

    _updateTracks({ videoTrack = null, audioTrack = null } = {}) {
        if (this.closed) {
            return;
        }

        const nextVideoTrackId = videoTrack?.id || null;
        if (nextVideoTrackId !== this._videoTrackId) {
            this._videoTrackId = nextVideoTrackId;
            this._videoPresentationOwner = null;
            this._videoOwnerBinding = createDeferred();
        }
        this._videoTrack = videoTrack || null;
        this._audioTrack = audioTrack || null;
        this.emit('tracksChanged', this.getTracks());
    }

    _updateLifecycle(lifecycleState = null) {
        if (this.closed) {
            return;
        }

        if (!lifecycleState || typeof lifecycleState !== 'object') {
            this._lifecycleState = null;
            this.emit('lifecycleChanged', null);
            return;
        }

        this._lifecycleState = {
            state: lifecycleState.state || null,
            reason: lifecycleState.reason || '',
            width: Number.isFinite(Number(lifecycleState.width)) ? Math.max(0, Math.round(Number(lifecycleState.width))) : 0,
            height: Number.isFinite(Number(lifecycleState.height)) ? Math.max(0, Math.round(Number(lifecycleState.height))) : 0,
            occurredAtMs: Number.isFinite(Number(lifecycleState.occurredAtMs))
                ? Math.max(0, Math.round(Number(lifecycleState.occurredAtMs)))
                : Date.now()
        };

        this.emit('lifecycleChanged', this.getLifecycleState());
    }

    _end(reason = 'ended') {
        if (this.closed) {
            return;
        }

        this.closed = true;
        if (!this._videoPresentationOwner) {
            this._videoOwnerBinding.resolve(null);
        }
        this._videoTrack = null;
        this._audioTrack = null;
        this._lifecycleState = null;
        this.emit('ended', { reason });
    }
}
