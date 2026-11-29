-- Published-brief duplication and replacement.
-- Additive only: one enum value, two nullable columns, their indexes and self-references.

-- AlterEnum: a retired original stops taking applications/invitations but keeps its history.
ALTER TYPE "BriefStatus" ADD VALUE 'PAUSED' AFTER 'SELECTING';

-- AlterTable
ALTER TABLE "Brief" ADD COLUMN     "duplicatedFromId" TEXT,
ADD COLUMN     "replacedById" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "Brief_replacedById_key" ON "Brief"("replacedById");

-- CreateIndex
CREATE INDEX "Brief_duplicatedFromId_idx" ON "Brief"("duplicatedFromId");

-- AddForeignKey
ALTER TABLE "Brief" ADD CONSTRAINT "Brief_duplicatedFromId_fkey" FOREIGN KEY ("duplicatedFromId") REFERENCES "Brief"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Brief" ADD CONSTRAINT "Brief_replacedById_fkey" FOREIGN KEY ("replacedById") REFERENCES "Brief"("id") ON DELETE SET NULL ON UPDATE CASCADE;
