export const DESKTOP_SOCIAL_FLOW_ID_STATE_FIELD = 'desktopSocialFlowId';
export const DESKTOP_SOCIAL_OAUTH_BINDING_STATE_FIELD = 'desktopSocialOAuthBinding';

function normalizeText(value) {
  return typeof value === 'string' ? value : '';
}

async function revokeFreshSession(ctx, token) {
  if (token && typeof ctx?.context?.internalAdapter?.deleteSession === 'function') {
    try {
      await ctx.context.internalAdapter.deleteSession(token);
    } catch {
      console.error('[DesktopSocialOAuth] Security cleanup failed to revoke a fresh session');
    }
  }
}

function detachBrowserSession(ctx, clearSessionCookie) {
  try {
    clearSessionCookie?.(ctx);
  } catch {
    console.error('[DesktopSocialOAuth] Failed to clear the system-browser session cookie');
  }
  if (ctx?.context) ctx.context.newSession = null;
}

export async function settleDesktopSocialCallbackAfterHook({
  ctx,
  configuredProviderIds,
  getOAuthState,
  settle,
  beginTwoFactorChallenge,
  deferToTwoFactor,
  shapeUser = (user) => user,
  prepareNewSession = async () => {},
  clearSessionCookie = null
}) {
  if (typeof beginTwoFactorChallenge !== 'function' || typeof deferToTwoFactor !== 'function') {
    throw new TypeError('Desktop social callback requires the two-factor challenge dependencies');
  }
  if (ctx?.path !== '/callback/:id') return { handled: false };

  const providerId = normalizeText(ctx?.params?.id);
  const oauthState = await getOAuthState();
  const flowId = normalizeText(oauthState?.[DESKTOP_SOCIAL_FLOW_ID_STATE_FIELD]);
  const oauthBinding = normalizeText(oauthState?.[DESKTOP_SOCIAL_OAUTH_BINDING_STATE_FIELD]);
  if (!flowId || !oauthBinding) return { handled: false };

  const newSession = ctx?.context?.newSession;
  const token = normalizeText(newSession?.session?.token);
  const rawUser = newSession?.user;
  let settlement;
  let sessionTransferred = false;
  let twoFactorPending = false;

  try {
    if (!providerId || !configuredProviderIds.includes(providerId)) {
      settlement = settle({
        flowId,
        providerId,
        oauthBinding,
        error: { code: 'social_login_failed' }
      });
    } else if (!token || !rawUser || typeof rawUser !== 'object' || Array.isArray(rawUser)) {
      settlement = settle({
        flowId,
        providerId,
        oauthBinding,
        error: { code: 'social_login_failed' }
      });
    } else {
      await prepareNewSession({ ctx, providerId, user: rawUser });
      const survivingSession = ctx?.context?.newSession;
      const survivingToken = normalizeText(survivingSession?.session?.token);
      const survivingUser = survivingSession?.user;
      if (!survivingToken || !survivingUser || typeof survivingUser !== 'object' || Array.isArray(survivingUser)) {
        settlement = settle({
          flowId,
          providerId,
          oauthBinding,
          error: { code: 'social_login_failed' }
        });
      } else if (survivingUser.twoFactorEnabled === true) {
        const challenge = await beginTwoFactorChallenge({ ctx, user: survivingUser });
        settlement = deferToTwoFactor({ flowId, providerId, oauthBinding, twoFactorIdentifier: challenge.identifier });
        twoFactorPending = settlement?.ok === true && settlement?.status === 'awaiting_two_factor';
        if (!twoFactorPending) await challenge.discard();
      } else {
        const shapedUser = shapeUser(survivingUser);
        settlement = settle({
          flowId,
          providerId,
          oauthBinding,
          session: {
            token: survivingToken,
            user: shapedUser,
            discardSession: () => ctx.context.internalAdapter.deleteSession(survivingToken)
          }
        });
        sessionTransferred = settlement?.ok === true && settlement?.status === 'completed';
      }
    }
  } catch {
    settlement = settle({
      flowId,
      providerId,
      oauthBinding,
      error: { code: 'social_login_failed' }
    });
  } finally {
    detachBrowserSession(ctx, token ? clearSessionCookie : null);
    if (token && !sessionTransferred) await revokeFreshSession(ctx, token);
  }

  return { handled: true, settlement, twoFactorPending };
}
