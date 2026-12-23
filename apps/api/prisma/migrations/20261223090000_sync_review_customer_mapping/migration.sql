-- Collapse retry-generated duplicate reviews before enforcing one row per outbox item.
WITH ranked_reviews AS (
  SELECT
    "id",
    ROW_NUMBER() OVER (
      PARTITION BY "companyId", "outboxId"
      ORDER BY
        CASE WHEN "status" = 'OPEN' THEN 0 ELSE 1 END,
        "createdAt" DESC,
        "id" DESC
    ) AS row_number
  FROM "SyncReview"
)
DELETE FROM "SyncReview"
WHERE "id" IN (
  SELECT "id"
  FROM ranked_reviews
  WHERE row_number > 1
);

ALTER TABLE "SyncReview"
  ADD COLUMN "attemptCount" INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN "lastAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

CREATE UNIQUE INDEX "SyncReview_companyId_outboxId_key"
  ON "SyncReview"("companyId", "outboxId");

CREATE TABLE "SyncEntityMap" (
  "id" TEXT NOT NULL,
  "companyId" TEXT NOT NULL,
  "entity" TEXT NOT NULL,
  "localId" TEXT NOT NULL,
  "serverId" TEXT NOT NULL,
  "payload" JSONB NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "SyncEntityMap_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "SyncEntityMap_companyId_entity_localId_key"
  ON "SyncEntityMap"("companyId", "entity", "localId");

CREATE INDEX "SyncEntityMap_companyId_entity_serverId_idx"
  ON "SyncEntityMap"("companyId", "entity", "serverId");

ALTER TABLE "SyncEntityMap"
  ADD CONSTRAINT "SyncEntityMap_companyId_fkey"
  FOREIGN KEY ("companyId") REFERENCES "Company"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;
