/* eslint-env node */
const path = require('path');

module.exports = {
    // Produce a bundle that the browser can load with dynamic import.
    mode: 'production',
    target: 'web',
    entry: './src/index.js',
    output: {
        filename: 'qrcode.js',
        path: path.resolve(__dirname, '..', 'js', 'auth', 'vendor'),
        library: {
            name: 'QRCode',
            type: 'umd',
            export: 'default'
        },
        globalObject: 'globalThis'
    },
    devtool: false
};
