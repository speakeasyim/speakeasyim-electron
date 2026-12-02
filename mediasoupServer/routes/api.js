// /api composition root: registers the domain route plugins. Each plugin is
// a builder module under routes/api/ owning its routes, guards, serializers,
// and rate-limit construction; shared helpers live in routes/api/shared/.
// Registered by routes/index.js at prefix /api, inherited by every plugin.
import { buildE2eeRecoveryAdminRoutes } from './api/e2eeRecoveryAdmin.js';
import { buildApiDownloadRoutes } from './api/downloads.js';
import { buildSoundboardRoutes } from './api/soundboard.js';
import { buildServerUpdateRoutes } from './api/serverUpdates.js';
import { buildOverviewRoutes } from './api/overview.js';
import { buildInvitesRoutes } from './api/invites.js';
import { buildRolesPermissionsRoutes } from './api/rolesPermissions.js';
import { buildFeaturesRoutes } from './api/features.js';
import { buildCustomEmojiRoutes } from './api/customEmojis.js';
import { buildProfileAndBrandingRoutes } from './api/profileAndBranding.js';
import { buildAdminImpactRoutes } from './api/adminImpact.js';
import { buildUsersAdminRoutes } from './api/usersAdmin.js';
import { buildRoomRoutes } from './api/rooms.js';
import { buildRoomChatRoutes } from './api/roomChat.js';
import { buildDiagnosticsRoutes } from './api/diagnostics.js';

export default async function apiRoutes(fastify) {
    await fastify.register(buildOverviewRoutes());
    await fastify.register(buildServerUpdateRoutes());
    await fastify.register(buildProfileAndBrandingRoutes());
    await fastify.register(buildE2eeRecoveryAdminRoutes());
    await fastify.register(buildRoomRoutes());
    await fastify.register(buildRoomChatRoutes());
    await fastify.register(buildRolesPermissionsRoutes());
    await fastify.register(buildInvitesRoutes());
    await fastify.register(buildUsersAdminRoutes());
    await fastify.register(buildAdminImpactRoutes());
    await fastify.register(buildFeaturesRoutes());
    await fastify.register(buildCustomEmojiRoutes());
    await fastify.register(buildApiDownloadRoutes());
    await fastify.register(buildSoundboardRoutes());
    await fastify.register(buildDiagnosticsRoutes());
}
