#!/usr/bin/env node
// Applies the app migrations that no other release step applies (23 Dec 2026).
//
// WHY: production schema comes only from `npm run release`; it never runs
// `prisma migrate deploy` or `prisma db push`. Fifteen migrations between
// 13 and 22 Dec 2026 (and one from Oct) were written to be applied by hand.
// Without them the server starts and then fails on reads, because Prisma
// selects every declared column (BusinessProfile.accessEpoch, for one). CI
// hides this: it runs `prisma db push` first.
//
// HOW: each migration file is the only copy of its SQL. A migration runs in
// one transaction, so it is there completely or not at all, and `created` names
// something it creates. A migration whose object is already there is skipped,
// so running this step again changes nothing and takes no lock.
//
// Additive only: no row is deleted, rewritten or backfilled. A lock that is
// not free within five seconds stops the release with nothing half done; run
// it again.
'use strict';

const fs = require('fs');
const path = require('path');

const MIGRATIONS_DIR = path.join(__dirname, '..', 'prisma', 'migrations');

// In the order they must run. `created` is [table] or [table, column].
const APP_MIGRATIONS = Object.freeze([
    { name: '20261008160000_r272_admin_approval_execution', created: ['AdminApprovalRequest', 'executedAt'] },
    { name: '20261213120000_access_model_foundation', created: ['AccessChangeLog'] },
    { name: '20261220230000_external_payment_records', created: ['ExternalPaymentEvent'] },
    { name: '20261220234000_shop_receipts', created: ['ShopPaymentActivity'] },
    { name: '20261221020000_ride_search_history', created: ['RideSearchHistory'] },
    { name: '20261221120000_shop_order_quotes', created: ['ShopOrderQuote'] },
    { name: '20261221180000_business_team_messages', created: ['BusinessTeamMessage'] },
    { name: '20261221190000_business_team_message_read', created: ['BusinessTeamMessage', 'readAt'] },
    { name: '20261221192000_vehicle_repair_journal', created: ['VehicleRepairEvent'] },
    { name: '20261221200000_purchase_order_packs', created: ['PurchaseOrderItem', 'unitsPerPack'] },
    { name: '20261221210000_private_repair_receipts', created: ['VehicleRepairReceipt'] },
    { name: '20261221220000_repair_receipt_corrections', created: ['VehicleRepairReceiptCorrection'] },
    { name: '20261221230000_employee_feedback_anonymity', created: ['EmployeeFeedback', 'isAnonymous'] },
    { name: '20261222090000_group_read_cursor', created: ['GroupReadCursor'] },
    { name: '20261222100000_message_stars', created: ['MessageStar'] },
    { name: '20261224100000_block_and_report', created: ['ContentReport'] },
    { name: '20261224120000_chat_send_once', created: ['DirectMessage', 'sendOnceId'] },
    { name: '20261224180000_sms_code_store', created: ['SmsCodeSendLimit'] },
    { name: '20261224190000_authenticator_backup_codes', created: ['AuthenticatorBackupCodes'] },
    { name: '20261224200000_azaman_team_roles', created: ['AzamanTeamRole'] },
    { name: '20261224210000_password_reset', created: ['PasswordReset'] },
    { name: '20261224210000_support_desk', created: ['SupportShift'] },
    { name: '20261224210000_testing_businesses', created: ['BusinessProfile', 'isTesting'] },
    { name: '20261224230000_attempt_limits', created: ['AttemptLimit'] },
    { name: '20261224230000_privacy_choices', created: ['PrivacyChoice'] },
    { name: '20261224233000_trusted_devices', created: ['TrustedDevice'] },
    { name: '20261224235500_product_subcategory', created: ['CatalogSectionTaxonomy', 'isOffered'] },
    { name: '20261224235600_picture_info', created: ['PictureInfo'] },
    // Its last statement makes this column: the tables before it are then there too.
    { name: '20261224235700_item_interest', created: ['PrivacyChoice', 'personalFeed'] },
    { name: '20261224235800_feed_ranking', created: ['BrowseSession'] },
    { name: '20261225000000_story_offers', created: ['StoryOffer'] },
    { name: '20261225010000_saved_products', created: ['SavedProduct'] },
    { name: '20261225090000_receiving_account_check', created: ['ShopReceivingAccount', 'pendingRevision'] },
    { name: '20261225100000_outside_payments', created: ['OutsidePayment'] },
    { name: '20261225110000_item_hold_and_refunds', created: ['BusinessOrder', 'heldUntil'] },
    { name: '20261225120000_payment_history', created: ['ShopPaymentActivity', 'chain'] },
    { name: '20261225130000_money_phase', created: ['LaunchEditionSetting', 'moneyPhase'] },
    { name: '20261225130000_payments_to_check', created: ['OutsidePaymentRefund'] },
    { name: '20261225130000_story_daily_limit', created: ['StorySellingDay'] },
    { name: '20261226090000_business_from_phone', created: ['BusinessEmployee', 'hourlyRateGhs'] },
    { name: '20261226100000_eat_tables_and_dishes', created: ['BusinessProduct', 'soldOutUntil'] },
    { name: '20261226100000_ride_operator', created: ['CargoParcelEvent'] },
    { name: '20261226100000_shop_order_care', created: ['ShopOrderProblem'] },
    { name: '20261226101000_shop_products', created: ['ProductSave'] },
    { name: '20261226102000_size_stock', created: ['BusinessProduct', 'sizeStock'] },
    { name: '20261226103000_offers_in_cedis', created: ['BusinessOrder', 'offersApplied'] },
    { name: '20261226103000_payroll_in_cedis', created: ['PayrollRecord', 'netAmountGhs'] },
    { name: '20261226103000_stay_from_phone', created: ['HotelRoom', 'retiredAt'] },
    // Not marked by Reservation.dayStay: the capacity authority runs before this
    // on a release and adds that column for its trigger.
    { name: '20261226140000_day_stay', created: ['HotelRoom', 'dayPriceGhs'] },
    { name: '20261227090000_till_on_phone', created: ['TillReceipt'] },
    { name: '20261227100000_push_session', created: ['User', 'fcmSession'] },
    { name: '20261227210000_shop_acceptance', created: ['BusinessOrder', 'awaitingShop'] },
    { name: '20261228090000_expense_notes', created: ['BusinessExpenseNote'] },
    { name: '20261228120000_invoice_due_date', created: ['BusinessInvoice', 'dueDate'] },
    { name: '20261228180000_ride_parcel_requests', created: ['ParcelRequest'] },
    { name: '20261229090000_content_hide', created: ['ContentHide'] },
    { name: '20261229173000_cart_offers', created: ['CartOffer'] },
    { name: '20261230090000_fuel_board', created: ['FuelBoardEntry'] },
    { name: '20261230120000_shop_news', created: ['BusinessFollower', 'newsOff'] },
    { name: '20261231090000_staff_notices', created: ['BusinessNoticeRead'] },
    { name: '20261231120000_chat_timer', created: ['GroupChat', 'disappearAfterSeconds'] },
    { name: '20270101090000_story_audience', created: ['ChatPreference', 'storiesMutedAt'] },
    { name: '20270101100000_sign_in_door', created: ['RefreshToken', 'door'] },
    { name: '20270102090000_file_leftovers', created: ['FileLeftover'] },
    { name: '20270102100000_account_events', created: ['AccountEvent'] },
    { name: '20270102110000_past_usernames', created: ['PastUsername'] },
    { name: '20270102113000_shop_courier', created: ['BusinessOrder', 'shopCourier'] },
    { name: '20270102113100_shop_courier_history', created: ['ShopOrderStep', 'courier'] },
    { name: '20270102120000_parcel_decline', created: ['ParcelRequest', 'declinedAt'] },
    { name: '20270103122000_stay_event_dates', created: ['Story', 'eventStartsAt'] },
    { name: '20270103133000_floor_handovers', created: ['FloorHandover'] },
    { name: '20270103143000_duty_handovers', created: ['DutyHandover'] },
    { name: '20270103153000_stay_event_location', created: ['Story', 'eventLocation'] },
    { name: '20270103160000_stay_event_rsvp', created: ['StayEventRsvp'] },
    { name: '20270104120000_supplier_statements', created: ['SupplierStatementEntry'] },
    { name: '20270104130000_stay_event_entry', created: ['StayEventRsvp', 'entryDigest'] },
    { name: '20270104170000_delivery_fee_offers', created: ['DeliveryFeeOffer'] },
    { name: '20270104173000_direct_device_delivery', created: ['DirectDeviceDelivery'] },
    { name: '20270104183000_station_fuel_requests', created: ['FuelRequest'] },
    { name: '20270105190000_stay_event_likes', created: ['StayEventLike'] },
    { name: '20270106100000_shop_stock_transfers', created: ['StockTransferAction'] },
    // db push creates the table but cannot install the message guard.
    { name: '20270106113000_friend_encryption_consent', created: ['FriendEncryptionConsent', null, 'direct_message_private_guard'] },
    // Prisma creates columns but cannot enforce the unread-ticket check.
    { name: '20270106130000_kitchen_instruction_review', created: ['KitchenOrder', 'needsInstructionReview'] },
    { name: '20270106140000_till_nearby', created: ['TillNearby'] },
    { name: '20270106150000_shop_unit_receipts', created: ['ShopUnitReceipt'] },
    { name: '20270106160000_shop_transfer_units', created: ['ShopTransferUnit'] },
    { name: '20270106170000_shop_sale_units', created: ['ShopSaleUnit'] },
]);

