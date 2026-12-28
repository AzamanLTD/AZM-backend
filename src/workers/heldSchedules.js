'use strict';

const { HIGHEST, PHASE } = require('../../services/moneyPhase');

// Only for jobs whose entire purpose is to start new held-money operations.
// A capable release still needs to check the current admin setting on every tick.
module.exports = function heldSchedules(register, mayStart) {
    const supported = HIGHEST >= PHASE.HOLDS;
    return {
        status: supported ? 'running' : 'deferred_by_phase',
        async register(name, every, buildTick) {
            if (!supported) return;
            const tick = buildTick();
            await register(name, every, async () => {
                if (await mayStart()) await tick();
            });
        },
    };
};
