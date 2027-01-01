const logger = require('../src/config/logger');
// Initialise the shared sign-in limits before the first portal request.
const { ssoLogin } = require('./ssoController');
const { rotateRefreshToken, revokeRefreshToken, signAccessToken } = require('../services/authTokenService');
const { ADMIN } = require('../services/signIn/door');
const adminProof = require('../services/signIn/adminProof');
const { sendTotpFailure, sendTotpUnavailable, TOTP_CODES } = require('../src/services/totpStepClaimService');
const { SUPPORT_SCOPE, supportAccount } = require('../services/support/access');

const COOKIE_NAME = 'azm_admin_refresh';
const production = () => process.env.NODE_ENV === 'production';
const cookieBase = () => ({
  httpOnly: true,
  secure: production(),
  sameSite: production() ? 'none' : 'lax',
  path: '/api/auth',
});

function readCookie(req, name) {
  const header = req.headers.cookie || '';
  for (const part of header.split(';')) {
    const [key, ...value] = part.trim().split('=');
    if (key === name) return decodeURIComponent(value.join('='));
  }
  return null;
}

function setAdminSessionCookie(res, refreshToken, expiresAt) {
  res.cookie(COOKIE_NAME, refreshToken, { ...cookieBase(), expires: expiresAt });
}

function clearAdminSessionCookie(res) {
  res.clearCookie(COOKIE_NAME, cookieBase());
}

const isAdmin = (user) => String(user?.role || '').toUpperCase() === 'ADMIN';

/** What a support person's session may carry, or null when they have no right. */
async function supportSession(prisma, user) {
  const account = await supportAccount(prisma, user?.id);
  if (!account) return null;
  const { id, username, displayName, role } = account;
  return {
    accessToken: signAccessToken(account, { scope: SUPPORT_SCOPE }),
    user: { id, username, displayName, role, access: 'support' },
  };
}

// Browser login bridge for the Admin Portal. The refresh credential is never
// returned to JavaScript and is stored only in an HttpOnly cookie. Unlike the
// generic login endpoint, this bridge is for admins and support people only.
//
// The password and two-step checks are the login's own, for both. A support
// person who is not an admin gets an access token that works at the support desk
// and nowhere else, and an answer without their balances: the desk needs none
// of it.
const bridge = (signIn, failure) => async (req, res) => {
  let statusCode = 200;
  let payload = null;
  let sent = false;
  req.sessionDoor = ADMIN;

  const internalRes = {
    status(code) { statusCode = code; return this; },
    json(body) { payload = body; sent = true; return this; },
    send(body) { payload = body; sent = true; return this; },
  };

  try {
    await signIn(req, internalRes);
  } catch (err) {
    logger.error({ err }, '[admin-session] login bridge error');
    return res.status(500).json({ success: false, message: 'Unable to sign in.' });
  }

  if (!sent || statusCode < 200 || statusCode >= 300 || !payload?.success) {
    return res.status(statusCode || 401).json(payload || { success: false, message: failure });
  }

  if (!payload.refreshToken || !payload.accessToken) {
    return res.status(502).json({ success: false, message: 'Authentication service returned an incomplete session.' });
  }

  let support = null;
  if (!isAdmin(payload.user)) {
    const prisma = req.app?.get?.('prisma');
    try {
      support = await supportSession(prisma, payload.user);
    } catch (err) {
      logger.error({ err }, '[admin-session] could not check the support right');
    }
    if (!support) {
      try {
        await revokeRefreshToken(prisma, payload.refreshToken);
      } catch (err) {
        logger.error({ err }, '[admin-session] failed to revoke non-admin login token');
      }
      return res.status(403).json({ success: false, message: 'Admin credentials required.' });
    }
  }

  setAdminSessionCookie(res, payload.refreshToken, new Date(payload.refreshExpiresAt));
  return res.status(statusCode).json({
    success: true,
    message: payload.message || 'Login successful',
    accessToken: support ? support.accessToken : payload.accessToken,
    user: support ? support.user : payload.user,
    refreshExpiresAt: payload.refreshExpiresAt,
    // Set when a backup code opened this session.
    ...(payload.backupCodesLeft === undefined ? {} : { backupCodesLeft: payload.backupCodesLeft }),
  });
};

