// Re-export the whole mediasoup-client surface and make the default export
// the namespace so window.mediasoupClient === the library object.
import * as mediasoupClient from 'mediasoup-client';
export default mediasoupClient;
export * from 'mediasoup-client';
