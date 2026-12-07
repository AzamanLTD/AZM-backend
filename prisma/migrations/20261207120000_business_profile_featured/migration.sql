-- Marketplace banner: an admin-set featured flag on the business profile.
--
-- A business is featured while "isFeatured" is true AND "featuredUntil" is
-- NULL (no end) or later than now (services/marketplace/featuredBusiness).
-- Only an Azaman admin holding business.manage sets it
-- (PUT /api/admin/businesses/:bizId/featured), and every change writes an
-- AuditLog row.
--
-- Both columns are additive. The NOT NULL DEFAULT false column is added in
-- one statement, which PostgreSQL 11+ applies without rewriting the table.
-- Every existing business starts not featured.
--
-- Production applies the same DDL through
-- infra/install-marketplace-discovery-overlay.js (release chain and boot),
-- which uses ADD COLUMN IF NOT EXISTS.

ALTER TABLE "BusinessProfile"
  ADD COLUMN "isFeatured" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "BusinessProfile"
  ADD COLUMN "featuredUntil" TIMESTAMP(3);
