-- Review an isolated snapshot before any change to handle uniqueness.
-- Use the intended schema as the only search path. An error, missing row
-- or false target_schema is inconclusive. Only counts leave this query.
-- Never merge identities, release old names or rename people automatically.
-- Include deleted accounts because the username constraint includes them.
WITH target AS (
    SELECT bool_and(coalesce(
        to_regclass(format('%I.%I', current_schema(), name)) = to_regclass(format('%I', name)),
        false
    )) AS target_schema
    FROM (VALUES ('User'), ('PastUsername'), ('HandleHold')) AS required(name)
), live AS (
    SELECT id, lower(btrim(username)) AS key
    FROM "User"
), protected AS (
    -- Keep this interval aligned with KEPT_DAYS in pastUsernames.js.
    SELECT "userId" AS id, lower(btrim(name)) AS key, "nameKey" AS stored
    FROM "PastUsername"
    WHERE "leftAt" > (CURRENT_TIMESTAMP AT TIME ZONE 'UTC') - INTERVAL '180 days'
), held AS (
    SELECT lower(btrim(handle)) AS key, "handleKey" AS stored
    FROM "HandleHold"
    WHERE "expiresAt" > (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
), collisions AS (
    SELECT key FROM live GROUP BY key HAVING count(*) > 1
), reservations AS (
    -- A case-only change can leave the same person on both sides.
    SELECT DISTINCT protected.key
    FROM protected JOIN live USING (key)
    WHERE protected.id <> live.id
), occupied AS (
    SELECT key FROM live UNION SELECT key FROM protected
)
SELECT target_schema,
       CASE WHEN target_schema THEN (SELECT count(*) FROM collisions) END AS duplicate_current_keys,
       CASE WHEN target_schema THEN (SELECT count(*) FROM reservations) END AS protected_by_another_owner,
       CASE WHEN target_schema THEN (SELECT count(DISTINCT key) FROM held JOIN occupied USING (key)) END AS overlapping_holds,
       CASE WHEN target_schema THEN
           (SELECT count(*) FROM protected WHERE stored <> key) +
           (SELECT count(*) FROM held WHERE stored <> key)
       END AS inconsistent_stored_keys
FROM target;
