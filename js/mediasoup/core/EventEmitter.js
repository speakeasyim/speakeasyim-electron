/**
 * Simple EventEmitter implementation for browser environments
 * Provides basic event handling functionality for MediaSoup modules
 */

export class EventEmitter {
    constructor() {
        this._events = {};
        this._maxListeners = 10;
    }

    // Add an event listener
    on(event, listener) {
        if (typeof listener !== 'function') {
            throw new TypeError('Listener must be a function');
        }

        if (!this._events[event]) {
            this._events[event] = [];
        }

        this._events[event].push(listener);

        // Warn if too many listeners
        if (this._events[event].length > this._maxListeners) {
            console.warn(`Warning: Possible EventEmitter memory leak detected. ${this._events[event].length} listeners added for event "${event}". Use setMaxListeners() to increase limit.`);
        }

        return this;
    }

    // Add a one-time event listener
    once(event, listener) {
        if (typeof listener !== 'function') {
            throw new TypeError('Listener must be a function');
        }

        const onceWrapper = (...args) => {
            this.removeListener(event, onceWrapper);
            listener.apply(this, args);
        };

        this.on(event, onceWrapper);
        return this;
    }

    // Remove an event listener
    removeListener(event, listener) {
        if (!this._events[event]) {
            return this;
        }

        const index = this._events[event].indexOf(listener);
        if (index !== -1) {
            this._events[event].splice(index, 1);
        }

        // Clean up empty arrays
        if (this._events[event].length === 0) {
            delete this._events[event];
        }

        return this;
    }

    // Alias for removeListener
    off(event, listener) {
        return this.removeListener(event, listener);
    }

    // Remove all listeners for an event, or all listeners for all events
    removeAllListeners(event) {
        if (event) {
            delete this._events[event];
        } else {
            this._events = {};
        }
        return this;
    }

    _reportAsyncListenerFailure(event, error) {
        console.error(`Unhandled rejection in event listener for "${event}":`, error);
    }

    // Emit an event
    emit(event, ...args) {
        if (!this._events[event]) {
            return false;
        }

        // Create a copy of the listeners array to avoid issues if listeners are modified during emission
        const listeners = this._events[event].slice();

        // Surface failures from synchronous and asynchronous listeners.
        const failures = [];
        for (const listener of listeners) {
            try {
                const result = listener.apply(this, args);
                if (result !== null && typeof result?.then === 'function') {
                    result.then(undefined, (error) => {
                        this._reportAsyncListenerFailure(event, error);
                    });
                }
            } catch (error) {
                failures.push(error);
            }
        }

        if (failures.length === 1) {
            throw failures[0];
        }
        if (failures.length > 1) {
            throw new AggregateError(failures, `${failures.length} listeners failed for event "${event}"`);
        }

        return true;
    }

    // Get the number of listeners for an event
    listenerCount(event) {
        return this._events[event] ? this._events[event].length : 0;
    }

    // Get all listeners for an event
    listeners(event) {
        return this._events[event] ? this._events[event].slice() : [];
    }

    // Get all event names that have listeners
    eventNames() {
        return Object.keys(this._events);
    }

    // Set the maximum number of listeners (to detect memory leaks)
    setMaxListeners(n) {
        if (typeof n !== 'number' || n < 0) {
            throw new TypeError('n must be a non-negative number');
        }
        this._maxListeners = n;
        return this;
    }

    // Get the maximum number of listeners
    getMaxListeners() {
        return this._maxListeners;
    }

    // Prepend a listener to the beginning of the listeners array
    prependListener(event, listener) {
        if (typeof listener !== 'function') {
            throw new TypeError('Listener must be a function');
        }

        if (!this._events[event]) {
            this._events[event] = [];
        }

        this._events[event].unshift(listener);
        return this;
    }

    // Prepend a one-time listener to the beginning of the listeners array
    prependOnceListener(event, listener) {
        if (typeof listener !== 'function') {
            throw new TypeError('Listener must be a function');
        }

        const onceWrapper = (...args) => {
            this.removeListener(event, onceWrapper);
            listener.apply(this, args);
        };

        this.prependListener(event, onceWrapper);
        return this;
    }
}
