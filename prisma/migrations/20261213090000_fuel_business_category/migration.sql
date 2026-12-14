-- Fuel: the fifth vertical (2026-12-13). Same DDL as
-- infra/lib/fuelCategoryDdl.js (applied by infra/install-business-os-overlay.js
-- in the release chain and at boot).
--
-- ALTER TYPE ... ADD VALUE cannot run inside a transaction block on older
-- Postgres, and the new value cannot be used until this statement commits.
-- Run it on its own, not wrapped in BEGIN/COMMIT. IF NOT EXISTS makes a re-run
-- a no-op.

-- AlterEnum
ALTER TYPE "BusinessCategory" ADD VALUE IF NOT EXISTS 'FUEL';