// The transaction and the lock limit are this installer's job.
function migrationSql(name) {
    return fs.readFileSync(path.join(MIGRATIONS_DIR, name, 'migration.sql'), 'utf8')
        .split(/\r?\n/)
        .filter((line) => !/^\s*(BEGIN|COMMIT|SET lock_timeout\s*=.*|RESET lock_timeout)\s*;\s*$/i.test(line))
        .join('\n');
}

async function isThere(client, [table, column, trigger]) {
    const { rows } = await client.query(
        `SELECT 1 FROM information_schema.columns
          WHERE table_schema = current_schema() AND table_name = $1 AND ($2::text IS NULL OR column_name = $2)
          AND ($1 <> 'StockTransferAction' OR EXISTS (
            SELECT 1 FROM pg_indexes WHERE schemaname = current_schema()
            AND tablename = 'StockTransferAction' AND indexname = 'StockTransferAction_one_dispatch'
          ))
          AND ($1 <> 'KitchenOrder' OR $2::text IS DISTINCT FROM 'needsInstructionReview' OR EXISTS (
            SELECT 1 FROM information_schema.table_constraints
            WHERE table_schema = current_schema() AND table_name = 'KitchenOrder'
            AND constraint_name = 'KitchenOrder_review_before_ready' AND constraint_type = 'CHECK'
          ))
          AND ($3::text IS NULL OR EXISTS (
            SELECT 1 FROM information_schema.triggers WHERE trigger_schema = current_schema()
            AND event_object_table = 'DirectMessage' AND trigger_name = $3
          )) LIMIT 1`,
        [table, column || null, trigger || null],
    );
    return rows.length > 0;
}

