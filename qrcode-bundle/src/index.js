// Re-export the whole qrcode surface and make the default export the
// namespace so window.QRCode === the library object (mirrors
// mediasoup-bundle/src/index.js's pattern exactly).
import * as QRCode from 'qrcode';
export default QRCode;
export * from 'qrcode';