exports.login = bridge((req, res) => require('./authController').login(req, res), 'Invalid email or password');

// Google and Apple, for accounts that already are admins. The same checks as
// the app's sign-in (ssoController): linking to an account with a password asks
// for that password, and the authenticator is still asked. It never makes an
// account, and never links or changes one that is not an admin's.
exports.sso = bridge((req, res) => {
  req.ssoAdminOnly = true;
  return ssoLogin(req, res);
}, 'That sign-in could not be confirmed.');

exports.bootstrap = async (req, res) => {
  const prisma = req.app.get('prisma');
  const token = readCookie(req, COOKIE_NAME);
  if (!token) return res.status(401).json({ success: false, message: 'Admin session is not available.', code: 'REFRESH_INVALID' });

  try {
    const result = await rotateRefreshToken(prisma, token, { userAgent: req.headers['user-agent'], ipAddress: req.ip });
    if (!result) {
      clearAdminSessionCookie(res);
      return res.status(401).json({ success: false, message: 'Admin session is invalid or expired.', code: 'REFRESH_INVALID' });
    }
    const support = isAdmin(result.user) ? null : await supportSession(prisma, result.user);
    if (!isAdmin(result.user) && !support) {
      await revokeRefreshToken(prisma, result.refreshToken);
      clearAdminSessionCookie(res);
      return res.status(403).json({ success: false, message: 'Admin credentials required.', code: 'ADMIN_REQUIRED' });
    }
    // A sign-in made somewhere else does not become an admin session here.
    if (!support && result.door !== ADMIN) {
      await revokeRefreshToken(prisma, result.refreshToken);
      clearAdminSessionCookie(res);
      return res.status(401).json({ success: false, message: 'Sign in again to open the admin portal.', code: 'REFRESH_INVALID' });
    }
    setAdminSessionCookie(res, result.refreshToken, result.refreshExpiresAt);
    return res.json({
      success: true,
      accessToken: support ? support.accessToken : result.accessToken,
      refreshExpiresAt: result.refreshExpiresAt.toISOString(),
      user: support ? support.user : { id: result.user.id, username: result.user.username, role: result.user.role },
    });
  } catch (err) {
    logger.error({ err }, '[admin-session] bootstrap error');
    return res.status(500).json({ success: false, message: 'Unable to restore admin session.' });
  }
};

// POST /api/auth/admin-session/proof — "is it really you?", answered once for a
// quarter of an hour (services/signIn/adminProof). Behind protect, adminOnly and
// a limit on refused tries.
exports.proof = async (req, res) => {
  try {
    if (req.user.door !== undefined && req.user.door !== ADMIN) {
      return res.status(403).json({ success: false, code: 'ADMIN_SIGN_IN_REQUIRED', message: 'This belongs to the admin portal. Sign in there.' });
    }
    const verdict = await adminProof.check(req.app.get('prisma'), req.user.id, req.body || {});
    if (verdict.totp) {
      return sendTotpFailure(res, verdict.totp, { invalidStatus: 401, invalidMessage: 'That authenticator code is not right.' });
    }
    if (!verdict.ok) {
      const { status, code, message, ways } = verdict;
      return res.status(status).json({ success: false, code, message, ...(ways ? { ways } : {}) });
    }
    return res.json({ success: true, ...adminProof.make(req.user) });
  } catch (err) {
    if (err?.code === TOTP_CODES.UNAVAILABLE) return sendTotpUnavailable(res);
    logger.error({ err }, '[admin-session] proof error');
    return res.status(500).json({ success: false, message: 'Could not confirm it is you. Nothing was changed.' });
  }
};

exports.logout = async (req, res) => {
  const prisma = req.app.get('prisma');
  const token = readCookie(req, COOKIE_NAME);
  try {
    if (token) await revokeRefreshToken(prisma, token);
  } catch (err) {
    logger.error({ err }, '[admin-session] logout revoke error');
  }
  clearAdminSessionCookie(res);
  return res.json({ success: true, message: 'Logged out.' });
};
