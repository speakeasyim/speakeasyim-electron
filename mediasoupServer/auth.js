import { encodeAuthDate } from './lib/serverDateTime.js';
import { admitPasswordResetLink, fenceCredentialChange, PASSWORD_RESET_LINK_TTL_SECONDS, repairConfirmedEnrollment, retireOlderPasswordResetLinks, retireUndeliveredChallenge, readBackupCodes, recordBackupCodeAttempt, settleBackupCodeAttempt, settleLeftoverBackupCodeAttempts, readTrustDeviceRow, settleRotatedTrustDevice } from './lib/credentialChallengeRetirement.js';
import { AUTH_SESSION_EXPIRES_IN_SECONDS, AUTH_SESSION_UPDATE_AGE_SECONDS } from './lib/authSessionPolicy.js';
import { formatRetryWait } from './lib/rateLimitPolicies.js';
import { betterAuth } from 'better-auth';
import { getCurrentAuthEndpointContext } from '@better-auth/core/context';
import { APIError, createAuthMiddleware, getOAuthState, isAPIError } from 'better-auth/api';
import { generateRandomString } from 'better-auth/crypto';
import { deleteSessionCookie, expireCookie, setSessionCookie } from 'better-auth/cookies';
import { bearer } from 'better-auth/plugins/bearer';
import { twoFactor } from 'better-auth/plugins/two-factor';
import { createSmtpTransport } from './lib/smtpTransport.js';
import { getAppFeature } from './lib/appFeatures.js';
import { logEvent } from './lib/auditDb.js';
import { sanitizeAuthData } from './lib/dataSanitizer.js';
import { CANONICAL_CLIENT_IP_HEADER } from './lib/httpClientIp.js';
import {
  claimInviteForSignup,
  releaseUnusedInviteSignupClaim,
  InviteRedemptionError,
} from './lib/inviteDb.js';
import { escapeAttribute, escapeHtml } from './lib/templateEngine.js';
import userProfilesDb from './lib/userProfilesDb.js';
import { provisionAccount } from './lib/userAdminService.js';
import { db, getBetterAuthDatabase } from './lib/kyselyDb.js';
import { normalizeDate } from './lib/serverDateTime.js';
import { normalizeDomainHost } from './lib/clientOrigin.js';
import { requireSecureBetterAuthSecret } from './lib/deploymentSecrets.js';
import {
  buildSocialAccountLinkingConfig,
  getPublicSocialProviderMetadata,
  buildSocialProvidersConfig,
  getConfiguredSocialProviders
} from './lib/socialAuthConfig.js';
import {
  getRuntimeConfigValue,
  getRuntimeConfigSnapshot,
  subscribeRuntimeConfigChanges
} from './lib/runtimeConfig.js';
import {
  getInactiveUserProfileMessage,
  isActiveUserProfileStatus
} from './lib/userProfileStatus.js';
import { shapeAuthenticatedUser } from './lib/userAvatarService.js';
import { getCanonicalClientOrigin, getCanonicalServerOrigin } from './lib/serverOrigin.js';
import { deferDesktopSocialFlowToTwoFactor, hasLiveDesktopSocialTwoFactorFlow, settleDesktopSocialFlowFromTwoFactor, settleDesktopSocialFlowFromVerifiedOAuth } from './lib/socialDesktopBridge.js';
import { settleDesktopSocialCallbackAfterHook } from './lib/socialDesktopOAuthCallback.js';
import { normalizeDisplayLabel } from './lib/displayLabelInvariant.js';

const SESSION_REVOKING_PATHS = Object.freeze(['/change-password', '/reset-password', '/sign-out', '/revoke-session', '/revoke-sessions', '/revoke-other-sessions']);
const DEFAULT_EMAIL_FROM = '"Speakeasy.im" <noreply@speakeasy.im>';
const EXPLICIT_DEV_CONSOLE_EMAIL_FLAG = 'SPEAKEASY_ALLOW_CONSOLE_EMAIL_DEBUG';
const TWO_FACTOR_PENDING_MAX_AGE_SECONDS = 600;
const PROVIDER_TWO_FACTOR_IDENTIFIER_PREFIX = '2fa-';
const DESKTOP_TWO_FACTOR_IDENTIFIER_PREFIX = '2fa-desktop.';
const TWO_FACTOR_PENDING_COOKIE_NAME = 'two_factor';
const TWO_FACTOR_VERIFY_PATHS = Object.freeze([
  '/two-factor/verify-totp',
  '/two-factor/verify-otp',
  '/two-factor/verify-backup-code'
]);

async function isMailDeliveryConfigured() {
  return Boolean((await getRuntimeEmailConfig()).smtpHost) || isExplicitLocalEmailDebugEnabled();
}

function recordMailDeliveryFailure() {
  getCurrentAuthEndpointContext().context.mailDeliveryFailed = true;
}

async function settleSignInCredentials(ctx) {
  if (ctx.context.trustDeviceSnapshot && ctx.context.trustDeviceSuccessorIdentifier) {
    try {
      await settleRotatedTrustDevice(db(), { snapshot: ctx.context.trustDeviceSnapshot, successorIdentifier: ctx.context.trustDeviceSuccessorIdentifier });
    } catch (error) {
      console.error('❌ Trust device rotation could not retain its predecessor', error);
    }
  }
  if (ctx.context.returned?.twoFactorRedirect === true && ctx.context.signInChallengeUserId) {
    try {
      await settleLeftoverBackupCodeAttempts(db(), { userId: ctx.context.signInChallengeUserId, secretConfig: ctx.context.secretConfig, now: new Date() });
    } catch (error) {
      console.error('❌ Backup code restoration during sign-in failed', error);
    }
  }
  if (ctx.context.returned?.twoFactorRedirect === true && !await isMailDeliveryConfigured()) {
    ctx.context.returned = {
      ...ctx.context.returned,
      twoFactorMethods: ctx.context.returned.twoFactorMethods.filter(method => method !== 'otp')
    };
  }
}

async function renewValidatedSessionCookie(ctx) {
  if (ctx.path !== '/get-session' || !ctx.headers?.get('cookie')) return;
  const validated = ctx.context.returned;
  if (!validated?.session || !validated?.user) return;
  const cookieName = ctx.context.authCookies.sessionToken.name;
  const emitted = ctx.context.responseHeaders?.getSetCookie() ?? [];
  if (emitted.some(value => value.startsWith(`${cookieName}=`))) return;
  const dontRemember = Boolean(await ctx.getSignedCookie(
    ctx.context.authCookies.dontRememberToken.name, ctx.context.secret
  ));
  const maxAge = dontRemember ? undefined
    : Math.max(0, Math.floor((new Date(validated.session.expiresAt).getTime() - Date.now()) / 1000));
  await setSessionCookie(ctx, validated, dontRemember, { maxAge });
}

function readTrimmedConfigString(value) {
  if (value === undefined || value === null) {
    return '';
  }

  return String(value).trim();
}

function resolveEmailFromAddress(runtimeFromAddress) {
  const runtimeValue = readTrimmedConfigString(runtimeFromAddress);
  if (runtimeValue) {
    return runtimeValue;
  }

  return DEFAULT_EMAIL_FROM;
}

function resolveSmtpPort(runtimeSmtpPort) {
  const smtpPort = Number.parseInt(runtimeSmtpPort, 10);
  if (Number.isInteger(smtpPort) && smtpPort > 0 && smtpPort <= 65535) {
    return smtpPort;
  }

  return 587;
}

// better-auth hands hooks a Fetch `Headers` instance (see better-call's router:
// `headers: request.headers`), so header reads MUST go through `.get()`.
// Bracket indexing a Headers object always yields undefined.
function readAuthAttemptHeader(headers, headerName) {
  return readTrimmedConfigString(headers.get(headerName));
}

function readAuthAttemptIp(headers) {
  // Only the canonical header is trusted. The /api/auth/* request adapter in
  // server.js is its sole writer and strips every client-supplied forwarding
  // header before better-auth sees the request.
  const clientIp = readAuthAttemptHeader(headers, CANONICAL_CLIENT_IP_HEADER);
  if (clientIp) {
    return clientIp;
  }

  return 'unknown';
}

