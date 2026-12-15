ALTER TABLE "CreatorProspect" ADD COLUMN "strengthScore" INTEGER;
ALTER TABLE "CreatorProspect" ADD COLUMN "strengthBreakdown" JSONB;
ALTER TABLE "CreatorProspect" ADD COLUMN "strengthComputedAt" TIMESTAMP(3);

CREATE INDEX "CreatorProspect_strengthScore_idx" ON "CreatorProspect"("strengthScore");
