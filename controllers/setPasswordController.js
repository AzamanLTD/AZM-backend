// controllers/setPasswordController.js
// =============================================================================
// A first password for an account that has none.
//
// Someone who joined with Google or Apple has an empty password, so the email
// and password form of the business portal can never let them in, and "change
// password" asks for the one they do not have.
//
//   GET  /api/security/sign-in-methods   { hasPassword, google, apple, email }
//   POST /api/security/set-password      { newPassword, provider, idToken }
//
// A session alone never sets a password: a borrowed phone or a stolen token
// would turn a visit into a permanent way in. The person signs in again with
// the provider already linked to THIS account, within the last five minutes
// (services/providerReauth.js), and that provider must have verified the very
// email the password will be used with. Nothing is linked here, and an account
// that already has a password is refused, so this can never replace one.
//
// An account with an authenticator is refused: signing in with a password does
// not ask for that code (controllers/authController.js), so a password would
// open a door around it. It keeps signing in with its provider, which does ask.
//
// Every other session ends, and the person is told, as on a password change.
// =============================================================================
'use strict';

const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const logger = require('../src/config/logger');
const { verifyProviderSignIn } = require('../services/providerReauth');
const { signAccessToken, REFRESH_EXPIRY_DAYS } = require('../services/authTokenService');
const { currentHandle } = require('../services/sessionHandle');
const { doorToKeep } = require('../services/signIn/door');
const pushTokens = require('../services/pushTokens');
const { isBusinessPortalClient, setBusinessSessionCookie } = require('./businessSessionController');

const refuse = (res, status, code, message) => res.status(status).json({ success: false, code, message });
const sameEmail = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();

const alreadySet = (res) => refuse(res, 409, 'PASSWORD_ALREADY_SET',
    'This account already has a password. Use Change password instead.');

exports.signInMethods = async (req, res) => {
    try {
        const user = await req.app.get('prisma').user.findUnique({
            where: { id: req.user.id },
            select: { email: true, password: true, googleId: true, appleId: true, isTwoFactorEnabled: true },
        });
        if (!user) return refuse(res, 404, 'USER_NOT_FOUND', 'User not found.');
        res.set('Cache-Control', 'private, no-store');
        return res.json({
            success: true,
            email: user.email,
            hasPassword: Boolean(user.password),
            google: Boolean(user.googleId),
            apple: Boolean(user.appleId),
            // False when set-password would refuse, so a page need not offer it.
            canSetPassword: !user.password && !user.isTwoFactorEnabled && Boolean(user.googleId || user.appleId),
        });
    } catch (err) {
        logger.error({ err }, '[SECURITY] sign-in methods error');
        return refuse(res, 500, 'SIGN_IN_METHODS_ERROR', 'Could not read how this account signs in.');
    }
};

exports.setPassword = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const { newPassword, provider, idToken } = req.body;
        const userId = req.user.id;
        const user = await prisma.user.findUnique({
            where: { id: userId },
            select: { id: true, email: true, password: true, googleId: true, appleId: true, isTwoFactorEnabled: true },
        });
        if (!user) return refuse(res, 404, 'USER_NOT_FOUND', 'User not found.');
        if (user.password) return alreadySet(res);
        if (user.isTwoFactorEnabled) {
            return refuse(res, 409, 'AUTHENTICATOR_IN_USE',
                'This account is protected by an authenticator code. Keep signing in with Google or Apple.');
        }

        const proof = await verifyProviderSignIn({ provider, idToken, user, nowSeconds: Math.floor(Date.now() / 1000) });
        if (!proof.ok) return refuse(res, proof.status, proof.code, proof.message);
        if (proof.claims.email_verified !== true || !sameEmail(proof.claims.email, user.email)) {
            return refuse(res, 403, 'SSO_EMAIL_UNVERIFIED',
                'Google or Apple has not confirmed the email on this account, so a password cannot be set for it.');
        }

        const password = await bcrypt.hash(newPassword, 12);
        const refreshToken = crypto.randomUUID();
        const refreshExpiresAt = new Date(Date.now() + REFRESH_EXPIRY_DAYS * 24 * 60 * 60 * 1000);

        const updated = await prisma.$transaction(async (tx) => {
            // Only while the account is still as it was checked: a second
            // request, or an authenticator switched on meanwhile, must win.
            const claimed = await tx.user.updateMany({
                where: {
                    id: userId, password: user.password, email: user.email, isTwoFactorEnabled: false,
                    googleId: user.googleId, appleId: user.appleId, isDeleted: false,
                },
                data: { password, tokenVersion: { increment: 1 } },
            });
            if (claimed.count !== 1) return null;
            await tx.refreshToken.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: new Date() } });
            await tx.refreshToken.create({
                data: {
                    id: refreshToken, userId, expiresAt: refreshExpiresAt,
                    userAgent: req.headers['user-agent'] ?? null, ipAddress: req.ip ?? null,
                    ...(doorToKeep(req.user.door) ? { door: req.user.door } : {}),
                },
            });
            await tx.auditLog.create({
                data: {
                    actorId: userId, actorName: req.user.username ?? null, action: 'PASSWORD_SET',
                    targetType: 'USER', targetId: String(userId), metadata: { provider }, ipAddress: req.ip ?? null,
                },
            });
            return tx.user.findUnique({ where: { id: userId }, select: { id: true, username: true, role: true, tokenVersion: true } });
        });
        if (!updated) return refuse(res, 409, 'ACCOUNT_CHANGED', 'This account changed while you were here. Reload and check before trying again.');
        // This phone goes on with its new session; any other gets no more notices.
        await pushTokens.moveSession(prisma, userId, currentHandle(req), refreshToken);
        await pushTokens.dropEndedPhone(prisma, userId);

        try {
            const NotificationService = require('../services/notificationService');
            await new NotificationService(prisma, req.app.get('socketio')).sendNotification({
                userId,
                title: 'Password added',
                body: 'A password was added to your account, and your other devices were signed out. If this was not you, contact support now.',
                category: 'SECURITY_ACCOUNT',
                actionPayload: {},
            });
        } catch (err) {
            logger.warn({ err: err.message }, '[SECURITY] password-set notification failed');
        }

        const accessToken = signAccessToken(updated, { refreshTokenId: refreshToken, door: req.user.door });
        const body = {
            success: true,
            message: 'Password saved. You can now sign in with your email and password.',
            token: accessToken, accessToken, refreshExpiresAt: refreshExpiresAt.toISOString(),
        };
        // The portal's refresh token lives in an HttpOnly cookie, never in the page.
        if (isBusinessPortalClient(req)) setBusinessSessionCookie(res, refreshToken, refreshExpiresAt);
        else body.refreshToken = refreshToken;
        return res.json(body);
    } catch (err) {
        logger.error({ err }, '[SECURITY] setPassword error');
        return refuse(res, 500, 'SET_PASSWORD_ERROR', 'The password could not be saved. Nothing was changed.');
    }
};
