import { createSocketGateway } from '../adapters/createSocketGateway.js';
import { socketMessages } from '../../socketHandlers/socketMessages.js';

const socketGateway = createSocketGateway();

export {
    socketGateway,
    socketMessages
};
