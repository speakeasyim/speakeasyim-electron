export class RequestManager {
    constructor(dependencies) {
        if (typeof dependencies?.socketRequest !== 'function') {
            throw new Error('RequestManager requires function dependency: socketRequest');
        }
        if (typeof dependencies?.getPendingRequestSnapshot !== 'function') {
            throw new Error('RequestManager requires function dependency: getPendingRequestSnapshot');
        }
        this.logger = dependencies.logger;
        this.socketRequest = dependencies.socketRequest;
        this.getPendingRequestSnapshot = dependencies.getPendingRequestSnapshot;
        this._defaultTimeoutMs = 30000;
        this._requestCounter = 0;
    }

    async sendRequest(event, data = {}, timeoutMs = this._defaultTimeoutMs) {
        this._requestCounter += 1;
        this.logger.client.debug('RequestManager.sendRequest()', { event, timeoutMs });
        return await this.socketRequest(event, data, timeoutMs);
    }

    // Pending-request state lives in the shared socket callback registry
    // (socketMessages.js), scoped here to this session's request owner.
    getDebugInfo() {
        const pendingRequestDetails = this.getPendingRequestSnapshot();
        return {
            totalRequestsSent: this._requestCounter,
            defaultTimeoutMs: this._defaultTimeoutMs,
            pendingRequests: pendingRequestDetails.length,
            pendingRequestDetails
        };
    }
}
