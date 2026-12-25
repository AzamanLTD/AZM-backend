/**
 * Messaging Channels Service
 * 
 * Dispatches notifications to external channels (SMS, WhatsApp) based on
 * BusinessNotificationPreference + BusinessMessagingConfig.
 * 
 * No gateway for a business's own number or key exists yet: OPEN says so to the
 * routes that would connect one, and every send is refused.
 */
const logger = require('../../src/config/logger');
const { PrismaClient } = require('@prisma/client');
const prisma = global.prisma || new PrismaClient();
if (process.env.NODE_ENV !== 'production') global.prisma = prisma;

const OPEN = false;
const NOT_OPEN = 'Messages from your own WhatsApp or text account are not open yet.';
const notOpenYet = () => Object.assign(new Error(NOT_OPEN), { status: 503, code: 'MESSAGES_NOT_OPEN' });

class MessagingChannelsService {
    async getConfig(businessProfileId) {
        return prisma.businessMessagingConfig.findUnique({
            where: { businessProfileId },
        });
    }

    async isChannelEnabled(businessProfileId, eventType, channel) {
        if (!OPEN) return false;
        try {
            const prefs = await prisma.businessNotificationPreference.findUnique({
                where: { businessProfileId },
            });
            if (!prefs || !prefs.preferences) return false;

            const eventPrefs = prefs.preferences[eventType];
            if (!eventPrefs) return false;

            if (!eventPrefs[channel]) return false;

            const config = await this.getConfig(businessProfileId);
            if (channel === 'whatsapp') return !!config?.waConnected;
            if (channel === 'sms') return !!config?.smsConnected;

            return false;
        } catch (error) {
            logger.error('[MessagingChannels] Error checking preferences:', error);
            return false;
        }
    }

    // Nothing here is connected to a gateway yet, so nothing is sent, written
    // down as sent, or counted as a cost. Texts from Azaman itself go through
    // services/smsService.js.
    async sendSMS() { throw notOpenYet(); }

    async sendWhatsApp() { throw notOpenYet(); }

    async dispatchNotification(businessProfileId, customerPhone, eventType, message) {
        if (!customerPhone) return { sent: 0, channels: [] };

        const channels = [];
        let sent = 0;

        if (await this.isChannelEnabled(businessProfileId, eventType, 'sms')) {
            try {
                await this.sendSMS(businessProfileId, customerPhone, message, eventType);
                channels.push({ channel: 'sms', status: 'SENT' });
                sent++;
            } catch (err) {
                channels.push({ channel: 'sms', status: 'FAILED', error: err.message });
            }
        }

        if (await this.isChannelEnabled(businessProfileId, eventType, 'whatsapp')) {
            try {
                await this.sendWhatsApp(businessProfileId, customerPhone, message, eventType);
                channels.push({ channel: 'whatsapp', status: 'SENT' });
                sent++;
            } catch (err) {
                channels.push({ channel: 'whatsapp', status: 'FAILED', error: err.message });
            }
        }

        return { sent, channels };
    }

    async notifyOrderReady(businessProfileId, customerPhone, orderReference) {
        const message = `Your order ${orderReference} is ready for pickup/delivery!`;
        return this.dispatchNotification(businessProfileId, customerPhone, 'order_ready', message);
    }

    async notifyBookingConfirmed(businessProfileId, customerPhone, bookingReference, bookingDate) {
        const dateStr = new Date(bookingDate).toLocaleDateString();
        const message = `Your booking ${bookingReference} for ${dateStr} has been confirmed. See you soon!`;
        return this.dispatchNotification(businessProfileId, customerPhone, 'booking_confirmed', message);
    }
}

module.exports = Object.assign(new MessagingChannelsService(), { OPEN, NOT_OPEN });
