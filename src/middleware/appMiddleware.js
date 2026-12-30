// src/middleware/appMiddleware.js
// =============================================================================
// Extracted from server.js — all Express middleware configuration in one
// testable function. This includes: request tracing, HTTP access logging,
// security headers (helmet-equivalent), CORS, HTTPS redirect (production),
// body parser with raw body capture, static file serving.
//
// Exposed: configureMiddleware(app, { IS_PRODUCTION })
//
// The function is intentionally side-effectful (mutates the app by calling
// app.use) — this matches the original inline pattern and keeps the call
// site in server.js clean.
// ============================================================================

const cors = require('cors');
const morgan = require('morgan');
const path = require('path');
const logger = require('../config/logger');
const isClientReport = require('../observability/clientReport');
const plainAddress = require('../observability/plainAddress');
const { replyErrorGuard } = require('./replyErrorGuard');

/**
 * Configures all Express middleware on the given app instance.
 *
 * @param {import('express').Express} app
 * @param {{ IS_PRODUCTION: boolean }} opts
 * @returns {{ corsOrigins: string[] }} — the resolved CORS origins (needed by
 *   the Socket.IO server which reuses the same origin list).
 */
function configureMiddleware(app, { IS_PRODUCTION, authLimiter }) {
  // ── Request Tracing ──────────────────────────────────────────────────────
  // Assigns req.id / res.locals.requestId and the X-Request-Id response
  // header. Must precede morgan so the access log carries the id.
  app.use(require('../../middleware/requestId'));
  app.use(require('../observability/recentRequests').observe);

  // ── Internal errors stay out of replies ──────────────────────────────────
  // Ahead of every route, in every environment, so no handler can send a
  // database or library error to a client. After requestId, so its log line
  // carries the id the client received.
  app.use(replyErrorGuard);

  // ── What was done, and which doors refused (admin portal, Activity) ──────
  app.use(require('../../services/activity/record').recorder);

  // ── HTTP Access Logging (morgan) ─────────────────────────────────────────
  // "combined" format + request id. Skipped under NODE_ENV=test to keep test
  // output clean.
  morgan.token('req-id', (req) => req.id || '-');
  morgan.token('address', (req) => plainAddress(req.originalUrl || req.url));
  if (process.env.NODE_ENV !== 'test') {
    app.use(morgan(':remote-addr :method :address :status :response-time ms - :req-id', { skip: isClientReport }));
  }

  // ── HIGH-1: Security Headers ─────────────────────────────────────────────
  // Helmet-equivalent manual headers (no extra dependency).
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('X-XSS-Protection', '0');
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    // The API serves data and files. Individual file routes may add a sandbox.
    res.setHeader('Content-Security-Policy', "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=()');
    res.setHeader('X-Download-Options', 'noopen');
    res.setHeader('X-Permitted-Cross-Domain-Policies', 'none');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.removeHeader('X-Powered-By');
    next();
  });

  // ── HIGH-2: CORS locked to configured origins ────────────────────────────
  const listed = (process.env.CORS_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
  // The live updates (Socket.IO) use this same list, so "*" is taken out of it
  // in production rather than only being ignored below.
  const corsOrigins = IS_PRODUCTION ? listed.filter((o) => o !== '*') : (listed.length > 0 ? listed : ['*']);

  // In production, explicitly reject any browser origin not on the allow-list.
  // In development CORS stays open. In production "*" and an empty list open it
  // to nobody: a forgotten setting must not open the server to every website.
  // Requests without an Origin header (curl, mobile apps, server-to-server) are
  // always permitted since the browser same-origin policy does not apply to
  // them.
  const mayAsk = (origin) => !origin || !IS_PRODUCTION || corsOrigins.includes(origin);

  // A page from another address is refused here, in one line, and is not an
  // error of the server: nothing after this runs for it.
  app.use((req, res, next) => {
    const { origin } = req.headers;
    if (mayAsk(origin)) return next();
    logger.warn({ origin: String(origin).slice(0, 200), method: req.method }, 'CORS: origin refused');
    return res.status(403).json({ success: false, code: 'ORIGIN_NOT_ALLOWED', message: 'This address may not use the Azaman server.' });
  });

  app.use(cors({
    origin: (origin, done) => done(null, mayAsk(origin)),
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    credentials: true,
  }));

  // Surface the CORS posture at boot so misconfigured deploys are obvious.
  if (IS_PRODUCTION) {
    if (corsOrigins.length > 0) logger.info({ origins: corsOrigins }, 'CORS locked');
    else logger.error('CORS_ORIGINS names no website: no portal can use this server until it does');
  } else {
    logger.info('CORS open (development mode)');
  }

  // ── C-10: Force HTTPS in production (Render provides HTTPS proxy) ─────────
  if (IS_PRODUCTION) {
    app.use((req, res, next) => {
      if (req.headers['x-forwarded-proto'] !== 'https') {
        return res.redirect(301, `https://${req.headers.host}${req.url}`);
      }
      next();
    });
  }

  // ── Body Parser with size limit (M-1 fix) + raw body for HMAC ────────────
  // Count credential attempts even if decoding fails. The same limiter at
  // the router counts once per request. Session restores stay in their tier.
  if (authLimiter) {
    const { AUTH_CREDENTIAL_ROUTES } = require('../routes/index');
    for (const [method, path] of AUTH_CREDENTIAL_ROUTES) {
      app[method]('/api/auth' + path, authLimiter);
    }
  }
  const reportJson = express.json({ limit: '2kb' });
  app.use((req, res, next) => isClientReport(req) ? reportJson(req, res, next) : next());
  app.use(express.json({
    limit: '2mb',
    verify: (req, res, buf) => { req.rawBody = buf.toString('utf8'); },
  }));
  // A parser error can contain the submitted password or token in both its
  // message and body. Answer here, before route handlers and error reporting.
  app.use((err, req, res, next) => {
    switch (err.type) {
      case 'entity.parse.failed':
        res.locals.invalidJson = true;
        return res.status(400).json({ success: false, code: 'INVALID_JSON', message: 'The request body must be valid JSON.' });
      case 'entity.too.large':
        return res.status(413).json({ success: false, code: 'BODY_TOO_LARGE', message: 'The request body is too large.' });
      case 'charset.unsupported':
      case 'encoding.unsupported':
        return res.status(415).json({ success: false, code: 'UNSUPPORTED_ENCODING', message: 'The request encoding is unsupported.' });
      default:
        return next(err);
    }
  });

  // ── Request Logging (non-production or LOG_REQUESTS=true) ────────────────
  if (!IS_PRODUCTION || process.env.LOG_REQUESTS === 'true') {
    app.use((req, res, next) => {
      if (!isClientReport(req)) logger.debug({ method: req.method, url: plainAddress(req.url) }, 'Request');
      next();
    });
  }

  // ── Static Files ─────────────────────────────────────────────────────────
  app.use('/uploads', require('./localStoryMedia'), express.static(path.join(__dirname, '..', '..', 'uploads')));

  return { corsOrigins };
}

// Re-export express.json for server.js convenience (it needs express for other
// things too, but having json here avoids a separate import in some callers).
const express = require('express');
module.exports = { configureMiddleware };
