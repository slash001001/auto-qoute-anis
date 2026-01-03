-- Add TechnicalReviewStatus enum
CREATE TYPE "TechnicalReviewStatus" AS ENUM ('PENDING', 'COMPLETED');

-- Quotation: segment + technical review fields
ALTER TABLE "Quotation"
  ADD COLUMN "segment" TEXT NOT NULL DEFAULT 'UNSPECIFIED',
  ADD COLUMN "technicalReviewStatus" "TechnicalReviewStatus" NOT NULL DEFAULT 'PENDING',
  ADD COLUMN "technicalReviewNotes" TEXT,
  ADD COLUMN "technicalReviewedByUserId" TEXT,
  ADD COLUMN "technicalReviewedAt" TIMESTAMP(3);

CREATE INDEX "Quotation_segment_idx" ON "Quotation"("segment");
CREATE INDEX "Quotation_technicalReviewStatus_idx" ON "Quotation"("technicalReviewStatus");

ALTER TABLE "Quotation"
  ADD CONSTRAINT "Quotation_technicalReviewedByUserId_fkey"
  FOREIGN KEY ("technicalReviewedByUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- RFQ: require segment
ALTER TABLE "RFQ"
  ADD COLUMN "segment" TEXT NOT NULL DEFAULT 'UNSPECIFIED';

-- RFQ line item costing fields
ALTER TABLE "RFQLineItem"
  ADD COLUMN "clientSpecification" TEXT,
  ADD COLUMN "proposedSpecification" TEXT,
  ADD COLUMN "make" TEXT,
  ADD COLUMN "origin" TEXT,
  ADD COLUMN "referenceImages" JSONB,
  ADD COLUMN "unitPrice" DECIMAL(12, 2),
  ADD COLUMN "totalPrice" DECIMAL(14, 2);
