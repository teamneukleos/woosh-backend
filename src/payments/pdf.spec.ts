import { documentSummaryLines, renderFinancialDocumentPdf } from './pdf';

describe('financial document PDF', () => {
  it('starts with a PDF header', async () => {
    const bytes = await renderFinancialDocumentPdf({
      documentNumber: 'WO-STMT-202608-ABC123',
      type: 'CREATOR_STATEMENT',
      currency: 'NGN',
      grossAmount: 100000,
      feeAmount: 0,
      netAmount: 100000,
      generatedAt: '2026-08-26T00:00:00.000Z',
      snapshot: {
        year: 2026,
        month: 8,
        creator: 'Ada',
        lines: [
          {
            date: '2026-08-12',
            brand: 'Peak Milk',
            campaign: 'August launch',
            net: 100000,
            currency: 'NGN',
          },
        ],
      },
    });
    expect(Buffer.from(bytes).subarray(0, 4).toString()).toBe('%PDF');
  });
});

describe('financial document amounts', () => {
  const base = {
    documentNumber: 'WO-REC-2026-ABC',
    currency: 'NGN',
    grossAmount: 300000,
    netAmount: 300000,
    generatedAt: '2026-12-02T00:00:00.000Z',
    snapshot: {},
  };

  it("itemises a brand's own receipt at its snapshotted rate", () => {
    const { amounts, footer } = documentSummaryLines({
      ...base,
      type: 'BRAND_RECEIPT',
      feeAmount: 45000,
      feeRateBps: 1500,
      brandTotal: 345000,
    });
    expect(amounts.map((line) => line.text)).toEqual([
      'Creator compensation  NGN 300,000.00',
      'Woosh platform fee (15%)  NGN 45,000.00',
      'Total paid by brand  NGN 345,000.00',
      'Paid to creator  NGN 300,000.00',
    ]);
    expect(footer.join(' ')).toContain('charged to the brand on top');
    expect(footer.join(' ')).not.toContain('0%');
  });

  it('shows 0% for receipts accepted at 0%', () => {
    const { amounts } = documentSummaryLines({
      ...base,
      type: 'BRAND_RECEIPT',
      feeAmount: 0,
      feeRateBps: 0,
      brandTotal: 300000,
    });
    expect(amounts[1].text).toBe('Woosh platform fee (0%)  NGN 0.00');
  });

  it.each(['BRAND_RECEIPT', 'CREATOR_STATEMENT'])(
    'never shows a platform fee on the creator view of a %s',
    (type) => {
      const { amounts, footer } = documentSummaryLines({ ...base, type });
      const text = [...amounts.map((line) => line.text), ...footer].join(' ');
      expect(text).not.toMatch(/platform fee \(|Total paid by brand|Fee \(/);
      expect(amounts.map((line) => line.text)).toEqual([
        'Compensation  NGN 300,000.00',
        'Paid in full  NGN 300,000.00',
      ]);
      expect(footer).toContain('Woosh does not deduct a fee from creators.');
    },
  );

  it('keeps every printed line within the 110-character limit', () => {
    for (const input of [
      {
        ...base,
        type: 'BRAND_RECEIPT',
        feeAmount: 45000,
        feeRateBps: 1250,
        brandTotal: 345000,
      },
      { ...base, type: 'CREATOR_STATEMENT' },
    ]) {
      const { amounts, footer } = documentSummaryLines(input);
      for (const text of [...amounts.map((line) => line.text), ...footer]) {
        expect(text.length).toBeLessThanOrEqual(110);
      }
    }
  });
});
