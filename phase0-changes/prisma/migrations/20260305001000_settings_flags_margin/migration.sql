-- Add feature/AI toggles to Settings
ALTER TABLE "Settings"
  ADD COLUMN "aiKillSwitch" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "featureGmailInboxSync" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "featureRfqClassification" BOOLEAN NOT NULL DEFAULT false;
