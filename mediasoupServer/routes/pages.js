import { requireAuth, requireAuthWithRedirect } from '../lib/authMiddleware.js';
import { renderTemplateFile } from '../lib/templateEngine.js';
import { requireAdminPanelAccess } from '../lib/middleware/adminAuth.js';

const ADMIN_SECTIONS = new Set([
    'dashboard',
    'users',
    'roles',
    'permissions',
    'rooms',
    'invites',
    'audit',
    'telemetry',
    'serverMetrics',
    'recovery',
    'settings'
]);

export default async function pageRoutes(fastify, options) {
    // Home page route - serve from templates
    fastify.get('/', async (request, reply) => {
        reply.type('text/html');
        return await renderTemplateFile('home');
    });

    // Admin panel route - requires admin permissions
    fastify.get('/admin', {
        preHandler: [requireAuthWithRedirect, requireAdminPanelAccess]
    }, async (request, reply) => {
        reply.type('text/html');
        return await renderTemplateFile('admin');
    });

    // Admin sub-pages (all serve the same admin template, JS router handles the sections)
    fastify.get('/admin/:section', {
        preHandler: [requireAuthWithRedirect, requireAdminPanelAccess]
    }, async (request, reply) => {
        const section = request.params.section;
        
        // Validate section
        if (!ADMIN_SECTIONS.has(section)) {
            return reply.redirect('/admin');
        }
        
        reply.type('text/html');
        return await renderTemplateFile('admin');
    });
    
     fastify.get('/admin.html', async (request, reply) => {
        return reply.redirect('/admin');
    });

    // Change password page - requires authentication
    fastify.get('/change-password', {
        preHandler: requireAuth
    }, async (request, reply) => {
        reply.type('text/html');
        return await renderTemplateFile('change-password');
    });
}
