import { fileURLToPath } from 'url';
import { dirname } from 'path';
import { ensureEnvironmentLoaded } from './lib/envBootstrap.js';
import {
	resolveMediasoupWebRtcPort,
	resolveMediasoupWorkerCount
} from './lib/mediasoupPortPlan.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
ensureEnvironmentLoaded();
const env = process.env;

const domain = env.DOMAIN || 'localhost';
const fastifyListenPort = parseInt(env.FASTIFY_LISTEN_PORT, 10) || 4443;
const httpsCert = env.HTTPS_CERT_FULLCHAIN || `${__dirname}/certs/cert.pem`;
const httpsKey = env.HTTPS_CERT_PRIVKEY || `${__dirname}/certs/privkey.pem`;
const numWorkers = resolveMediasoupWorkerCount(env);
const mediasoupAnnouncedIp = env.MEDIASOUP_ANNOUNCED_IP;
const mediasoupListenIp = env.MEDIASOUP_LISTEN_IP || '0.0.0.0';
const mediasoupWebRtcPort = resolveMediasoupWebRtcPort(env);
const mediasoupMinPort = env.MEDIASOUP_MIN_PORT || 50000;
const mediasoupMaxPort = env.MEDIASOUP_MAX_PORT || 59999;

if ((mediasoupListenIp === '0.0.0.0' || mediasoupListenIp === '::') && !mediasoupAnnouncedIp) {
	throw new Error('MEDIASOUP_ANNOUNCED_IP is required when MEDIASOUP_LISTEN_IP is a wildcard address');
}

