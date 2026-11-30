import { tokenFailureReason } from './graph-token-retry';

/** Payload shapes copied from the error payloads stored on staging prospects. */
describe('tokenFailureReason', () => {
  it('selects expired or invalid token failures', () => {
    expect(
      tokenFailureReason({
        error: {
          code: 190,
          error_subcode: 463,
          type: 'OAuthException',
          message:
            'Error validating access token: Session has expired on Monday, 16-Nov-26',
        },
      }),
    ).toBe('expired_or_invalid_token');
    expect(
      tokenFailureReason({
        error: { code: '190', message: 'Invalid OAuth access token' },
      }),
    ).toBe('expired_or_invalid_token');
    expect(
      tokenFailureReason({ error: { code: 102, message: 'API Session' } }),
    ).toBe('expired_or_invalid_token');
  });

  it('selects business_discovery being unavailable to the token', () => {
    expect(
      tokenFailureReason({
        error: {
          code: 100,
          type: 'OAuthException',
          message:
            '(#100) Tried accessing nonexisting field (business_discovery) on node type (User)',
        },
      }),
    ).toBe('business_discovery_unavailable');
  });

  it('never selects profile-level or unrelated results', () => {
    for (const payload of [
      // "Cannot find User": a real answer about the account.
      {
        error: {
          code: 110,
          error_subcode: 2207013,
          type: 'OAuthException',
          message: 'Invalid user id',
          error_user_title: 'Cannot find User',
        },
      },
      {
        error: {
          code: 2,
          message:
            'An unexpected error has occurred. Please retry your request later.',
        },
      },
      {
        error: {
          code: 1,
          message: "Please reduce the amount of data you're asking for",
        },
      },
      // Other code-100 errors are not access failures.
      { error: { code: 100, message: '(#100) Invalid parameter' } },
      // A successful discovery payload.
      { username: 'ada.creates', followers_count: 1200, media: { data: [] } },
      { username: 'ada.creates', error: { code: 190 } },
      { media: [], source: 'apify' },
      null,
      'error',
      [],
    ]) {
      expect(tokenFailureReason(payload)).toBeNull();
    }
  });
});
