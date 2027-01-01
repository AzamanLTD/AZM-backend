'use strict';

const { isAutomaticHandle } = require('../accountNames');

// The legacy optional flow owns steps 0 through 3. Only the server can
// create a pending registration. Never infer that an older member owes
// verification from a missing phone or an automatically assigned handle.
const PENDING_IDENTITY = -1;

function requiresIdentity(user) {
    return user.onboardingStep === PENDING_IDENTITY;
}

function identityFields(user) {
    return {
        identityRequired: requiresIdentity(user),
        handleChosen: Boolean(user.username?.trim()) && !isAutomaticHandle(user.username),
        phoneVerified: user.phoneVerified === true,
    };
}

function progress(user) {
    const fields = identityFields(user);
    return {
        ...fields,
        currentStep: fields.identityRequired ? 0 : user.onboardingStep,
        completed: !fields.identityRequired && user.onboardingCompleted === true,
    };
}

const setupPaths = {
    GET: [
        /^\/api\/auth\/me\/\d+$/,
        /^\/api\/users\/(?:onboarding|handle|profile|me\/deletion-request)$/,
        /^\/api\/support(?:\/[\w-]+)?$/,
    ],
    PUT: [/^\/api\/users\/(?:handle|onboarding)$/],
    POST: [
        /^\/api\/users\/onboarding\/complete$/,
        /^\/api\/security\/phone\/(?:send-otp|verify-otp)$/,
        /^\/api\/saved-momo\/lookup$/,
        /^\/api\/support(?:\/[\w-]+\/messages)?$/,
        /^\/api\/users\/me\/deletion-request(?:\/cancel|\/acknowledge-forfeit)?$/,
        /^\/api\/auth\/(?:logout|refresh)$/,
    ],
};

function allowsSetup(req) {
    const path = String(req.originalUrl || req.url || '').split('?')[0].replace(/\/$/, '');
    return setupPaths[req.method]?.some(rule => rule.test(path)) === true;
}

function incomplete(res, user) {
    return res.status(403).json({
        success: false,
        code: 'IDENTITY_REQUIRED',
        message: 'Choose a username and verify your phone to finish setting up your account.',
        ...(user && { data: progress(user) }),
    });
}

module.exports = { PENDING_IDENTITY, requiresIdentity, identityFields, progress, allowsSetup, incomplete };
