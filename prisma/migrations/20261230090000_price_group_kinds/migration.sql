-- New price group kinds (used by the next migration; Postgres needs them committed first):
-- ALL = ALL-P, the prices of every store whose store group selects no price group, and the fallback for a product
-- missing in the selected price group. PARTNER = DP-P, delivery partner orders in every store.
ALTER TYPE "PriceGroupKind" ADD VALUE IF NOT EXISTS 'ALL';
ALTER TYPE "PriceGroupKind" ADD VALUE IF NOT EXISTS 'PARTNER';
