-- Platform commission: a configurable rate (charged to the brand on top of the creator's
-- compensation) and a per-obligation snapshot of the rate used.
--
-- Additive only. Existing PaymentObligation rows are not rewritten: their new
-- "platformFeeRateBps" is NULL (they were all created at 0%), and their gross, fee and
-- net amounts are untouched. No CommissionSetting row is inserted, which means 0%.

-- AlterTable
ALTER TABLE "PaymentObligation" ADD COLUMN     "platformFeeRateBps" INTEGER;

-- CreateTable
CREATE TABLE "CommissionSetting" (
    "scope" TEXT NOT NULL,
    "rateBps" INTEGER NOT NULL DEFAULT 0,
    "updatedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CommissionSetting_pkey" PRIMARY KEY ("scope"),
    -- 0% to 100%, in basis points. The API validates first; this is the last line of defence.
    CONSTRAINT "CommissionSetting_rateBps_range" CHECK ("rateBps" >= 0 AND "rateBps" <= 10000)
);

-- AddForeignKey
ALTER TABLE "CommissionSetting" ADD CONSTRAINT "CommissionSetting_updatedById_fkey" FOREIGN KEY ("updatedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
