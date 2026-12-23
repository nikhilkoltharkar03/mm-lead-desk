-- Backfill notes.content from legacy notes.body.
-- Migration 003 already ran in production and mistakenly used WHERE content IS NOT NULL.
UPDATE notes SET content = body WHERE content IS NULL;
