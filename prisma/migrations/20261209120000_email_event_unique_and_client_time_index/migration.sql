-- Make webhook ingestion idempotent and speed up per-client date-window queries.
--
-- REVIEW BEFORE RUNNING ON PRODUCTION: the DELETE below removes duplicate EmailEvent rows
-- (same mailgunId + eventType + contactEmail), keeping the oldest one, because the unique index
-- cannot be created while duplicates exist. Take a backup / run the SELECT below first:
--
--   SELECT "mailgunId", "eventType", "contactEmail", COUNT(*)
--   FROM "EmailEvent" WHERE "mailgunId" IS NOT NULL
--   GROUP BY 1, 2, 3 HAVING COUNT(*) > 1;

DELETE FROM "EmailEvent" a
USING "EmailEvent" b
WHERE a."mailgunId" IS NOT NULL
  AND a."mailgunId" = b."mailgunId"
  AND a."eventType" = b."eventType"
  AND a."contactEmail" = b."contactEmail"
  AND a."id" > b."id";

-- CreateIndex
CREATE UNIQUE INDEX "EmailEvent_mailgunId_eventType_contactEmail_key" ON "EmailEvent"("mailgunId", "eventType", "contactEmail");

-- CreateIndex
CREATE INDEX "EmailEvent_clientId_timestamp_idx" ON "EmailEvent"("clientId", "timestamp");