/** @param client a connected `pg` client (or anything with the same query method). */
async function installAppSchemaOverlay(client, log = () => {}) {
    const applied = [];
    for (const migration of APP_MIGRATIONS) {
        if (await isThere(client, migration.created)) continue;
        await client.query('BEGIN');
        try {
            await client.query("SET LOCAL lock_timeout = '5s'");
            await client.query(migrationSql(migration.name));
            await client.query('COMMIT');
        } catch (err) {
            await client.query('ROLLBACK');
            throw new Error(`${migration.name}: ${err.message}`);
        }
        if (!(await isThere(client, migration.created))) {
            throw new Error(`${migration.name} ran but ${migration.created.join('.')} is missing`);
        }
        applied.push(migration.name);
        log(`applied ${migration.name}`);
    }
    return { applied, alreadyThere: APP_MIGRATIONS.length - applied.length };
}

async function main() {
    const { Client } = require('pg');
    const client = new Client({ connectionString: process.env.DATABASE_URL });
    await client.connect();
    try {
        // eslint-disable-next-line no-console
        const log = (line) => console.log(`[install-app-schema-overlay] ${line}`);
        const result = await installAppSchemaOverlay(client, log);
        await require('./lib/verifyPaymentParticipants').verifyPaymentParticipants(client);
        log(`ok: ${result.applied.length} applied, ${result.alreadyThere} already there`);
    } finally {
        await client.end();
    }
}

if (require.main === module) main().catch((err) => {
    // eslint-disable-next-line no-console
    console.error('[install-app-schema-overlay] FAILED:', err.message);
    process.exit(1);
});

module.exports = { installAppSchemaOverlay, migrationSql, APP_MIGRATIONS };
