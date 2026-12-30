-- Read only. Run with the application schema first on the search path.
-- Every row must be true before a device pilot. No account rows are read.
WITH expected(table_name, trigger_name, flags) AS (
    VALUES ('E2EEDevice', 'rotate_friend_enrollment', 19),
           ('Friendship', 'require_friend_consent', 19),
           ('DirectMessage', 'direct_message_private_guard', 23)
), hooks AS (
    SELECT e.trigger_name, EXISTS (
        SELECT 1
          FROM pg_trigger t
          JOIN pg_proc f ON f.oid = t.tgfoid
         WHERE t.tgrelid = to_regclass(format('%I.%I', current_schema(), e.table_name))
           AND t.tgname = e.trigger_name
           AND t.tgtype = e.flags
           AND t.tgenabled IN ('O', 'A') AND NOT t.tgisinternal
           AND f.pronamespace = to_regnamespace(current_schema()) AND f.proname = e.trigger_name
    ) AS ready
    FROM expected e
)
SELECT trigger_name AS guard_name, ready FROM hooks
UNION ALL
SELECT 'one_active_device', EXISTS (
    SELECT 1 FROM pg_index i
      JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = i.indkey[0]
    WHERE i.indrelid = to_regclass(format('%I.%I', current_schema(), 'E2EEDevice'))
      -- Verify the actual release index. A matching definition under a
      -- different name must not hide a malformed index occupying this name.
      AND i.indexrelid = to_regclass(format('%I.%I', current_schema(), 'E2EEDevice_one_active_per_user'))
      AND i.indisunique AND i.indisvalid AND i.indisready AND i.indislive AND i.indimmediate
      AND i.indnkeyatts = 1 AND a.attname = 'userId' AND NOT a.attisdropped
      AND pg_get_expr(i.indpred, i.indrelid) = '"isActive"'
)
UNION ALL
-- The follow-up migration replaces the trigger body without changing its name.
-- This identifies the two sender checks. The race tests prove their behaviour.
SELECT 'first_sender_approval', EXISTS (
    SELECT 1 FROM pg_proc f
    WHERE f.pronamespace = to_regnamespace(current_schema())
      AND f.proname = 'direct_message_private_guard' AND f.pronargs = 0
      AND f.prosrc LIKE '%NEW."senderId" = requester AND c."requesterApproved"%'
      AND f.prosrc LIKE '%NEW."senderId" = addressee AND c."addresseeApproved"%'
)
ORDER BY guard_name;
