import { SERVER_WIRE_PROTOCOL_VERSION, SERVER_WIRE_COMPATIBILITY_EPOCH } from '../lib/wireCompatibility.js';
import authRoutes from './auth.js';
import { buildRegistrationPolicyRoutes } from './registrationPolicy.js';
import pageRoutes from './pages.js';
import apiRoutes from './api.js';
import downloadRoutes from './downloads.js';
import runtimeConfigRoutes from './runtimeConfig.js';
export default async function routes(fastify, options) {
    // Register authentication routes
    await fastify.register(authRoutes, { prefix: '/auth' });
    await fastify.register(buildRegistrationPolicyRoutes(), { prefix: '/auth' });

    // Register page routes
    await fastify.register(pageRoutes);

    // Register runtime config routes
    await fastify.register(runtimeConfigRoutes, { prefix: '/api' });

    // Register API routes
    await fastify.register(apiRoutes, { prefix: '/api' });

    // Register download routes (for authenticated executable downloads)
    await fastify.register(downloadRoutes);
    
    // Health check endpoint
    fastify.get('/health', async () => ({
        status: 'ok',
        wireProtocolVersion: SERVER_WIRE_PROTOCOL_VERSION,
        wireCompatibilityEpoch: SERVER_WIRE_COMPATIBILITY_EPOCH
    }));
}
