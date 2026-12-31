-- Read only. Select the application schema first on the search path.
-- Require every row to be true before testing nearby checkout and unit transfers.
-- This checks migration structure without reading customer or merchant records.
WITH expected_columns(table_name, column_name, type_name, required) AS (
    VALUES
        ('TillNearby', 'sessionId', 'text', true),
        ('TillNearby', 'basketId', 'text', false),
        ('TillNearby', 'expiresAt', 'timestamp(3) with time zone', true),
        ('ShopUnitReceipt', 'businessProfileId', 'text', true),
        ('ShopUnitReceipt', 'serialKey', 'character varying(64)', true),
        ('ShopUnitReceipt', 'serialNumber', 'character varying(64)', true),
        ('ShopUnitReceipt', 'purchaseOrderItemId', 'text', true),
        ('ShopUnitReceipt', 'position', 'integer', true),
        ('ShopUnitReceipt', 'poNumber', 'character varying(50)', true),
        ('ShopUnitReceipt', 'productId', 'text', true),
        ('ShopUnitReceipt', 'productName', 'character varying(200)', true),
        ('ShopUnitReceipt', 'locationId', 'text', true),
        ('ShopUnitReceipt', 'locationName', 'text', true),
        ('ShopUnitReceipt', 'receivedAt', 'timestamp(3) without time zone', true),
        ('ShopSaleUnit', 'businessProfileId', 'text', true),
        ('ShopSaleUnit', 'serialKey', 'character varying(64)', true),
        ('ShopSaleUnit', 'orderItemId', 'text', true),
        ('ShopSaleUnit', 'locationId', 'text', true),
        ('ShopSaleUnit', 'active', 'boolean', false),
        ('ShopSaleUnit', 'soldAt', 'timestamp(3) with time zone', true),
        ('ShopSaleUnit', 'returnedAt', 'timestamp(3) with time zone', false),
        ('ShopTransferUnit', 'sequence', 'bigint', true),
        ('ShopTransferUnit', 'businessProfileId', 'text', true),
        ('ShopTransferUnit', 'serialKey', 'character varying(64)', true),
        ('ShopTransferUnit', 'requestId', 'character varying(100)', true)
), expected_indexes(table_name, index_name, kind, keys) AS (
    VALUES
        ('TillNearby', 'TillNearby_pkey', 'primary', ARRAY['sessionId']),
        ('TillNearby', 'TillNearby_basketId_key', 'unique', ARRAY['basketId']),
        ('TillNearby', 'TillNearby_expiresAt_idx', 'index', ARRAY['expiresAt']),
        ('ShopUnitReceipt', 'ShopUnitReceipt_pkey', 'primary', ARRAY['businessProfileId','serialKey']),
        ('ShopUnitReceipt', 'ShopUnitReceipt_purchaseOrderItemId_position_key', 'unique', ARRAY['purchaseOrderItemId','position']),
        ('ShopUnitReceipt', 'ShopUnitReceipt_businessProfileId_productId_idx', 'index', ARRAY['businessProfileId','productId']),
        ('ShopSaleUnit', 'ShopSaleUnit_pkey', 'primary', ARRAY['businessProfileId','serialKey','orderItemId']),
        ('ShopSaleUnit', 'ShopSaleUnit_businessProfileId_serialKey_active_key', 'unique', ARRAY['businessProfileId','serialKey','active']),
        ('ShopSaleUnit', 'ShopSaleUnit_orderItemId_idx', 'index', ARRAY['orderItemId']),
        ('ShopTransferUnit', 'ShopTransferUnit_pkey', 'primary', ARRAY['sequence']),
        ('ShopTransferUnit', 'ShopTransferUnit_businessProfileId_requestId_serialKey_key', 'unique', ARRAY['businessProfileId','requestId','serialKey']),
        ('ShopTransferUnit', 'ShopTransferUnit_businessProfileId_serialKey_sequence_idx', 'index', ARRAY['businessProfileId','serialKey','sequence'])
), expected_links(table_name, keys, parent_table, parent_keys) AS (
    VALUES
        ('TillNearby', ARRAY['sessionId'], 'PresenceSession', ARRAY['id']),
        ('TillNearby', ARRAY['basketId'], 'TillBasket', ARRAY['id']),
        ('ShopUnitReceipt', ARRAY['businessProfileId'], 'BusinessProfile', ARRAY['id']),
        ('ShopSaleUnit', ARRAY['businessProfileId','serialKey'], 'ShopUnitReceipt', ARRAY['businessProfileId','serialKey']),
        ('ShopSaleUnit', ARRAY['orderItemId'], 'BusinessOrderItem', ARRAY['id']),
        ('ShopTransferUnit', ARRAY['businessProfileId','serialKey'], 'ShopUnitReceipt', ARRAY['businessProfileId','serialKey']),
        ('ShopTransferUnit', ARRAY['businessProfileId','requestId'], 'StockTransferAction', ARRAY['businessProfileId','requestId'])
), relations AS (
    SELECT oid, relname::text AS name FROM pg_class
    WHERE relnamespace = to_regnamespace(current_schema()) AND relkind = 'r'
)
SELECT e.table_name || '.' || e.column_name AS guard_name, EXISTS (
    SELECT 1 FROM relations r JOIN pg_attribute a ON a.attrelid = r.oid
    WHERE r.name = e.table_name AND a.attname = e.column_name AND NOT a.attisdropped
      AND format_type(a.atttypid, a.atttypmod) = e.type_name AND a.attnotnull = e.required
      AND (e.column_name <> 'sequence' OR (a.atthasdef AND
           pg_get_serial_sequence(format('%I.%I',current_schema(),r.name),'sequence') IS NOT NULL))
) AS ready FROM expected_columns e
UNION ALL
SELECT e.index_name, EXISTS (
    SELECT 1 FROM relations r JOIN pg_index i ON i.indrelid = r.oid
    JOIN pg_class idx ON idx.oid = i.indexrelid
    WHERE r.name = e.table_name AND idx.relname = e.index_name
      AND i.indisvalid AND i.indisready AND i.indimmediate AND i.indpred IS NULL AND i.indexprs IS NULL
      AND i.indisprimary = (e.kind = 'primary') AND i.indisunique = (e.kind <> 'index')
      AND i.indnkeyatts = cardinality(e.keys)
      AND ARRAY(SELECT a.attname::text FROM unnest(i.indkey) WITH ORDINALITY k(num, pos)
                JOIN pg_attribute a ON a.attrelid = r.oid AND a.attnum = k.num ORDER BY k.pos) = e.keys
) FROM expected_indexes e
UNION ALL
SELECT e.table_name || ' to ' || e.parent_table, EXISTS (
    SELECT 1 FROM relations r JOIN pg_constraint c ON c.conrelid = r.oid
    JOIN relations p ON p.oid = c.confrelid
    WHERE r.name = e.table_name AND p.name = e.parent_table AND c.contype = 'f'
      AND c.convalidated AND c.confdeltype = (CASE WHEN e.table_name = 'ShopSaleUnit' THEN 'r' ELSE 'c' END)::"char" AND c.confupdtype = 'c'
      AND ARRAY(SELECT a.attname::text FROM unnest(c.conkey) WITH ORDINALITY k(num, pos)
                JOIN pg_attribute a ON a.attrelid = r.oid AND a.attnum = k.num ORDER BY k.pos) = e.keys
      AND ARRAY(SELECT a.attname::text FROM unnest(c.confkey) WITH ORDINALITY k(num, pos)
                JOIN pg_attribute a ON a.attrelid = p.oid AND a.attnum = k.num ORDER BY k.pos) = e.parent_keys
) FROM expected_links e
UNION ALL
SELECT 'ShopSaleUnit_state_check', EXISTS (
    SELECT 1 FROM relations r JOIN pg_constraint c ON c.conrelid = r.oid
    WHERE r.name = 'ShopSaleUnit' AND c.conname = 'ShopSaleUnit_state_check'
      AND c.contype = 'c' AND c.convalidated
      AND pg_get_expr(c.conbin, c.conrelid) LIKE '%active IS TRUE%AND%"returnedAt" IS NULL%OR%active IS NULL%AND%"returnedAt" IS NOT NULL%'
)
ORDER BY guard_name;
