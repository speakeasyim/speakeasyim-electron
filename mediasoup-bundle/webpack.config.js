/* eslint-env node */
const path = require('path');
const TerserPlugin = require('terser-webpack-plugin');

module.exports = (_env, argv) => {
    const isProd = argv.mode === 'production';

    return {
        // Let CLI --mode decide; default to production if not provided
        mode: argv.mode || 'production',
        target: 'web',
        entry: './src/index.js',
        output: {
            filename: 'mediasoupclient.js',
            path: path.resolve(__dirname, '..', 'js', 'mediasoup'),
            library: {
                name: 'mediasoupClient',   // window.mediasoupClient
                type: 'umd',
                export: 'default'
            },
            globalObject: 'globalThis'   // works in window, worker, etc.
        },
        devtool: false,
        optimization: {
            minimize: isProd,
            minimizer: [
                new TerserPlugin({
                    extractComments: false,
                    terserOptions: {
                        format: { comments: false }
                    }
                })
            ]
        }
    };
};
