'use strict';

// Exercise archived handlers in isolation. Production never mounts these paths.
// Existing password members still need the real login, recovery and refresh tests.
function fixture(server) {
    const express = require('express');
    const app = express();
    app.set('prisma', server.get('prisma'));
    app.use(express.json());
    app.use(require('../../src/middleware/prismaInjector'));
    return app;
}

exports.registration = (server) => {
    const { validate } = require('../../middleware/validate');
    const { registerSchema } = require('../../services/validation/authSchemas');
    return fixture(server).post('/api/auth/register', validate(registerSchema, 'authList'),
        require('../../controllers/authController').register);
};

exports.settlement = (server) => fixture(server).use('/api/p2p', require('../../routes/p2pRoutes'));
