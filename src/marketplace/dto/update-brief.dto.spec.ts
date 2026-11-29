import {
  ArgumentMetadata,
  BadRequestException,
  ValidationPipe,
} from '@nestjs/common';
import { UpdateBriefDraftDto } from './update-brief.dto';

/** The same ValidationPipe options as main.ts. */
const pipe = new ValidationPipe({
  whitelist: true,
  forbidNonWhitelisted: true,
  transform: true,
});
const meta: ArgumentMetadata = { type: 'body', metatype: UpdateBriefDraftDto };
const parse = (body: Record<string, unknown>) =>
  pipe.transform(body, meta) as Promise<UpdateBriefDraftDto>;

describe('UpdateBriefDraftDto', () => {
  it('keeps null so nullable fields can be cleared', async () => {
    const dto = await parse({
      rateAmount: null,
      rateMin: 5000,
      category: null,
      applicationDeadline: null,
      eligibility: null,
    });
    expect(dto).toMatchObject({
      rateAmount: null,
      rateMin: 5000,
      category: null,
      applicationDeadline: null,
      eligibility: null,
    });
  });

  it.each([
    ['status', { status: 'OPEN' }],
    ['brandId', { brandId: 'brand_other' }],
    ['duplicatedFromId', { duplicatedFromId: 'brief_x' }],
    ['replacedById', { replacedById: 'brief_x' }],
    ['publishedAt', { publishedAt: '2026-01-01' }],
  ])('rejects %s from the client', async (_field, body) => {
    await expect(parse(body)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('applies the create validation rules to the fields that are sent', async () => {
    await expect(parse({ title: 'ab' })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(parse({ rateMode: 'WHATEVER' })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(
      parse({ expectedUpdatedAt: 'yesterday' }),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(parse({ title: 'Valid title' })).resolves.toMatchObject({
      title: 'Valid title',
    });
  });
});
