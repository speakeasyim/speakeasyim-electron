export class SocketClientError extends Error {
    constructor(code, message, options) {
        super(message, options);
        this.code = code;
    }
}