function readAuthAttemptUserAgent(headers) {
  const userAgent = readAuthAttemptHeader(headers, 'user-agent');
  if (userAgent) {
    return userAgent;
  }

  return 'unknown';
}

function isExplicitLocalEmailDebugEnabled() {
  return process.env.NODE_ENV !== 'production' && process.env[EXPLICIT_DEV_CONSOLE_EMAIL_FLAG] === 'true';
}

function maskEmailForLog(email) {
  if (typeof email !== 'string') {
    return '[redacted-email]';
  }

  const trimmed = email.trim();
  const angleMatch = trimmed.match(/<([^>]+)>/);
  const rawEmail = angleMatch ? angleMatch[1] : trimmed;
  const atIndex = rawEmail.indexOf('@');

  if (atIndex <= 0 || atIndex === rawEmail.length - 1) {
    return '[redacted-email]';
  }

  const local = rawEmail.slice(0, atIndex);
  const domain = rawEmail.slice(atIndex + 1);
  const domainLabels = domain.split('.');
  const primaryDomain = domainLabels[0] || '';
  const maskedLocal = local.length <= 2
    ? `${local.charAt(0) || '*'}*`
    : `${local.charAt(0)}***${local.charAt(local.length - 1)}`;
  const maskedPrimaryDomain = primaryDomain.length <= 2
    ? `${primaryDomain.charAt(0) || '*'}*`
    : `${primaryDomain.charAt(0)}***${primaryDomain.charAt(primaryDomain.length - 1)}`;
  const maskedEmail = `${maskedLocal}@${maskedPrimaryDomain}${domainLabels.length > 1 ? `.${domainLabels.slice(1).join('.')}` : ''}`;

  return angleMatch ? trimmed.replace(rawEmail, maskedEmail) : maskedEmail;
}

function summarizeUserForLog(user) {
  return {
    hasUserId: Boolean(user?.id),
    email: maskEmailForLog(user?.email)
  };
}

function requireUserNameForEmail(user, context) {
  const name = readTrimmedConfigString(user?.name);
  if (!name) {
    throw new Error(`${context} requires user.name`);
  }
  return name;
}

function normalizeAuthUserData(user, { requireName }) {
  const hasName = Object.prototype.hasOwnProperty.call(user || {}, 'name');
  if (!hasName && !requireName) {
    return user;
  }
  try {
    return { ...user, name: normalizeDisplayLabel(user?.name) };
  } catch (error) {
    throw new APIError('UNPROCESSABLE_ENTITY', {
      message: error.message,
      code: error.code || 'USER_DISPLAY_NAME_INVALID'
    });
  }
}

// invite failures are an expected registration precondition, not a
// server fault — surface them as FORBIDDEN with the typed invite code, and let
// every other error propagate untouched.
function throwInviteFailureAsApiError(error) {
  if (error instanceof InviteRedemptionError) {
    throw new APIError('FORBIDDEN', {
      message: error.message,
      code: error.code
    });
  }
  throw error;
}

const INVITE_CODE_REQUIRED_MESSAGE = 'An invite code is required to register.';
const EXPECTED_BETTER_AUTH_REFUSAL_MESSAGES = Object.freeze([
  INVITE_CODE_REQUIRED_MESSAGE.split(' ').join('_')
]);

function logBetterAuthEvent(level, message, ...args) {
  const text = String(message);
  const effectiveLevel = EXPECTED_BETTER_AUTH_REFUSAL_MESSAGES.includes(text) ? 'info' : level;
  const line = `[BetterAuth] ${text}`;
  if (effectiveLevel === 'error') {
    console.error(line, ...args);
    return;
  }
  if (effectiveLevel === 'warn') {
    console.warn(line, ...args);
    return;
  }
  console.log(line, ...args);
}

function throwInviteCodeRequired() {
  throw new APIError('FORBIDDEN', {
    message: INVITE_CODE_REQUIRED_MESSAGE,
    code: 'INVITE_CODE_REQUIRED'
  });
}

async function resolveSignupInviteCode(hookCtx) {
  if (hookCtx?.path === '/sign-up/email') {
    return String(hookCtx.body?.inviteCode ?? '');
  }
  if (hookCtx?.path === '/callback/:id') {
    const oauthState = await getOAuthState();
    return String(oauthState?.inviteCode ?? '');
  }
  throwInviteCodeRequired();
}

