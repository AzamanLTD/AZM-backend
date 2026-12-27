'use strict';
const { deliveryReport } = require('../services/smsDelivery');

if (require.main === module) {
    deliveryReport(process.argv.slice(2), process.env, fetch).then(rows => console.table(rows)).catch(() => {
        console.error('Delivery unknown. Check the references, SMS configuration and provider availability.');
        process.exitCode = 1;
    });
}
module.exports = { deliveryReport };
