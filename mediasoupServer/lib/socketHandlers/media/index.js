import ProduceHandler from './ProduceHandler.js';
import TransportCreateHandler from './TransportCreateHandler.js';
import TransportConnectHandler from './TransportConnectHandler.js';
import CloseWebRtcTransportHandler from './CloseWebRtcTransportHandler.js';
import PeerCreateHandler from './PeerCreateHandler.js';
import CapabilitiesHandler from './CapabilitiesHandler.js';
import GetScreenSharePolicyHandler from './GetScreenSharePolicyHandler.js';
import PauseProducerHandler from './pauseProducerHandler.js';
import ResumeProducerHandler from './resumeProducerHandler.js';
import PauseConsumerHandler from './pauseConsumerHandler.js';
import ResumeConsumerHandler from './resumeConsumerHandler.js';
import SetConsumerPreferredLayersHandler from './setConsumerPreferredLayersHandler.js';
import RequestConsumerKeyFrameHandler from './requestConsumerKeyFrameHandler.js';
import CloseProducerHandler from './closeProducerHandler.js';
import CloseConsumerHandler from './closeConsumerHandler.js';
import ClosePeerHandler from './closePeerHandler.js';
import RestartIceHandler from './RestartIceHandler.js';
import GetConsumerStatsHandler from './GetConsumerStatsHandler.js';
import GetProducerStatsHandler from './GetProducerStatsHandler.js';
import GetTransportStatsHandler from './GetTransportStatsHandler.js';
import WatchWebcamHandler from './WatchWebcamHandler.js';
import { BaseHandler } from '../base/BaseHandler.js';

class LazyMediaHandler extends BaseHandler {
    constructor(HandlerClass) {
        super();
        this._HandlerClass = HandlerClass;
        this._handler = null;
        this._staticHandlerName = HandlerClass.name;
    }

    _getHandler() {
        if (!this._handler) {
            this._handler = new this._HandlerClass();
        }
        return this._handler;
    }

    get handlerName() {
        return this._handler ? this._handler.handlerName : this._staticHandlerName;
    }

    set handlerName(value) {
        this._staticHandlerName = value;
    }

    get rateLimitPolicyId() {
        return this._getHandler().rateLimitPolicyId;
    }

    set rateLimitPolicyId(value) {
        this._rateLimitPolicyId = value;
    }

    get requireAuth() {
        return this._getHandler().requireAuth;
    }

    set requireAuth(value) {
        this._requireAuth = value;
    }

    get auditLog() {
        return this._getHandler().auditLog;
    }

    set auditLog(value) {
        this._auditLog = value;
    }

    get verifyPeerId() {
        return this._getHandler().verifyPeerId;
    }

    set verifyPeerId(value) {
        this._verifyPeerId = value;
    }

    get requiredPermissions() {
        return this._getHandler().requiredPermissions;
    }

    set requiredPermissions(value) {
        this._requiredPermissions = value;
    }

    async beforeHandle(socket, message, context) {
        return this._getHandler().beforeHandle(socket, message, context);
    }

    async execute(socket, message, context) {
        return this._getHandler().execute(socket, message, context);
    }

    async afterHandle(socket, message, context, result) {
        return this._getHandler().afterHandle(socket, message, context, result);
    }

    async handleError(socket, message, context, error) {
        return this._getHandler().handleError(socket, message, context, error);
    }

    async finalizeHandler(socket, message, context, result, error, duration) {
        return this._getHandler().finalizeHandler(socket, message, context, result, error, duration);
    }

    async validateAuth(socket, context) {
        return this._getHandler().validateAuth(socket, context);
    }

    async checkPermissions(socket, context) {
        return this._getHandler().checkPermissions(socket, context);
    }

    async validateMessage(message, context) {
        return this._getHandler().validateMessage(message, context);
    }

    async logAction(socket, message, context, result) {
        return this._getHandler().logAction(socket, message, context, result);
    }

    getMetadata() {
        return this._getHandler().getMetadata();
    }
}

/**
 * Register all WebRTC media handlers with the router
 * These handlers manage MediaSoup WebRTC functionality including:
 * - Media production (audio/video streams)
 * - Transport creation and connection
 * - Peer management
 * - RTP capabilities
 * 
 * @param {Object} router - Handler router instance
 * @returns {Array<Object>} Registered handler information
 */
