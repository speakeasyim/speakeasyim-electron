import PingHandler from './PingHandler.js';

export const CONNECTION_MESSAGE_TYPES = ['ping'];

export function registerConnectionHandlers(router) {
    router.registerHandler('ping', new PingHandler());
    return CONNECTION_MESSAGE_TYPES.map((event) => ({ event }));
}
