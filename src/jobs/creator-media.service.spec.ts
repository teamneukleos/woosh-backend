/* eslint-disable @typescript-eslint/require-await, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-return -- fetch, Prisma and S3 are hand-rolled fakes read back through jest mock calls. */
import {
  CreatorMediaService,
  GraphTokenExpiredError,
} from './creator-media.service';

const BASE = 'https://media.example.test';
const ENV = {
  MEDIA_BUCKET: 'bucket',
  MEDIA_BASE_URL: BASE,
  META_IG_USER_ID: '17840000000000000',
  META_IG_ACCESS_TOKEN: 'test-token',
};

function jsonResponse(status: number, body: unknown) {
  return {
    ok: status < 400,
    status,
    json: async () => body,
    headers: new Headers({ 'content-type': 'application/json' }),
  } as unknown as Response;
}

function imageResponse(bytes = 'img') {
  const buf = Buffer.from(bytes);
  return {
    ok: true,
    status: 200,
    headers: new Headers({ 'content-type': 'image/jpeg' }),
    arrayBuffer: async () =>
      buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
  } as unknown as Response;
}

function discovery() {
  return {
    username: 'nancy',
    name: 'Nancy',
    followers_count: 1000,
    media_count: 10,
    profile_picture_url: 'https://cdn.ig/avatar.jpg',
    media: {
      data: [
        {
          id: 'p1',
          media_type: 'VIDEO',
          thumbnail_url: 'https://cdn.ig/p1.jpg',
          media_url: 'https://cdn.ig/p1.mp4',
          like_count: 10,
          comments_count: 1,
        },
        {
          id: 'p2',
          media_type: 'IMAGE',
          media_url: 'https://cdn.ig/p2.jpg',
          like_count: 20,
          comments_count: 2,
        },
        {
          id: 'p3',
          media_type: 'VIDEO',
          media_url: 'https://cdn.ig/p3.mp4',
          like_count: 30,
          comments_count: 3,
        },
        {
          id: 'p4',
          media_type: 'IMAGE',
          media_url: 'https://cdn.ig/p4.jpg',
          like_count: 40,
          comments_count: 4,
        },
      ],
    },
  };
}