export function registerMediaHandlers(router) {
    const handlers = [
        {
            event: 'produce',
            HandlerClass: ProduceHandler,
            description: 'Handle WebRTC media production (audio/video streams)'
        },
        {
            event: 'createWebRtcTransport',
            HandlerClass: TransportCreateHandler,
            description: 'Handle WebRTC transport creation'
        },
        {
            event: 'connectWebRtcTransport',
            HandlerClass: TransportConnectHandler,
            description: 'Handle WebRTC transport connection with DTLS parameters'
        },
        {
            event: 'createPeer',
            HandlerClass: PeerCreateHandler,
            description: 'Handle MediaSoup peer creation for WebRTC connections'
        },
        {
            event: 'getRtpCapabilities',
            HandlerClass: CapabilitiesHandler,
            description: 'Handle requests for MediaSoup router RTP capabilities'
        },
        {
            event: 'getScreenSharePolicy',
            HandlerClass: GetScreenSharePolicyHandler,
            description: 'Return the server-authoritative screen-share bitrate cap policy'
        },
        {
            event: 'pauseProducer',
            HandlerClass: PauseProducerHandler,
            description: 'Pause media producer with moderation permissions'
        },
        {
            event: 'resumeProducer',
            HandlerClass: ResumeProducerHandler,
            description: 'Resume media producer with moderation permissions'
        },
        {
            event: 'pauseConsumer',
            HandlerClass: PauseConsumerHandler,
            description: 'Pause media consumer with moderation permissions'
        },
        {
            event: 'resumeConsumer',
            HandlerClass: ResumeConsumerHandler,
            description: 'Resume media consumer with moderation permissions'
        },
        {
            event: 'setConsumerPreferredLayers',
            HandlerClass: SetConsumerPreferredLayersHandler,
            description: 'Set preferred layers for a media consumer'
        },
        {
            event: 'requestConsumerKeyFrame',
            HandlerClass: RequestConsumerKeyFrameHandler,
            description: 'Request a keyframe for one of the requesting peer\'s own consumers'
        },
        {
            event: 'closeWebRtcTransport',
            HandlerClass: CloseWebRtcTransportHandler,
            description: 'Close a WebRTC transport owned by the requesting peer'
        },
        {
            event: 'closeProducer',
            HandlerClass: CloseProducerHandler,
            description: 'Close media producer and notify peers'
        },
        {
            event: 'closeConsumer',
            HandlerClass: CloseConsumerHandler,
            description: 'Close media consumer connection'
        },
        {
            event: 'closePeer',
            HandlerClass: ClosePeerHandler,
            description: 'Close peer connection with room validation'
        },
        {
            event: 'restartIce',
            HandlerClass: RestartIceHandler,
            description: 'Restart ICE on a WebRTC transport and return new ICE parameters'
        },
        {
            event: 'getConsumerStats',
            HandlerClass: GetConsumerStatsHandler,
            description: 'Get server-side stats for a media consumer'
        },
        {
            event: 'getProducerStats',
            HandlerClass: GetProducerStatsHandler,
            description: 'Get server-side stats for a media producer'
        },
        {
            event: 'getTransportStats',
            HandlerClass: GetTransportStatsHandler,
            description: 'Get server-side stats for a WebRTC transport'
        },
        {
            event: 'watchWebcam',
            HandlerClass: WatchWebcamHandler,
            description: 'Explicitly watch a webcam producer'
        }
    ];

    const registeredHandlers = [];
    
    for (const { event, HandlerClass, description } of handlers) {
        const handler = new LazyMediaHandler(HandlerClass);
        router.registerHandler(event, handler);

        const registration = {
            event,
            handlerName: HandlerClass.name,
            description
        };
        Object.defineProperty(registration, 'metadata', {
            enumerable: true,
            get() {
                return handler.getMetadata();
            }
        });

        registeredHandlers.push(registration);
    }

    return registeredHandlers;
}

export const MEDIA_MESSAGE_TYPES = [
    'produce',
    'createWebRtcTransport',
    'connectWebRtcTransport',
    'closeWebRtcTransport',
    'createPeer',
    'getRtpCapabilities',
    'getScreenSharePolicy',
    'pauseProducer',
    'resumeProducer',
    'pauseConsumer',
    'resumeConsumer',
    'setConsumerPreferredLayers',
    'requestConsumerKeyFrame',
    'closeProducer',
    'closeConsumer',
    'closePeer',
    'restartIce',
    'getConsumerStats',
    'getProducerStats',
    'getTransportStats',
    'watchWebcam'
];

export default registerMediaHandlers;

