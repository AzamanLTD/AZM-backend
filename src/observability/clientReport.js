'use strict';

// Check the original path since the API version prefix is removed after
// access logging is configured. This is also used before Express is loaded.
module.exports = req => /^\/api\/(?:v\d+\/)?telemetry\/client\/?(?:\?|$)/i.test(req.originalUrl || req.url || '');