describe('CreatorMediaService', () => {
  const saved = { ...process.env };
  let prisma: { creatorProspect: { findMany: jest.Mock; update: jest.Mock } };
  let send: jest.Mock;
  let service: CreatorMediaService;
  let fetchMock: jest.Mock;

  beforeEach(() => {
    Object.assign(process.env, ENV);
    prisma = {
      creatorProspect: { findMany: jest.fn(), update: jest.fn() },
    };
    send = jest.fn().mockResolvedValue({});
    service = new CreatorMediaService(prisma as never);
    (service as unknown as { s3: unknown }).s3 = { send };
    fetchMock = jest.fn((url: string) =>
      Promise.resolve(
        url.startsWith('https://graph.facebook.com')
          ? jsonResponse(200, { business_discovery: discovery() })
          : imageResponse(url),
      ),
    );
    global.fetch = fetchMock as never;
  });

  afterEach(() => {
    process.env = { ...saved };
  });

  it('does nothing until storage and the Instagram token are configured', async () => {
    delete process.env.META_IG_ACCESS_TOKEN;
    const result = await service.run();
    expect(result.status).toBe('not_configured');
    expect(prisma.creatorProspect.findMany).not.toHaveBeenCalled();
  });

  it('hosts the avatar and the first three post previews, never a video file', async () => {
    prisma.creatorProspect.findMany.mockResolvedValue([
      {
        id: 'c1',
        handle: 'nancy',
        avatarUrl: 'https://cdn.ig/old.jpg',
        graphPayload: {},
      },
    ]);

    const result = await service.run(new Date('2026-12-15T00:00:00Z'));

    expect(result).toMatchObject({
      status: 'done',
      refreshed: 1,
      imagesUploaded: 3,
    });
    const data = prisma.creatorProspect.update.mock.calls[0][0].data;
    expect(data.avatarUrl).toMatch(
      new RegExp(`^${BASE}/creators/instagram/c1/avatar-[0-9a-f]{16}\\.jpg$`),
    );
    const posts = data.graphPayload.media.data;
    expect(posts[0].woosh_image_url).toBe(
      `${BASE}/creators/instagram/c1/posts/p1.jpg`,
    );
    expect(posts[1].woosh_image_url).toBe(
      `${BASE}/creators/instagram/c1/posts/p2.jpg`,
    );
    expect(posts[2].woosh_image_url).toBeUndefined(); // video without a thumbnail
    expect(posts[3].woosh_image_url).toBeUndefined(); // not shown
    expect(fetchMock).not.toHaveBeenCalledWith(
      'https://cdn.ig/p3.mp4',
      expect.anything(),
    );
    expect(data.followerEstimate).toBe(1000);
    expect(data.graphFetchedAt).toEqual(new Date('2026-12-15T00:00:00Z'));
  });

  it('reuses hosted posts and deletes copies that are no longer shown', async () => {
    prisma.creatorProspect.findMany.mockResolvedValue([
      {
        id: 'c1',
        handle: 'nancy',
        avatarUrl: `${BASE}/creators/instagram/c1/avatar-old.jpg`,
        graphPayload: {
          media: {
            data: [
              {
                id: 'p1',
                woosh_image_url: `${BASE}/creators/instagram/c1/posts/p1.jpg`,
              },
              {
                id: 'p0',
                woosh_image_url: `${BASE}/creators/instagram/c1/posts/p0.jpg`,
              },
            ],
          },
        },
      },
    ]);

    const result = await service.run();

    expect(result.imagesUploaded).toBe(2); // new avatar + p2
    const keys = send.mock.calls.map((c) => c[0].input.Key);
    expect(keys).not.toContain('creators/instagram/c1/posts/p1.jpg');
    const deleted = send.mock.calls
      .filter((c) => c[0].constructor.name === 'DeleteObjectCommand')
      .map((c) => c[0].input.Key)
      .sort();
    expect(deleted).toEqual([
      'creators/instagram/c1/avatar-old.jpg',
      'creators/instagram/c1/posts/p0.jpg',
    ]);
  });

  it('stops the batch when Instagram rate-limits', async () => {
    process.env.CREATOR_MEDIA_CONCURRENCY = '1';
    prisma.creatorProspect.findMany.mockResolvedValue([
      { id: 'c1', handle: 'a', avatarUrl: null, graphPayload: {} },
      { id: 'c2', handle: 'b', avatarUrl: null, graphPayload: {} },
    ]);
    fetchMock.mockResolvedValueOnce(
      jsonResponse(400, {
        error: { code: 4, message: 'Application request limit reached' },
      }),
    );

    const result = await service.run();

    expect(result.status).toBe('rate_limited');
    expect(prisma.creatorProspect.update).not.toHaveBeenCalled();
  });

  it('fails loudly when the token has expired', async () => {
    prisma.creatorProspect.findMany.mockResolvedValue([
      { id: 'c1', handle: 'a', avatarUrl: null, graphPayload: {} },
    ]);
    fetchMock.mockResolvedValueOnce(
      jsonResponse(400, {
        error: { code: 190, message: 'Session has expired' },
      }),
    );

    await expect(service.run()).rejects.toBeInstanceOf(GraphTokenExpiredError);
  });

  it('drops dead Instagram links when an account can no longer be read', async () => {
    prisma.creatorProspect.findMany.mockResolvedValue([
      {
        id: 'c1',
        handle: 'gone',
        avatarUrl: 'https://cdn.ig/old.jpg',
        graphPayload: {},
      },
    ]);
    fetchMock.mockResolvedValueOnce(
      jsonResponse(400, { error: { code: 110, message: 'Invalid user id' } }),
    );

    const result = await service.run();

    expect(result).toMatchObject({
      graphErrors: 1,
      notFound: 1,
      graphErrorCodes: { '110/-': 1 },
    });
    expect(
      prisma.creatorProspect.update.mock.calls[0][0].data.avatarUrl,
    ).toBeNull();
  });

  it('treats "Cannot find User" (subcode 2207013) as gone', async () => {
    prisma.creatorProspect.findMany.mockResolvedValue([
      { id: 'c1', handle: 'gone', avatarUrl: null, graphPayload: {} },
    ]);
    fetchMock.mockResolvedValueOnce(
      jsonResponse(400, {
        error: {
          code: 100,
          error_subcode: 2207013,
          message: 'The user with username: gone cannot be found.',
        },
      }),
    );

    const result = await service.run();

    expect(result).toMatchObject({
      notFound: 1,
      graphErrorCodes: { '100/2207013': 1 },
    });
  });

  it('retries other Instagram errors in about a day, keeping the creator as is', async () => {
    const now = new Date('2026-12-15T14:41:30Z');
    prisma.creatorProspect.findMany.mockResolvedValue([
      {
        id: 'c1',
        handle: 'flaky',
        avatarUrl: 'https://cdn.ig/old.jpg',
        graphPayload: {},
      },
    ]);
    fetchMock.mockResolvedValueOnce(
      jsonResponse(500, {
        error: { code: 2, message: 'Service temporarily unavailable' },
      }),
    );

    const result = await service.run(now);

    expect(result).toMatchObject({
      status: 'done',
      graphErrors: 1,
      notFound: 0,
      graphErrorCodes: { '2/-': 1 },
    });
    const { data } = prisma.creatorProspect.update.mock.calls[0][0] as {
      data: { graphFetchedAt: Date };
    };
    expect(data).not.toHaveProperty('avatarUrl');
    // Due again once the 7-day refresh window passes: one day from now.
    expect(now.getTime() - data.graphFetchedAt.getTime()).toBe(6 * 86_400_000);
  });

  it('works on several creators at once', async () => {
    prisma.creatorProspect.findMany.mockResolvedValue(
      ['a', 'b', 'c', 'd'].map((h) => ({
        id: h,
        handle: h,
        avatarUrl: null,
        graphPayload: {},
      })),
    );
    let inFlight = 0;
    let peak = 0;
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string) => {
      if (!url.startsWith('https://graph.facebook.com')) return base(url);
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight -= 1;
      return base(url);
    });

    const result = await service.run();

    expect(result).toMatchObject({ status: 'done', refreshed: 4 });
    expect(peak).toBe(3);
  });

  it('stops starting new creators once the time budget is spent', async () => {
    process.env.CREATOR_MEDIA_BUDGET_MS = '-1';
    prisma.creatorProspect.findMany.mockResolvedValue([
      { id: 'c1', handle: 'a', avatarUrl: null, graphPayload: {} },
    ]);

    const result = await service.run();

    expect(result).toMatchObject({ status: 'time_budget', refreshed: 0 });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