function extractFirstUrlForLog(...sources) {
  const urlPattern = /https?:\/\/[^\s"'<>]+/i;
  for (const source of sources) {
    if (typeof source !== 'string' || source.trim() === '') {
      continue;
    }
    const match = source.match(urlPattern);
    if (match) {
      return match[0];
    }
  }
  return null;
}

function shapeAuthContextUsers(ctx) {
  if (ctx?.context?.newSession?.user) {
    ctx.context.newSession.user = shapeAuthenticatedUser(ctx.context.newSession.user);
  }

  const returned = ctx?.context?.returned;
  if (!returned || typeof returned !== 'object') {
    return;
  }

  if (returned.user) {
    returned.user = shapeAuthenticatedUser(returned.user);
  }

  if (returned.session?.user) {
    returned.session = {
      ...returned.session,
      user: shapeAuthenticatedUser(returned.session.user)
    };
  }
}

function exposeNewSessionBearerToken(ctx) {
  const sessionToken = ctx?.context?.newSession?.session?.token;
  const sessionUser = ctx?.context?.newSession?.user;
  if (typeof sessionToken !== 'string' || sessionToken.trim() === '' || !sessionUser) {
    return;
  }

  const returned = ctx.context.returned && typeof ctx.context.returned === 'object'
    ? ctx.context.returned
    : {};

  ctx.context.returned = {
    ...returned,
    token: sessionToken.trim(),
    user: returned.user || sessionUser
  };
}

function buildInactiveAccountPayload(status) {
  return {
    code: 'ACCOUNT_INACTIVE',
    status: status ?? 'UNKNOWN',
    message: getInactiveUserProfileMessage(status)
  };
}

async function revokeNewSession(ctx) {
  const sessionToken = ctx?.context?.newSession?.session?.token;

  if (sessionToken && ctx?.context?.internalAdapter?.deleteSession) {
    try {
      await ctx.context.internalAdapter.deleteSession(sessionToken);
    } catch (error) {
      console.error('Failed to revoke new Better Auth session:', error);
    }
  }

  try {
    deleteSessionCookie(ctx);
  } catch (error) {
    console.error('Failed to clear Better Auth session cookie:', error);
  }

  if (ctx?.context) {
    ctx.context.newSession = null;
  }
}

async function enforceNewSessionProfileAccess(ctx, user, options = {}) {
  const {
    statusOverride = null,
    denyResponse = false,
    mutateResponse = false
  } = options;

  const sessionToken = ctx?.context?.newSession?.session?.token;
  if (!sessionToken || !user?.id) {
    return { allowed: true, status: statusOverride ?? 'UNKNOWN' };
  }

  const effectiveStatus = statusOverride ?? (await userProfilesDb.getUserProfile(user.id))?.status ?? 'UNKNOWN';

  if (isActiveUserProfileStatus(effectiveStatus)) {
    return { allowed: true, status: effectiveStatus };
  }

  const inactivePayload = buildInactiveAccountPayload(effectiveStatus);
  await revokeNewSession(ctx);

  if (denyResponse && ctx?.reply && typeof ctx.reply.code === 'function') {
    ctx.reply.code(403);
  }

  if ((denyResponse || mutateResponse) && ctx?.context) {
    const priorReturned = ctx.context.returned && typeof ctx.context.returned === 'object'
      ? ctx.context.returned
      : {};

    ctx.context.returned = {
      ...priorReturned,
      ...inactivePayload,
      token: null,
      user: priorReturned.user || user
    };

    if (ctx.context.returned.session) {
      delete ctx.context.returned.session;
    }
  }

  return {
    allowed: false,
    status: inactivePayload.status
  };
}

function createTransport({ smtpHost, smtpPort }) {
  if (smtpHost) {
    const implicitTls = smtpPort === 465;
    console.log('📧 SMTP delivery configured', {
      host: smtpHost,
      port: smtpPort,
      implicitTls,
      userConfigured: Boolean(process.env.SMTP_USER)
    });
    return createSmtpTransport({
      host: smtpHost,
      port: smtpPort,
      user: process.env.SMTP_USER,
      password: process.env.SMTP_PASS,
      rejectUnauthorized: process.env.NODE_ENV === 'production'
    });
  }

  if (isExplicitLocalEmailDebugEnabled()) {
    console.warn(`⚠️ SMTP not configured; console email delivery enabled via ${EXPLICIT_DEV_CONSOLE_EMAIL_FLAG}`);
    return {
      sendMail: async (opts = {}) => {
        console.log('[DEV-EMAIL]', {
          to: maskEmailForLog(opts.to),
          subject: typeof opts.subject === 'string' ? opts.subject : '(no subject)',
          url: extractFirstUrlForLog(opts.text, opts.html)
        });
        return { messageId: 'dev-' + Date.now() };
      },
    };
  }

  console.warn('⚠️ SMTP not configured; email delivery is disabled');
  return {
    sendMail: async (opts = {}) => {
      console.error('❌ Email delivery unavailable', {
        to: maskEmailForLog(opts.to),
        subject: typeof opts.subject === 'string' ? opts.subject : '(no subject)'
      });
      throw new Error('SMTP is not configured and console email delivery is disabled');
    },
  };
}

let transporter;
let transporterSignature = null;
let runtimeConfigUnsubscribe = null;

async function getRuntimeEmailConfig() {
  const snapshot = await getRuntimeConfigSnapshot();
  const smtpHost = readTrimmedConfigString(snapshot.values['smtp.host']);
  const smtpPort = resolveSmtpPort(snapshot.values['smtp.port']);
  const fromAddress = resolveEmailFromAddress(snapshot.values['smtp.fromAddress']);
  return { smtpHost, smtpPort, fromAddress };
}

async function getRuntimeSocialConfig() {
  const snapshot = await getRuntimeConfigSnapshot();
  const values = snapshot.values;
  return {
    providersCsv: values['auth.social.providersCsv'],
    discord: {
      clientId: values['auth.social.discord.clientId'],
      clientSecret: values['auth.social.discord.clientSecret']
    },
    google: {
      clientId: values['auth.social.google.clientId'],
      clientSecret: values['auth.social.google.clientSecret']
    },
    apple: {
      clientId: values['auth.social.apple.clientId'],
      clientSecret: values['auth.social.apple.clientSecret']
    },
    microsoft: {
      clientId: values['auth.social.microsoft.clientId'],
      clientSecret: values['auth.social.microsoft.clientSecret'],
      tenantId: values['auth.social.microsoft.tenantId']
    }
  };
}

async function getMailDeliveryContext() {
  const runtimeEmailConfig = await getRuntimeEmailConfig();
  const signature = JSON.stringify({
    smtpHost: runtimeEmailConfig.smtpHost,
    smtpPort: runtimeEmailConfig.smtpPort,
    smtpUser: readTrimmedConfigString(process.env.SMTP_USER),
    smtpPassPresent: Boolean(process.env.SMTP_PASS)
  });

  if (!transporter || transporterSignature !== signature) {
    transporter = createTransport(runtimeEmailConfig);
    transporterSignature = signature;
  }

  return {
    transporter,
    fromAddress: runtimeEmailConfig.fromAddress
  };
}

async function sendTwoFactorOtpEmail(user, otp) {
  const userName = requireUserNameForEmail(user, 'Two-factor OTP email');
  console.log('📧 Attempting two-factor OTP email', summarizeUserForLog(user));
  const mailDelivery = await getMailDeliveryContext();
  await mailDelivery.transporter.sendMail({
    from: mailDelivery.fromAddress,
    to: user.email,
    subject: 'Your Speakeasy.im verification code',
    html: `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
        <div style="background-color: #1e293b; padding: 20px; text-align: center;">
          <h1 style="color: #f1f5f9; margin: 0;">Speakeasy.im</h1>
        </div>
        <div style="background-color: #f8fafc; padding: 30px;">
          <h2 style="color: #1e293b; margin-bottom: 20px;">Two-Factor Verification</h2>
          <p style="color: #475569; line-height: 1.6;">Hi ${escapeHtml(userName)},</p>
          <p style="color: #475569; line-height: 1.6;">
            Your Speakeasy.im verification code is:
          </p>
          <p style="color: #1e293b; font-size: 32px; font-weight: bold; letter-spacing: 8px; text-align: center; margin: 30px 0;">
            ${otp}
          </p>
          <p style="color: #64748b; font-size: 14px;">
            This code expires in 3 minutes. If you didn't request it, you can ignore this email.
          </p>
        </div>
        <div style="background-color: #1e293b; padding: 20px; text-align: center;">
          <p style="color: #94a3b8; margin: 0; font-size: 14px;">
            © Speakeasy.im. All rights reserved.
          </p>
        </div>
      </div>
    `,
    text: `Your Speakeasy.im verification code is ${otp}. It expires in 3 minutes.\n\nIf you didn't request this, you can ignore this email.`
  });
  console.log('✅ Two-factor OTP email accepted by delivery transport', summarizeUserForLog(user));
}

async function logTwoFactorChallengeIssued(ctx, user) {
  await logEvent({
    actorId: user.id,
    action: 'USER_LOGIN_2FA_CHALLENGE_ISSUED',
    targetType: 'user',
    targetId: user.id,
    data: sanitizeAuthData({
      email: user.email,
      ip: ctx.context.auditData?.ip || 'unknown',
      userAgent: ctx.context.auditData?.userAgent || 'unknown',
      sessionToken: '[REDACTED]',
      password: '[REDACTED]',
      cookies: '[REDACTED]'
    })
  });
}

async function issuePendingTwoFactorChallenge(ctx, user, identifierPrefix) {
  const cookie = ctx.context.createAuthCookie(TWO_FACTOR_PENDING_COOKIE_NAME, { maxAge: TWO_FACTOR_PENDING_MAX_AGE_SECONDS });
  const identifier = `${identifierPrefix}${generateRandomString(20)}`;
  const attemptsIdentifier = `2fa-attempts-${identifier}`;
  const expiresAt = new Date(Date.now() + TWO_FACTOR_PENDING_MAX_AGE_SECONDS * 1000);
  const discard = async () => {
    await ctx.context.internalAdapter.deleteVerificationByIdentifier(identifier);
    await ctx.context.internalAdapter.deleteVerificationByIdentifier(attemptsIdentifier);
    expireCookie(ctx, cookie);
  };
  try {
    await ctx.context.internalAdapter.createVerificationValue({ value: user.id, identifier, expiresAt });
    await ctx.context.internalAdapter.createVerificationValue({ value: '0', identifier: attemptsIdentifier, expiresAt });
    await ctx.setSignedCookie(cookie.name, identifier, ctx.context.secret, cookie.attributes);
  } catch (error) {
    await discard();
    throw error;
  }
  return { identifier, discard };
}

async function resolveTwoFactorAttempt(ctx, instance) {
  const activeSession = await instance.api.getSession({ headers: ctx.headers });
  if (activeSession?.user?.id) return { accountId: activeSession.user.id, pendingIdentifier: null };
  const cookie = ctx.context.createAuthCookie(TWO_FACTOR_PENDING_COOKIE_NAME);
  const pendingIdentifier = (await ctx.getSignedCookie(cookie.name, ctx.context.secret)) || null;
  if (!pendingIdentifier) return { accountId: null, pendingIdentifier: null };
  const verification = await ctx.context.internalAdapter.findVerificationValue(pendingIdentifier);
  return { accountId: verification?.value ?? null, pendingIdentifier };
}

async function handOffVerifiedSessionToDesktop(ctx) {
  const { token, user } = ctx.context.returned;
  const handoff = settleDesktopSocialFlowFromTwoFactor({
    twoFactorIdentifier: ctx.context.pendingTwoFactorIdentifier,
    session: { token, user: shapeAuthenticatedUser(user), discardSession: () => ctx.context.internalAdapter.deleteSession(token) }
  });
  deleteSessionCookie(ctx);
  ctx.context.newSession = null;
  const handedOff = handoff.ok === true && handoff.status === 'completed';
  if (!handedOff) await ctx.context.internalAdapter.deleteSession(token);
  ctx.context.returned = { status: handedOff };
}

async function completeLoginAudit(ctx, user, auditData) {
  await logEvent({
    actorId: user.id,
    action: 'USER_LOGIN_SUCCESS',
    targetType: 'user',
    targetId: user.id,
    data: sanitizeAuthData({
      email: user.email,
      ip: auditData?.ip || 'unknown',
      userAgent: auditData?.userAgent || 'unknown',
      requiresPasswordChange: user.requiresPasswordChange,
      sessionToken: '[REDACTED]',
      password: '[REDACTED]',
      cookies: '[REDACTED]'
    })
  });
  console.log('📝 Login audit log written', summarizeUserForLog(user));
}

async function recordTwoFactorVerifyFailure(ctx) {
  const now = new Date();
  await db()
    .insertInto('two_factor_verify_attempts')
    .values({
      user_id: ctx.context.twoFactorAttemptAccountId,
      consecutive_failures: 1,
      last_failure_at: now,
      updated_at: now
    })
    .onConflict((oc) => oc.column('user_id').doUpdateSet({
      consecutive_failures: (eb) => eb(
        'two_factor_verify_attempts.consecutive_failures',
        '+',
        1
      ),
      last_failure_at: now,
      updated_at: now
    }))
    .execute();

  await logEvent({
    actorId: null,
    action: 'USER_LOGIN_2FA_FAILED',
    targetType: 'user',
    targetId: ctx.context.twoFactorAttemptAccountId,
    data: sanitizeAuthData({
      ip: ctx.context.auditData?.ip || 'unknown',
      userAgent: ctx.context.auditData?.userAgent || 'unknown',
      path: ctx.path,
      specificError: '[REDACTED]'
    })
  });
}

// Initialize auth asynchronously to handle database connection
let authInstance = null;
let authBuildChain = Promise.resolve();
let configuredSocialProviderMetadata = [];
let socialProvidersRuntimeEnabled = false;

export async function initializeAuth() {
  if (authInstance) {
    return authInstance;
  }
  return queueAuthBuild(false);
}

export async function rebuildAuth() {
  try {
    return await queueAuthBuild(true);
  } catch (error) {
    console.error('❌ Failed to rebuild auth', error);
    throw error;
  }
}

function queueAuthBuild(force) {
  const build = async () => {
    if (!force && authInstance) return authInstance;
    const { instance, socialState } = await buildAuthInstance();
    authInstance = instance;
    _authCache = instance;
    configuredSocialProviderMetadata = socialState.configuredSocialProviderMetadata;
    socialProvidersRuntimeEnabled = socialState.socialProvidersRuntimeEnabled;
    return instance;
  };
  authBuildChain = authBuildChain.then(build, build);
  return authBuildChain;
}

// Matches better-auth's own hardcoded twoFactor default (2592e3 s = 30 days),
// so behavior is unchanged until an admin edits the runtime-config key.
const DEFAULT_TRUST_DEVICE_MAX_AGE_SEC = 2592000;

// better-auth bakes the trust-device expiry into the verification row at
// issuance, so shortening auth.twoFactor.trustDeviceMaxAgeSec does NOT touch
// already-issued rows — this purge enforces the currently effective cap
// against row age, which is what makes administrative shortening fail-closed
//. Rows the plugin can no longer find fall through to a full 2FA
// challenge.
async function purgeStaleTrustDeviceRecords() {
  const maxAgeSec = await getRuntimeConfigValue(
    'auth.twoFactor.trustDeviceMaxAgeSec',
    DEFAULT_TRUST_DEVICE_MAX_AGE_SEC
  );
  const cutoff = new Date(Date.now() - maxAgeSec * 1000);
  const result = await db()
    .deleteFrom('verification')
    .where('identifier', 'like', 'trust-device-%')
    .where('createdAt', '<', encodeAuthDate(cutoff))
    .executeTakeFirst();
  return {
    cutoff: cutoff.toISOString(),
    deletedRows: Number(result?.numDeletedRows || 0)
  };
}

async function buildAuthInstance() {
  const betterAuthSecret = requireSecureBetterAuthSecret(process.env);

  if (!runtimeConfigUnsubscribe) {
    runtimeConfigUnsubscribe = subscribeRuntimeConfigChanges(({ changedKeys = [] }) => {
      if (changedKeys.some((key) => key === 'smtp.host' || key === 'smtp.port')) {
        transporter = null;
        transporterSignature = null;
      }
      if (changedKeys.some((key) => key.startsWith('auth.social.') || key === 'auth.twoFactor.trustDeviceMaxAgeSec')) {
        rebuildAuth().catch((error) => {
          console.error('❌ Failed to rebuild auth after auth config change:', error);
        });
      }
      if (changedKeys.includes('auth.twoFactor.trustDeviceMaxAgeSec')) {
        purgeStaleTrustDeviceRecords().catch((error) => {
          console.error('❌ Failed to purge stale trust-device records after config change:', error);
        });
      }
    });
  }

  const authDatabase = await getBetterAuthDatabase();

  // Read feature flags for auth config
  const requireEmailVerification = await getRuntimeConfigValue(
    'auth.requireEmailVerification',
    await getAppFeature('require_email_verification')
  );
  const trustDeviceMaxAgeSec = await getRuntimeConfigValue(
    'auth.twoFactor.trustDeviceMaxAgeSec',
    DEFAULT_TRUST_DEVICE_MAX_AGE_SEC
  );
  const getRequireManualApproval = async () =>
    getRuntimeConfigValue(
      'auth.requireManualApproval',
      await getAppFeature('require_manual_approval')
    );
  const runtimeClientOrigin = await getCanonicalClientOrigin();
  const canonicalServerOrigin = getCanonicalServerOrigin();
  const twoFactorStepLocation = (callbackURL) => {
    const target = new URL(callbackURL, canonicalServerOrigin);
    const step = new URL('/auth/login', canonicalServerOrigin);
    step.searchParams.set('step', 'two-factor');
    if (target.origin === canonicalServerOrigin) step.searchParams.set('redirect', `${target.pathname}${target.search}`);
    return step.toString();
  };
  const normalizedDomain = normalizeDomainHost(process.env.DOMAIN);
  const socialLoginFeatureFlagEnabled = await getAppFeature('features.socialLogin');
  let configuredSocialProviders = [];
  let hasConfiguredSocialProviders = false;
  let socialAuthRuntimeEnabled = false;
  let socialProvidersConfig;
  let socialAccountLinkingConfig;
  let configuredSocialProviderIds = [];
  let configuredSocialProviderMetadata = [];

  if (socialLoginFeatureFlagEnabled) {
    const runtimeSocialConfig = await getRuntimeSocialConfig();
    configuredSocialProviders = getConfiguredSocialProviders(runtimeSocialConfig);
    configuredSocialProviderIds = configuredSocialProviders.map((provider) => provider.id);
    hasConfiguredSocialProviders = configuredSocialProviders.length > 0;
    socialAuthRuntimeEnabled = hasConfiguredSocialProviders;
    configuredSocialProviderMetadata = getPublicSocialProviderMetadata(configuredSocialProviders);
    if (socialAuthRuntimeEnabled) {
      socialProvidersConfig = buildSocialProvidersConfig(configuredSocialProviders);
      socialAccountLinkingConfig = buildSocialAccountLinkingConfig({
        socialLoginEnabled: socialAuthRuntimeEnabled,
        providerIds: configuredSocialProviderIds
      });
    }
  } else {
    configuredSocialProviderIds = [];
    configuredSocialProviderMetadata = [];
  }

  const accountOptions = socialAuthRuntimeEnabled
    ? {
      accountLinking: socialAccountLinkingConfig
    }
    : undefined;
  const passwordResetPageUrl = new URL('/auth/reset-password', canonicalServerOrigin).toString();
  const trustedOrigins = [
    runtimeClientOrigin,
    canonicalServerOrigin
  ];
  if (configuredSocialProviders.some((provider) => provider.id === 'apple')) {
    trustedOrigins.push('https://appleid.apple.com');
  }

  if (socialLoginFeatureFlagEnabled && !hasConfiguredSocialProviders) {
    console.warn('⚠️ Social login is enabled but no provider credentials are configured. Set auth.social.* keys in the admin panel.');
  }

  async function provisionUserProfileAndRoles(ctx, { user, registrationMethod, auditData }) {
    try {
      const existingProfile = await userProfilesDb.getUserProfile(user.id);
      if (existingProfile) return { initialStatus: existingProfile.status ?? 'UNKNOWN' };
      const emailVerificationRequired = requireEmailVerification;
      const manualApprovalRequired = await getRequireManualApproval();
      const verifiedForStatus = registrationMethod === 'email-password' ? Boolean(user.emailVerified) : true;
      const initialStatus = verifiedForStatus || !emailVerificationRequired
        ? (manualApprovalRequired ? 'PENDING_MANUAL_APPROVAL' : 'ACTIVE')
        : 'PENDING_EMAIL_VERIFICATION';
      return await provisionAccount({
        userId: user.id, email: user.email, initialStatus,
        claimId: ctx.context.signupInviteClaimId ?? null,
        requireInviteClaim: await getAppFeature('require_invite_code'),
        registrationAuditData: sanitizeAuthData({
          email: user.email, name: user.name, registrationMethod, initialStatus,
          emailVerificationRequired, manualApprovalRequired, ip: auditData?.ip || 'unknown',
          password: '[REDACTED]', session: '[REDACTED]', tokens: '[REDACTED]'
        })
      });
    } catch (error) {
      await revokeNewSession(ctx);
      if (error instanceof InviteRedemptionError) throwInviteFailureAsApiError(error);
      if (error.code === 'ACCOUNT_SETUP_INCOMPLETE') {
        throw new APIError(403, { code: 'ACCOUNT_SETUP_INCOMPLETE', message: 'Your account setup did not finish. Ask the server admin to finish it on the Users page.' });
      }
      console.error('❌ Account provisioning failed', summarizeUserForLog(user), error);
      throw new APIError('INTERNAL_SERVER_ERROR', { code: 'ACCOUNT_PROVISIONING_FAILED', message: 'Your account was created but could not be set up. Try signing in again.' });
    }
  }

  async function releaseUnclaimedSignup(ctx) {
    if (!ctx.context.signupInviteClaimId || ctx.context.newSession?.user) return;
    try {
      await releaseUnusedInviteSignupClaim({ claimId: ctx.context.signupInviteClaimId });
    } catch (error) {
      console.error('❌ Unused signup invite claim could not be released', error);
    }
  }

  let instance;
  instance = betterAuth({
    secret: betterAuthSecret,
    database: authDatabase,
    baseURL: canonicalServerOrigin,
    basePath: '/api/auth',
    logger: {
      level: 'warn',
      log: logBetterAuthEvent
    },
    plugins: [
      twoFactor({
        issuer: 'Speakeasy.im',
        trustDeviceMaxAge: trustDeviceMaxAgeSec,
        accountLockout: { enabled: false },
        otpOptions: {
          storeOTP: 'hashed',
          sendOTP: async ({ user, otp }) => {
            try {
              await sendTwoFactorOtpEmail(user, otp);
            } catch (error) {
              recordMailDeliveryFailure();
              throw error;
            }
          }
        }
      }),
      bearer(),
      { id: 'speakeasy-credentials', hooks: { after: [{
        matcher: context => context.path === '/sign-in/email',
        handler: createAuthMiddleware(async (ctx) => { await settleSignInCredentials(ctx); })
      }] } }
    ],
    rateLimit: {
      // The `http.auth.flows` policy on /api/auth/* is the single authority for this
      // surface (admin-editable runtime config). Better-Auth's own limiter is a
      // second, hard-coded one (3 per 10s on /sign-in*), so it stays off.
      enabled: false
    },
    advanced: {
      ipAddress: {
        ipAddressHeaders: [CANONICAL_CLIENT_IP_HEADER]
      }
    },
    socialProviders: socialAuthRuntimeEnabled ? socialProvidersConfig : undefined,
    account: accountOptions,
    session: {
      expiresIn: AUTH_SESSION_EXPIRES_IN_SECONDS,
      updateAge: AUTH_SESSION_UPDATE_AGE_SECONDS,
      cookieOptions: {
        httpOnly: true,
        secure: true,
        sameSite: 'lax', // Allow cross-site requests
        domain: process.env.NODE_ENV === 'production' ? normalizedDomain || undefined : undefined,
        maxAge: AUTH_SESSION_EXPIRES_IN_SECONDS
      }
    },
    emailAndPassword: {
      enabled: true,
      revokeSessionsOnPasswordReset: false,
      resetPasswordTokenExpiresIn: PASSWORD_RESET_LINK_TTL_SECONDS,
      onPasswordReset: async ({ user }) => {
        try {
          await fenceCredentialChange(db(), { userId: user.id, keepSessionToken: null, retireResetLinks: true });
        } catch (error) {
          console.error('❌ Credential fence after password reset failed', summarizeUserForLog(user), error);
          throw new APIError('INTERNAL_SERVER_ERROR', { code: 'PASSWORD_RESET_FENCE_INCOMPLETE', message: 'Your password was changed, but some devices could not be signed out. Sign in with the new password, then reset it again from a device you trust.' });
        }
      },
      sendResetPassword: async ({ user, url, token }) => {
        const admission = await admitPasswordResetLink({ userId: user.id, email: user.email, token });
        if (admission !== 'admitted') {
          console.log('📧 Password reset email not sent', { ...summarizeUserForLog(user), admission });
          return;
        }
        const resetLink = url;
        console.log('📧 Attempting password reset email', summarizeUserForLog(user));

        try {
          const userName = requireUserNameForEmail(user, 'Password reset email');
          const mailDelivery = await getMailDeliveryContext();
          await mailDelivery.transporter.sendMail({
            from: mailDelivery.fromAddress,
            to: user.email,
            subject: 'Reset Your Password - Speakeasy.im',
            html: `
              <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
                <div style="background-color: #1e293b; padding: 20px; text-align: center;">
                  <h1 style="color: #f1f5f9; margin: 0;">Speakeasy.im</h1>
                </div>
                <div style="background-color: #f8fafc; padding: 30px;">
                  <h2 style="color: #1e293b; margin-bottom: 20px;">Reset Your Password</h2>
                  <p style="color: #475569; line-height: 1.6;">
                    Hi ${escapeHtml(userName)},
                  </p>
                  <p style="color: #475569; line-height: 1.6;">
                    You requested to reset your password. Click the button below to create a new password:
                  </p>
                  <div style="text-align: center; margin: 30px 0;">
                    <a href="${escapeAttribute(resetLink)}"
                       style="background-color: #3b82f6; color: white; padding: 12px 30px;
                              text-decoration: none; border-radius: 5px; display: inline-block;">
                      Reset Password
                    </a>
                  </div>
                  <p style="color: #475569; line-height: 1.6;">
                    Or copy and paste this link into your browser:
                  </p>
                  <p style="color: #3b82f6; word-break: break-all; line-height: 1.6;">
                    ${escapeHtml(resetLink)}
                  </p>
                  <p style="color: #64748b; font-size: 14px; margin-top: 30px;">
                    If you didn't request this password reset, you can safely ignore this email.
                    The link will expire in 1 hour.
                  </p>
                </div>
                <div style="background-color: #1e293b; padding: 20px; text-align: center;">
                  <p style="color: #94a3b8; margin: 0; font-size: 14px;">
                    © Speakeasy.im. All rights reserved.
                  </p>
                </div>
              </div>
            `,
            text: `
Reset Your Password

Hi ${userName},

You requested to reset your password. Use the link below to create a new password:

${resetLink}

If you didn't request this password reset, you can safely ignore this email.
The link will expire in 1 hour.

Best regards,
Speakeasy.im Team
            `.trim()
          });
          console.log('✅ Password reset email accepted by delivery transport', summarizeUserForLog(user));
        } catch (error) {
          recordMailDeliveryFailure();
          console.error('❌ Failed to send password reset email:', {
            ...summarizeUserForLog(user),
            error: error?.message || String(error)
          });
          throw error;
        }
        await retireOlderPasswordResetLinks(db(), { userId: user.id, token });
      },
    },
    emailVerification: {
      sendOnSignUp: requireEmailVerification,
      // Triggered by Better Auth on sign-up when present
      sendVerificationEmail: async ({ user, url }) => {
        const emailVerificationEnabled = requireEmailVerification;
        if (!emailVerificationEnabled) {
          console.log('📧 Email verification disabled via feature flag; skipping send');
          return;
        }

        console.log('📧 Attempting verification email', summarizeUserForLog(user));

        try {
          const userName = requireUserNameForEmail(user, 'Verification email');
          const mailDelivery = await getMailDeliveryContext();
          await mailDelivery.transporter.sendMail({
            from: mailDelivery.fromAddress,
            to: user.email,
            subject: 'Verify Your Email - Speakeasy.im',
            html: `
              <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
                <div style="background-color: #1e293b; padding: 20px; text-align: center;">
                  <h1 style="color: #f1f5f9; margin: 0;">Speakeasy.im</h1>
                </div>
                <div style="background-color: #f8fafc; padding: 30px;">
                  <h2 style="color: #1e293b; margin-bottom: 20px;">Verify Your Email Address</h2>
                  <p style="color: #475569; line-height: 1.6;">
                    Hi ${escapeHtml(userName)},
                  </p>
                  <p style="color: #475569; line-height: 1.6;">
                    Welcome to Speakeasy.im! Please verify your email address to complete your registration.
                  </p>
                  <div style="text-align: center; margin: 30px 0;">
                    <a href="${escapeAttribute(url)}"
                       style="background-color: #3b82f6; color: white; padding: 12px 30px;
                              text-decoration: none; border-radius: 5px; display: inline-block;">
                      Verify Email
                    </a>
                  </div>
                  <p style="color: #475569; line-height: 1.6;">
                    Or copy and paste this link into your browser:
                  </p>
                  <p style="color: #3b82f6; word-break: break-all; line-height: 1.6;">
                    ${escapeHtml(url)}
                  </p>
                  <p style="color: #64748b; font-size: 14px; margin-top: 30px;">
                    If you didn't create an account with Speakeasy.im, you can safely ignore this email.
                  </p>
                </div>
                <div style="background-color: #1e293b; padding: 20px; text-align: center;">
                  <p style="color: #94a3b8; margin: 0; font-size: 14px;">
                    © Speakeasy.im. All rights reserved.
                  </p>
                </div>
              </div>
            `,
            text: `
Verify Your Email Address

Hi ${userName},

Welcome to Speakeasy.im! Please verify your email address by clicking the link below:

${url}

If you didn't create an account with Speakeasy.im, you can safely ignore this email.

Best regards,
Speakeasy.im Team
            `.trim()
          });
          console.log('✅ Verification email accepted by delivery transport', summarizeUserForLog(user));
        } catch (error) {
          recordMailDeliveryFailure();
          console.error('❌ Failed to send verification email:', {
            ...summarizeUserForLog(user),
            error: error?.message || String(error)
          });
          throw new APIError('SERVICE_UNAVAILABLE', { code: 'MAIL_DELIVERY_FAILED', message: 'The verification email could not be sent. Try again later or ask the server admin.' });
        }
      },
    },
    trustedOrigins: Array.from(new Set(trustedOrigins)),
    databaseHooks: {
      verification: {
        create: {
          after: async (row, hookCtx) => {
            const sentChallenge = (hookCtx?.path === '/two-factor/send-otp' && row.identifier.startsWith('2fa-otp-'))
              || (hookCtx?.path === '/request-password-reset' && row.identifier.startsWith('reset-password:'));
            if (sentChallenge) hookCtx.context.mailChallengeRowId = row.id;
            if (hookCtx?.path === '/sign-in/email' && row.identifier.startsWith('trust-device-')) {
              hookCtx.context.trustDeviceSuccessorIdentifier = row.identifier;
            }
          }
        }
      },
      user: {
        create: {
          before: async (user, hookCtx) => {
            const data = normalizeAuthUserData(user, { requireName: true });
            if (!(await getAppFeature('require_invite_code'))) {
              return { data };
            }
            const inviteCode = await resolveSignupInviteCode(hookCtx);
            if (!inviteCode) {
              throwInviteCodeRequired();
            }
            const claim = await claimInviteForSignup({
              code: inviteCode,
              email: data.email
            }).catch(throwInviteFailureAsApiError);
            hookCtx.context.signupInviteClaimId = claim.id;
            return { data };
          }
        },
        update: {
          before: async (user) => ({ data: normalizeAuthUserData(user, { requireName: false }) })
        }
      }
    },
    hooks: {
      before: createAuthMiddleware(async (ctx) => {

        const invalidPasswordChange = ctx.path === '/change-password' && ctx.body?.revokeOtherSessions !== true;
        if (ctx.path === '/reset-password') {
          const token = ctx.body?.token || ctx.query?.token;
          const newPassword = ctx.body?.newPassword;
          const { minPasswordLength, maxPasswordLength } = ctx.context.password.config;
          if (typeof token === 'string' && typeof newPassword === 'string'
            && newPassword.length >= minPasswordLength && newPassword.length <= maxPasswordLength) {
            const link = await ctx.context.internalAdapter.findVerificationValue(`reset-password:${token}`);
            if (link && link.expiresAt > new Date()) {
              await fenceCredentialChange(db(), { userId: link.value, keepSessionToken: null, retireResetLinks: false });
            }
          }
        }
        const invalidTwoFactorMethod = ctx.path === '/two-factor/enable' && (ctx.body?.method ?? 'totp') !== 'totp';
        if (invalidPasswordChange || invalidTwoFactorMethod) {
          throw new APIError('BAD_REQUEST', invalidPasswordChange ? {
            message: 'Changing a password must revoke every other session.',
            code: 'PASSWORD_CHANGE_MUST_REVOKE_OTHER_SESSIONS'
          } : {
            message: 'Two-factor authentication uses an authenticator app.',
            code: 'TWO_FACTOR_METHOD_UNSUPPORTED'
          });
        }

        if (ctx.path === '/two-factor/enable') {
          const session = await instance.api.getSession({ headers: ctx.headers });
          if (session?.user?.twoFactorEnabled === true) {
            throw new APIError('CONFLICT', {
              code: 'TWO_FACTOR_ALREADY_ENABLED',
              message: 'Two-factor authentication is already on for this account. Reopen Settings to see it.'
            });
          }
        }

        if (ctx.path === '/request-password-reset' && ctx.body && typeof ctx.body === 'object') {
          if (ctx.body.redirectTo !== undefined) {
            throw new APIError('UNPROCESSABLE_ENTITY', {
              message: "Password reset links always open this server's reset page.",
              code: 'PASSWORD_RESET_REDIRECT_SERVER_OWNED'
            });
          }
          ctx.body.redirectTo = passwordResetPageUrl;
        }
        const explicitMailRequest = ['/two-factor/send-otp', '/request-password-reset', '/send-verification-email'].includes(ctx.path);
        if (explicitMailRequest && !await isMailDeliveryConfigured()) {
          throw new APIError('SERVICE_UNAVAILABLE', {
            code: 'MAIL_DELIVERY_UNAVAILABLE',
            message: ctx.path === '/request-password-reset'
              ? 'This server cannot send email. Ask the server admin for a password reset link.'
              : 'This server cannot send email right now. Ask the server admin to set up email.'
          });
        }
        if (ctx.path === '/sign-up/email') {
          ctx.body.name = normalizeAuthUserData({ name: ctx.body?.name }, { requireName: true }).name;
        }

        // Audit authentication attempts without retaining credentials or codes.
        if (
          (ctx.path === '/sign-in/email' && ctx.body?.email)
          || TWO_FACTOR_VERIFY_PATHS.includes(ctx.path)
        ) {
          if (ctx.path === '/sign-in/email') {
            const trustValue = await ctx.getSignedCookie(ctx.context.createAuthCookie('trust_device').name, ctx.context.secret);
            const trustIdentifier = typeof trustValue === 'string' ? trustValue.split('!')[1] : null;
            if (trustIdentifier) {
              ctx.context.trustDeviceSnapshot = await readTrustDeviceRow(db(), { identifier: trustIdentifier });
            }
          }
          const email = ctx.body?.email ?? null;
          if (email) {
            console.log('📧 Login attempt detected', { email: maskEmailForLog(email) });
          }

          // Store SANITIZED audit data for later use - NEVER store passwords!
          ctx.context.auditData = sanitizeAuthData({
            email,
            ip: readAuthAttemptIp(ctx.headers),
            userAgent: readAuthAttemptUserAgent(ctx.headers),
            // SECURITY: Explicitly exclude password and other sensitive data
            password: '[REDACTED]', // Never log passwords
            body: '[REDACTED]'       // Never log full request body
          });
        }

        if (TWO_FACTOR_VERIFY_PATHS.includes(ctx.path)) {
          const attempt = await resolveTwoFactorAttempt(ctx, instance);
          if (attempt.accountId) await repairConfirmedEnrollment(db(), { userId: attempt.accountId });
          ctx.context.twoFactorAttemptAccountId = attempt.accountId;
          ctx.context.pendingTwoFactorIdentifier = attempt.pendingIdentifier;
          if (attempt.pendingIdentifier?.startsWith(DESKTOP_TWO_FACTOR_IDENTIFIER_PREFIX)
            && !hasLiveDesktopSocialTwoFactorFlow(attempt.pendingIdentifier)) {
            throw new APIError('CONFLICT', {
              message: 'This sign-in took too long. Go back to Speakeasy and start again.',
              code: 'DESKTOP_SOCIAL_SIGN_IN_EXPIRED'
            });
          }
          const accountId = attempt.accountId;
          if (ctx.path === '/two-factor/verify-backup-code' && accountId && attempt.pendingIdentifier !== null) {
            const args = { userId: accountId, secretConfig: ctx.context.secretConfig };
            const settling = await settleLeftoverBackupCodeAttempts(db(), { ...args, now: new Date() });
            if (settling.includes(ctx.body.code)) {
              throw new APIError('CONFLICT', { code: 'TWO_FACTOR_BACKUP_CODE_SETTLING', message: 'This backup code is still being checked. Try it again in a minute.' });
            }
            if ((await readBackupCodes(db(), args))?.codes.includes(ctx.body.code)) {
              const attemptId = crypto.randomUUID();
              if (await recordBackupCodeAttempt(db(), { ...args, attemptId, code: ctx.body.code, now: new Date() })) ctx.context.backupCodeAttemptId = attemptId;
            }
          }
          if (accountId && ctx.path !== '/two-factor/verify-backup-code') {
            const attemptRow = await db()
              .selectFrom('two_factor_verify_attempts')
              .select(['consecutive_failures', 'last_failure_at'])
              .where('user_id', '=', accountId)
              .executeTakeFirst();
            const failures = attemptRow?.consecutive_failures ?? 0;
            if (failures > 0 && attemptRow?.last_failure_at) {
              const baseDelayMs = await getRuntimeConfigValue(
                'auth.twoFactor.verifyBackoffBaseDelayMs',
                1000
              );
              const maxDelayMs = await getRuntimeConfigValue(
                'auth.twoFactor.verifyBackoffMaxDelayMs',
                300000
              );
              const requiredDelayMs = Math.min(
                baseDelayMs * failures * failures,
                maxDelayMs
              );
              const elapsedMs = Date.now() - normalizeDate(attemptRow.last_failure_at, 'twoFactorVerifyAttempt.lastFailureAt').getTime();
              if (elapsedMs < requiredDelayMs) {
                const seconds = Math.ceil((requiredDelayMs - elapsedMs) / 1000);
                throw new APIError('TOO_MANY_REQUESTS', {
                  message: `Too many wrong codes. Try again in ${formatRetryWait(seconds)}, or use a backup code.`,
                  code: 'TWO_FACTOR_VERIFY_BACKOFF_ACTIVE',
                  retryAfterSeconds: seconds
                }, { 'Retry-After': String(seconds) });
              }
            }
          }
        }
      }),
      after: createAuthMiddleware(async (ctx) => {
        let twoFactorContinuation = null;

        try {
          await renewValidatedSessionCookie(ctx);
          const returnedError = isAPIError(ctx.context?.returned);
          if (returnedError && ctx.path === '/sign-in/email' && ctx.context.auditData?.email) {
            console.log('📝 Writing failed login audit', { email: maskEmailForLog(ctx.context.auditData.email) });
            await logEvent({
              actorId: null,
              action: 'USER_LOGIN_FAILED',
              targetType: 'user',
              targetId: ctx.context.auditData.email,
              data: sanitizeAuthData({
                email: ctx.context.auditData.email,
                error: 'Authentication failed',
                ip: ctx.context.auditData.ip,
                userAgent: ctx.context.auditData.userAgent,
                specificError: '[REDACTED]',
                password: '[REDACTED]',
                attemptedCredentials: '[REDACTED]'
              })
            });
            console.log('📝 Failed login audit log written', { email: maskEmailForLog(ctx.context.auditData.email) });
          }

          if (ctx.context.mailDeliveryFailed && ctx.path === '/two-factor/send-otp') {
            await retireUndeliveredChallenge(db(), { id: ctx.context.mailChallengeRowId });
            throw new APIError('SERVICE_UNAVAILABLE', { code: 'MAIL_DELIVERY_FAILED', message: 'The code could not be emailed. Use your authenticator app or a backup code, or try again later.' });
          }
          if (ctx.context.mailDeliveryFailed && ctx.path === '/request-password-reset') {
            await retireUndeliveredChallenge(db(), { id: ctx.context.mailChallengeRowId });
            throw new APIError('SERVICE_UNAVAILABLE', { code: 'MAIL_DELIVERY_FAILED', message: 'The reset email could not be sent. Ask the server admin for a password reset link.' });
          }

          if (ctx.path === '/sign-up/email') await releaseUnclaimedSignup(ctx);

          if (
            returnedError
            && TWO_FACTOR_VERIFY_PATHS.includes(ctx.path)
            && ctx.context.twoFactorAttemptAccountId
          ) {
            await recordTwoFactorVerifyFailure(ctx);
          }

          // Handle sign-up
          if (ctx.path === '/sign-up/email' && ctx.context?.newSession?.user) {
            const user = ctx.context.newSession.user;
            console.log('📝 User registration detected', summarizeUserForLog(user));
            const { initialStatus } = await provisionUserProfileAndRoles(ctx, {
              user,
              registrationMethod: 'email-password',
              auditData: ctx.context.auditData
            });
            await enforceNewSessionProfileAccess(ctx, user, {
              statusOverride: initialStatus,
              mutateResponse: true
            });
            if (ctx.context.mailDeliveryFailed) {
              ctx.context.returned = {
                ...ctx.context.returned, mailDeliveryCode: 'MAIL_DELIVERY_FAILED',
                message: 'Your account was created, but the verification email could not be sent. Ask the server admin to verify your account on the Users page.'
              };
            }
          }

          if (ctx.path === '/callback/:id') {
            const desktopSettlement = await settleDesktopSocialCallbackAfterHook({
              ctx,
              configuredProviderIds: configuredSocialProviderIds,
              getOAuthState,
              settle: settleDesktopSocialFlowFromVerifiedOAuth,
              beginTwoFactorChallenge: async ({ user }) => {
                await logTwoFactorChallengeIssued(ctx, user);
                return issuePendingTwoFactorChallenge(ctx, user, DESKTOP_TWO_FACTOR_IDENTIFIER_PREFIX);
              },
              deferToTwoFactor: deferDesktopSocialFlowToTwoFactor,
              shapeUser: shapeAuthenticatedUser,
              clearSessionCookie: deleteSessionCookie,
              prepareNewSession: async ({ providerId, user }) => {
                const { initialStatus } = await provisionUserProfileAndRoles(ctx, {
                  user,
                  registrationMethod: `social:${providerId}`,
                  auditData: ctx.context.auditData
                });
                await enforceNewSessionProfileAccess(ctx, user, {
                  statusOverride: initialStatus
                });
              }
            });

            if (desktopSettlement.twoFactorPending) {
              twoFactorContinuation = twoFactorStepLocation((await getOAuthState()).callbackURL);
            }
            if (!desktopSettlement.handled && ctx.context?.newSession?.user) {
              const user = ctx.context.newSession.user;
              const requestedProviderId = (ctx.params?.id || '');
              const providerId = configuredSocialProviderIds.includes(requestedProviderId)
                ? requestedProviderId
                : 'social';
              const { initialStatus } = await provisionUserProfileAndRoles(ctx, {
                user,
                registrationMethod: `social:${providerId}`,
                auditData: ctx.context.auditData
              });
              const access = await enforceNewSessionProfileAccess(ctx, user, {
                statusOverride: initialStatus
              });
              if (access.allowed && user.twoFactorEnabled === true) {
                await revokeNewSession(ctx);
                await logTwoFactorChallengeIssued(ctx, user);
                await issuePendingTwoFactorChallenge(ctx, user, PROVIDER_TWO_FACTOR_IDENTIFIER_PREFIX);
                twoFactorContinuation = twoFactorStepLocation((await getOAuthState()).callbackURL);
              }
            }
            await releaseUnclaimedSignup(ctx);
          }

          // Handle email verification
          if (ctx.path === '/verify-email' && ctx.context?.newSession?.user) {
            const user = ctx.context.newSession.user;
            console.log('📝 Email verification detected', summarizeUserForLog(user));

            // Check if manual approval is required from database
            const manualApprovalRequired = await getRequireManualApproval();

            // Update profile status based on approval requirement
            const newStatus = manualApprovalRequired
              ? 'PENDING_MANUAL_APPROVAL'
              : 'ACTIVE';

            // Update status only if it's currently PENDING_EMAIL_VERIFICATION
            const updateResult = await userProfilesDb.updateUserStatusIfMatches(
              user.id,
              'PENDING_EMAIL_VERIFICATION',
              newStatus
            );

            if (updateResult.updated) {

              // Audit: Email verification (sanitized)
              await logEvent({
                actorId: user.id,
                action: 'USER_EMAIL_VERIFIED',
                targetType: 'user',
                targetId: user.id,
                data: sanitizeAuthData({
                  previousStatus: 'PENDING_EMAIL_VERIFICATION',
                  newStatus,
                  manualApprovalRequired,
                  email: user.email,
                  // SECURITY: No verification tokens or sensitive data
                  verificationToken: '[REDACTED]',
                  session: '[REDACTED]'
                })
              });
            }

            await enforceNewSessionProfileAccess(ctx, user, {
              statusOverride: newStatus
            });
          }

          // Handle successful sign-in (and reconcile profile status if needed)
          if (ctx.path === '/sign-in/email' && ctx.context?.newSession?.user) {
            const user = ctx.context.newSession.user;
            console.log('✅ Successful login detected', summarizeUserForLog(user));
            let userProfile;
            try {
              userProfile = await userProfilesDb.getUserProfile(user.id);
            } catch (error) {
              console.error('❌ Profile read failed during sign-in', summarizeUserForLog(user), error);
              await revokeNewSession(ctx);
              throw new APIError('SERVICE_UNAVAILABLE', { code: 'ACCOUNT_STATUS_UNAVAILABLE', message: 'The server could not read your account. Try again in a moment.' });
            }
            if (!userProfile) {
              const { initialStatus } = await provisionUserProfileAndRoles(ctx, { user, registrationMethod: 'email-password', auditData: { ...ctx.context.auditData, repair: true } });
              userProfile = { status: initialStatus, requires_password_change: false };
            }
            let effectiveProfileStatus = userProfile.status ?? 'UNKNOWN';
            user.requiresPasswordChange = Boolean(userProfile.requires_password_change);
            try {
              if (user.emailVerified && userProfile.status === 'PENDING_EMAIL_VERIFICATION') {
                const targetStatus = await getRequireManualApproval() ? 'PENDING_MANUAL_APPROVAL' : 'ACTIVE';
                const res = await userProfilesDb.updateUserStatusIfMatches(user.id, 'PENDING_EMAIL_VERIFICATION', targetStatus);
                effectiveProfileStatus = res.updated ? targetStatus : (res.previousStatus || effectiveProfileStatus);
              }
            } catch (error) {
              console.error('❌ Profile reconciliation failed during sign-in', summarizeUserForLog(user), error);
              await revokeNewSession(ctx);
              throw new APIError('SERVICE_UNAVAILABLE', { code: 'ACCOUNT_STATUS_UNAVAILABLE', message: 'The server could not read your account. Try again in a moment.' });
            }

            const signInAccess = await enforceNewSessionProfileAccess(ctx, user, {
              statusOverride: effectiveProfileStatus,
              denyResponse: true,
              mutateResponse: true
            });
            if (!signInAccess.allowed) {
              console.log('⛔ Blocking sign-in for inactive account', {
                ...summarizeUserForLog(user),
                status: signInAccess.status
              });
              return;
            }

            if (user.twoFactorEnabled) {
              ctx.context.signInChallengeUserId = user.id;
              await repairConfirmedEnrollment(db(), { userId: user.id });
              await logTwoFactorChallengeIssued(ctx, user);
            } else {
              await completeLoginAudit(ctx, user, ctx.context.auditData);
            }
          }

          if (ctx.context.backupCodeAttemptId) {
            const userId = ctx.context.twoFactorAttemptAccountId;
            if ((ctx.context.returned?.user && ctx.context.returned?.token)
              || (returnedError && (await readBackupCodes(db(), { userId, secretConfig: ctx.context.secretConfig }))?.codes.includes(ctx.body.code))) {
              await settleBackupCodeAttempt(db(), { userId, attemptId: ctx.context.backupCodeAttemptId });
            }
          }

          if (
            TWO_FACTOR_VERIFY_PATHS.includes(ctx.path)
            && ctx.context?.returned?.user
            && ctx.context?.returned?.token
          ) {
            const verifiedUser = ctx.context.returned.user;
            if (ctx.context.pendingTwoFactorIdentifier?.startsWith(DESKTOP_TWO_FACTOR_IDENTIFIER_PREFIX)) {
              await handOffVerifiedSessionToDesktop(ctx);
            }
            await completeLoginAudit(ctx, verifiedUser, ctx.context.auditData);
            if (ctx.context.twoFactorAttemptAccountId) {
              await db()
                .deleteFrom('two_factor_verify_attempts')
                .where('user_id', '=', ctx.context.twoFactorAttemptAccountId)
                .execute();
            }
          }

          // Handle password updates to clear requires_password_change flag
          if (ctx.path === '/change-password' && ctx.context?.returned?.user) {
            const user = ctx.context.returned.user;
            await fenceCredentialChange(db(), { userId: user.id, keepSessionToken: ctx.context.newSession?.session?.token ?? null, retireResetLinks: true });
            console.log('🔑 Password update detected', summarizeUserForLog(user));

            try {
              // Clear the requires_password_change flag
              const updatedProfile = await userProfilesDb.updatePasswordChangeRequirement(user.id, false);
              if (updatedProfile) {
                console.log('✅ Password change requirement cleared', summarizeUserForLog(user));
              } else {
                console.log('⚠️ Could not find user profile to update', summarizeUserForLog(user));
              }
            } catch (error) {
              console.error('❌ Error clearing password change requirement:', error);
            }
          }

          if (SESSION_REVOKING_PATHS.includes(ctx.path) && (!returnedError || ctx.path === '/reset-password')) {
            try {
              const { closeSocketsWithRevokedSessions } = await import('./lib/socketSessionRevalidation.js');
              await closeSocketsWithRevokedSessions();
            } catch (error) {
              console.error('Immediate socket fence after session revocation failed; the 60 s sweep reconciles', error);
            }
          }

        } catch (error) {
          console.error('Error in auth hooks:', error);
          throw error;
        } finally {
          exposeNewSessionBearerToken(ctx);
          shapeAuthContextUsers(ctx);
        }
        if (twoFactorContinuation) throw ctx.redirect(twoFactorContinuation);
      })
    }
  });

  return { instance, socialState: { configuredSocialProviderMetadata, socialProvidersRuntimeEnabled: socialAuthRuntimeEnabled } };
}

// Export a getter for the auth instance
export async function getAuth() {
  if (!authInstance) {
    return await initializeAuth();
  }
  return authInstance;
}

export function getConfiguredSocialProviderMetadata() {
  return configuredSocialProviderMetadata.map((provider) => ({ ...provider }));
}

export function isSocialProvidersRuntimeEnabled() {
  return socialProvidersRuntimeEnabled;
}

// Export auth getter for lazy initialization
let _authCache = null;
export const auth = new Proxy({}, {
  get(target, prop) {
    if (!_authCache) {
      throw new Error('Auth not initialized. Call initializeAuth() first.');
    }
    return _authCache[prop];
  }
});

// Initialize auth and cache it
export async function setupAuth() {
  if (!_authCache) {
    return initializeAuth();
  }
  return _authCache;
}
