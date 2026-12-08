import { UnauthorizedException } from '@nestjs/common';
import { IdentityService } from './identity.service';

function makeService(stored: unknown, user: unknown) {
  const prisma = {
    emailVerificationToken: {
      findUnique: jest.fn().mockResolvedValue(stored),
      update: jest.fn(),
    },
    user: {
      findUnique: jest.fn().mockResolvedValue(user),
      update: jest.fn(),
    },
    $transaction: jest.fn().mockResolvedValue([]),
  };
  const service = new IdentityService(
    prisma as never,
    {} as never,
    {} as never,
    {} as never,
  );
  return { service, prisma };
}

const future = new Date(Date.now() + 60_000);

describe('IdentityService.verifyEmail', () => {
  it('verifies with a fresh token', async () => {
    const { service, prisma } = makeService(
      { id: 't1', userId: 'u1', usedAt: null, expiresAt: future },
      null,
    );
    await expect(service.verifyEmail('raw')).resolves.toMatchObject({
      ok: true,
    });
    expect(prisma.$transaction).toHaveBeenCalled();
  });

  it('treats a used token as success when the account is already verified', async () => {
    const { service, prisma } = makeService(
      { id: 't1', userId: 'u1', usedAt: new Date(), expiresAt: future },
      { emailVerified: new Date() },
    );
    await expect(service.verifyEmail('raw')).resolves.toMatchObject({
      ok: true,
    });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('rejects a used token when the account is not verified', async () => {
    const { service } = makeService(
      { id: 't1', userId: 'u1', usedAt: new Date(), expiresAt: future },
      { emailVerified: null },
    );
    await expect(service.verifyEmail('raw')).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
  });

  it('rejects an unknown token', async () => {
    const { service } = makeService(null, null);
    await expect(service.verifyEmail('raw')).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
  });
});
