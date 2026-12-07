import { createHmac } from 'crypto';
import {
  initiateTransfer,
  PaystackError,
  PaystackTimeoutError,
  verifyPaystackWebhookSignature,
} from './paystack.client';

describe('Paystack webhook signatures', () => {
  it('accepts a matching HMAC SHA512 header', () => {
    process.env.PAYSTACK_SECRET_KEY = 'test-secret';
    const rawBody = '{"event":"transfer.success"}';
    const signature = createHmac('sha512', 'test-secret').update(rawBody).digest('hex');
    expect(verifyPaystackWebhookSignature(rawBody, signature)).toBe(true);
    expect(verifyPaystackWebhookSignature(rawBody, 'deadbeef')).toBe(false);
  });
});

describe('Paystack request timeout', () => {
  const realFetch = global.fetch;
  const env = { ...process.env };
  afterEach(() => {
    global.fetch = realFetch;
    process.env = { ...env };
  });
  const transferInput = {
    amountMajor: 200,
    recipientCode: 'RCP_test',
    reference: 'payout_test_1',
  };

  /** A Paystack that never answers until the request is aborted. */
  function silentPaystack() {
    const mock = jest.fn(
      (_url: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () =>
            reject(init.signal?.reason as Error),
          );
        }),
    );
    global.fetch = mock;
    return mock;
  }

  it('gives up after the timeout with an ambiguous error, never a definite Paystack failure', async () => {
    process.env.PAYSTACK_SECRET_KEY = 'sk_test_timeout';
    process.env.PAYSTACK_TIMEOUT_MS = '25';
    const fetchMock = silentPaystack();

    const error = await initiateTransfer(transferInput).then(
      () => null,
      (caught: unknown) => caught,
    );

    expect(error).toBeInstanceOf(PaystackTimeoutError);
    expect(error).not.toBeInstanceOf(PaystackError);
    // Sent once, never retried by the client.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][1]?.signal).toBeInstanceOf(AbortSignal);
  });

  it('a Paystack 4xx answer is still a definite PaystackError', async () => {
    process.env.PAYSTACK_SECRET_KEY = 'sk_test_timeout';
    global.fetch = jest.fn(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({ status: false, message: 'Insufficient balance' }),
          { status: 400 },
        ),
      ),
    );

    const error = await initiateTransfer(transferInput).then(
      () => null,
      (caught: unknown) => caught,
    );

    expect(error).toBeInstanceOf(PaystackError);
    expect((error as PaystackError).status).toBe(400);
  });
});