export default {
	environment : env.ENVIRONMENT,
		// Listening hostname.
	domain,

	// Signaling settings (Fastify WebSocket server and HTTP API server).
	https: {
		listenIp: '0.0.0.0',
		listenPort: fastifyListenPort,
		tls: {
			cert: httpsCert,
			key: httpsKey
		}
	},
	// mediasoup settings.
	mediasoup: {
		// Number of mediasoup workers to launch.
		numWorkers,

		// mediasoup WorkerSettings.
		// See https://mediasoup.org/documentation/v3/mediasoup/api/#WorkerSettings
		workerSettings: {
			dtlsCertificateFile: process.env.WORKER_CERT_FULLCHAIN,
			dtlsPrivateKeyFile: process.env.WORKER_CERT_PRIVKEY,
			logLevel: process.env.MEDIASOUP_WORKER_LOG_LEVEL || 'warn',
			logTags: process.env.MEDIASOUP_WORKER_LOG_TAGS
				? process.env.MEDIASOUP_WORKER_LOG_TAGS.split(',')
				: [
					'info',
					'ice',
					'dtls',
					'rtp',
					'srtp',
					'rtcp',
					'rtx',
					'bwe',
					'score',
					'simulcast',
					'svc',
					'sctp'
				],
			rtcMinPort: 10000,
			rtcMaxPort: 59999,
			// Field trials for the mediasoup worker's internal libwebrtc BWE.
			// Less aggressive backoff prevents false congestion on localhost/LAN.
			// Field trials for the mediasoup worker's internal libwebrtc BWE.
			// Less aggressive backoff prevents false congestion on localhost/LAN.
			// Note: WebRTC-Bwe-AlrLimitedBackoff (mediasoup's default) doesn't exist
			// in the bundled libwebrtc and is silently ignored — omitted here.
			libwebrtcFieldTrials: 'WebRTC-BweBackOffFactor/Enabled-0.95/WebRTC-CongestionWindow/QueueSize:800,MinBitrate:30000,DropFrame:true/'
		},

		// mediasoup Router options.
		// See https://mediasoup.org/documentation/v3/mediasoup/api/#RouterOptions
		routerOptions: {
			mediaCodecs: [
				{
					kind: 'audio',
					mimeType: 'audio/opus',
					clockRate: 48000,
					channels: 2
				},
				{
					kind: 'video',
					mimeType: 'video/VP8',
					clockRate: 90000,
					parameters: {
					  'x-google-start-bitrate': '10000000'  // 10 Mbps start
					},
					rtcpFeedback: [
				  { type: 'nack' },
				  { type: 'nack', parameter: 'pli' },
				  { type: 'ccm', parameter: 'fir' },
				  { type: 'goog-remb' },
				  { type: 'transport-cc' },
				],
				},
				{
					kind: 'video',
					mimeType: 'video/VP9',
					clockRate: 90000,
					rtcpFeedback: [
					{ type: 'nack' },
					{ type: 'nack', parameter: 'pli' },
					{ type: 'ccm', parameter: 'fir' },
					{ type: 'goog-remb' },
					{ type: 'transport-cc' },
				],
				},
				{
					kind: 'video',
					mimeType: 'video/H264',
					clockRate: 90000,
					parameters: {
						'packetization-mode': 1,
						'profile-level-id': '42e034',  // Constrained Baseline level 5.2 for native Linux H.264 passthrough
						'level-asymmetry-allowed': 1,
						'x-google-start-bitrate': '10000000'  // 10 Mbps start for screen share
					},
					rtcpFeedback: [
					{ type: 'nack' },
					{ type: 'nack', parameter: 'pli' },
					{ type: 'ccm', parameter: 'fir' },
					{ type: 'goog-remb' },
					{ type: 'transport-cc' },
				],
				}
			]
		},

		// mediasoup WebRtcServer options for WebRTC endpoints (mediasoup-client, libmediasoupclient).
		// See https://mediasoup.org/documentation/v3/mediasoup/api/#WebRtcServerOptions
		// Each worker uses a separate port.
		webRtcServerOptions: {
			listenInfos: [
				{
					protocol: 'udp',
					ip: '0.0.0.0',
					announcedAddress: mediasoupAnnouncedIp,
					port: mediasoupWebRtcPort,
					sendBufferSize: 16777216,
					recvBufferSize: 16777216
				},
				{
					protocol: 'tcp',
					ip: '0.0.0.0',
					announcedAddress: mediasoupAnnouncedIp,
					port: mediasoupWebRtcPort
				}
			]
		},

		// mediasoup WebRtcTransport options for WebRTC endpoints (mediasoup-client, libmediasoupclient).
		// See https://mediasoup.org/documentation/v3/mediasoup/api/#WebRtcTransportOptions
		webRtcTransportOptions: {
			// listenInfos is not needed since webRtcServer is used.
			// However passing MEDIASOUP_USE_WEBRTC_SERVER=false will change it.
			listenInfos: [
				{
					protocol: 'udp',
					ip: mediasoupListenIp,
					announcedAddress: mediasoupAnnouncedIp,
					portRange: {
						min: mediasoupMinPort,
						max: mediasoupMaxPort
					},
					// 4MB socket buffers for 4K@120fps (~140Mbps).
					// Default OS buffer (208KB) is only ~12ms at 140Mbps —
					// any worker scheduling delay causes silent packet drops.
					sendBufferSize: 16777216,
					recvBufferSize: 16777216
				},
				{
					protocol: 'tcp',
					ip: mediasoupListenIp,
					announcedAddress: mediasoupAnnouncedIp,
					portRange: {
						min: mediasoupMinPort,
						max: mediasoupMaxPort
					}
				}
			],
			initialAvailableOutgoingBitrate: 50000000,
			screenShareStartupMinOutgoingBitrate: 140000000,
			// 16MB SCTP limits for future data channel use.
			// SCTP is only negotiated when enableSctp is explicitly true.
			maxSendMessageSize: 16777216,
			maxReceiveMessageSize: 16777216,
			sctpSendBufferSize: 16777216,
			sctpPerStreamSendQueueLimit: 16777216,
			sctpMaxReceiverWindowBufferSize: 16777216,
			// Additional options that are not part of WebRtcTransportOptions.
			maxIncomingBitrate: 900000000,  // 900 Mbps max incoming
			maxOutgoingBitrate: 900000000,
		},

  		plainTransportOptions: {
			listenInfo: {
				protocol: 'udp',
				ip: mediasoupListenIp,
				announcedAddress: mediasoupAnnouncedIp,
				portRange: {
					min: mediasoupMinPort,
					max: mediasoupMaxPort
				}
			},
			maxSendMessageSize: 262144,
			maxReceiveMessageSize: 262144,
			sctpSendBufferSize: 262144,
			sctpPerStreamSendQueueLimit: 262144,
			sctpMaxReceiverWindowBufferSize: 262144
		}
	}
};
