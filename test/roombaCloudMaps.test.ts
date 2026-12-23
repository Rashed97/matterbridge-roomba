import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parsePmaps, RoombaCloudClient, RoombaCloudError, signAwsGet } from '../src/roombaCloud.js';

const mockFetch = vi.fn();
beforeEach(() => {
  mockFetch.mockReset();
  globalThis.fetch = mockFetch as unknown as typeof fetch;
});
afterEach(() => vi.restoreAllMocks());

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

/** discovery → gigya → /v2/login, returning AWS credentials. */
function stubLogin(): void {
  mockFetch
    .mockResolvedValueOnce(
      json(200, {
        httpBase: 'https://unauth2.prod.iot.irobotapi.com',
        httpBaseAuth: 'https://auth2.prod.iot.irobotapi.com',
        gigya: { api_key: 'K', datacenter_domain: 'us1.gigya.com' },
      }),
    )
    .mockResolvedValueOnce(
      json(200, { statusCode: 200, errorCode: 0, UID: 'u', UIDSignature: 's', signatureTimestamp: '1', sessionInfo: { sessionToken: 't' } }),
    )
    .mockResolvedValueOnce(
      json(200, {
        robots: { BLID1: { name: 'Rumi', password: 'pw', sku: 'j517020' } },
        credentials: {
          AccessKeyId: 'AKID',
          SecretKey: 'SECRET',
          SessionToken: 'TOKEN',
          CognitoId: 'us-west-2:abcd-ef',
          Expiration: Math.floor(Date.now() / 1000) + 3600,
        },
      }),
    );
}

const PMAPS = [
  {
    pmap_id: 'PMAP1',
    user_pmapv_id: '240101T000000',
    active_pmapv_details: {
      active_pmapv: { pmap_id: 'PMAP1', pmapv_id: '240101T000000', creator: 'user' },
      map_header: { name: 'Downstairs' },
      regions: [
        { id: '1', name: 'Kitchen', region_type: 'kitchen' },
        { id: 7, name: '', region_type: 'living_room' },
      ],
      zones: [{ id: '1', name: 'Under table' }],
    },
  },
  { pmap_id: 'PMAP2', user_pmapv_id: 'v2', active_pmapv_details: null },
];

describe('signAwsGet', () => {
  it("matches AWS's published SigV4 get-vanilla-query test vector", () => {
    const headers = signAwsGet({
      url: 'https://example.amazonaws.com/?Param2=value2&Param1=value1',
      region: 'us-east-1',
      service: 'service',
      accessKeyId: 'AKIDEXAMPLE',
      secretKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY',
      date: new Date('2015-08-30T12:36:00Z'),
    });
    expect(headers['x-amz-date']).toBe('20150830T123600Z');
    expect(headers.authorization).toBe(
      'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, ' +
        'SignedHeaders=host;x-amz-date, ' +
        'Signature=b97d918cfa904a5beff61c982a1b6f458b799221646efd99d3219ec94cdf2500',
    );
  });

  it('signs the session token header when present', () => {
    const headers = signAwsGet({
      url: 'https://auth2.prod.iot.irobotapi.com/v1/B/pmaps?visible=true',
      region: 'us-east-1',
      service: 'execute-api',
      accessKeyId: 'A',
      secretKey: 'S',
      sessionToken: 'T',
    });
    expect(headers['x-amz-security-token']).toBe('T');
    expect(headers.authorization).toContain('SignedHeaders=host;x-amz-date;x-amz-security-token');
  });
});

describe('parsePmaps', () => {
  it('extracts rooms and zones with names, kinds and room types', () => {
    const maps = parsePmaps(PMAPS);
    expect(maps).toHaveLength(2);
    expect(maps[0]).toEqual({
      pmapId: 'PMAP1',
      userPmapvId: '240101T000000',
      name: 'Downstairs',
      robotPmapvId: '240101T000000',
      regions: [
        { id: '1', name: 'Kitchen', kind: 'rid', regionType: 'kitchen' },
        { id: '7', name: '', kind: 'rid', regionType: 'living_room' },
        { id: '1', name: 'Under table', kind: 'zid', regionType: undefined },
      ],
    });
    // A map the cloud hasn't processed yet comes back with no rooms.
    expect(maps[1]).toMatchObject({ pmapId: 'PMAP2', regions: [] });
  });

  it('tolerates a { pmaps: [...] } wrapper and garbage', () => {
    expect(parsePmaps({ pmaps: PMAPS })).toHaveLength(2);
    expect(parsePmaps({})).toEqual([]);
    expect(parsePmaps(null)).toEqual([]);
  });
});

it('reads time estimates per room', () => {
  const est = (estimate: number, twoPass: boolean) => ({ unit: 'seconds', estimate, params: { noAutoPasses: true, twoPass } });
  const [map] = parsePmaps([{ pmap_id: 'P', active_pmapv_details: { regions: [{ id: '3', name: 'Lounge', time_estimates: [est(3128, true), est(1564, false)] }] } }]);
  expect(map.regions[0].estimate).toEqual({ onePass: 1564, twoPass: 3128 });
});

describe('RoombaCloudClient', () => {
  it('logs in once, then signs the pmaps request with the session credentials', async () => {
    stubLogin();
    mockFetch.mockResolvedValueOnce(json(200, PMAPS));
    const client = new RoombaCloudClient({ email: 'a@b.com', password: 'x' });

    expect(await client.getRobots()).toHaveLength(1);
    const maps = await client.getMaps('BLID1');
    expect(maps[0].regions[0].name).toBe('Kitchen');
    expect(mockFetch).toHaveBeenCalledTimes(4);

    const [url, init] = mockFetch.mock.calls[3];
    expect(url).toBe('https://auth2.prod.iot.irobotapi.com/v1/BLID1/pmaps?activeDetails=2&visible=true');
    const headers = init.headers as Record<string, string>;
    expect(headers['x-amz-security-token']).toBe('TOKEN');
    // Region comes from the CognitoId prefix.
    expect(headers.authorization).toMatch(/Credential=AKID\/\d{8}\/us-west-2\/execute-api\/aws4_request/);
  });

  it('re-logs in once when the maps call is refused (expired session)', async () => {
    stubLogin();
    mockFetch.mockResolvedValueOnce(json(403, { message: 'expired' }));
    stubLogin();
    mockFetch.mockResolvedValueOnce(json(200, PMAPS));
    const client = new RoombaCloudClient({ email: 'a@b.com', password: 'x' });
    const maps = await client.getMaps('BLID1');
    expect(maps).toHaveLength(2);
    expect(mockFetch).toHaveBeenCalledTimes(8);
  });

  it('never retries a login that failed on credentials', async () => {
    mockFetch
      .mockResolvedValueOnce(json(200, { httpBase: 'https://x', gigya: { api_key: 'K', datacenter_domain: 'us1.gigya.com' } }))
      .mockResolvedValueOnce(json(200, { statusCode: 403, errorCode: 403042, errorMessage: 'Invalid LoginID' }));
    const client = new RoombaCloudClient({ email: 'a@b.com', password: 'wrong' });
    await expect(client.getMaps('BLID1')).rejects.toBeInstanceOf(RoombaCloudError);
    const calls = mockFetch.mock.calls.length;
    await expect(client.getMaps('BLID1')).rejects.toBeInstanceOf(RoombaCloudError);
    expect(mockFetch.mock.calls.length).toBe(calls);
    expect(client.blockedReason).toMatch(/^gigya_(invalid_credentials|captcha_required)/);
  });

  it("uses the saved map version's rooms when the robot has an unsaved update", async () => {
    stubLogin();
    // Summary: robot's latest version (R2) has a new region 6 the user never saved.
    mockFetch.mockResolvedValueOnce(
      json(200, [
        {
          pmap_id: 'P1',
          user_pmapv_id: 'U1',
          active_pmapv_details: {
            active_pmapv: { pmap_id: 'P1', pmapv_id: 'R2', creator: 'robot' },
            map_header: { name: 'Main Floor' },
            regions: [
              { id: '1', name: 'Kitchen', region_type: 'kitchen' },
              { id: '6', name: '', region_type: 'unspecified' },
            ],
            zones: [{ id: '0', name: 'Pantry' }],
          },
        },
      ]),
    );
    // Saved version U1: no region 6.
    mockFetch.mockResolvedValueOnce(
      json(200, { maps: [{ regions: [{ id: '1', name: 'Kitchen', region_type: 'kitchen' }], zones: [{ id: '0', name: 'Pantry' }] }] }),
    );
    const client = new RoombaCloudClient({ email: 'a@b.com', password: 'x' });
    const [map] = await client.getMaps('BLID1');
    expect(mockFetch.mock.calls[4][0]).toBe(
      'https://auth2.prod.iot.irobotapi.com/v1/BLID1/pmaps/P1/versions/U1/umf?activeDetails=2',
    );
    expect(map.regions.map((r) => `${r.kind}${r.id}`)).toEqual(['rid1', 'zid0']);
    expect(map.unsavedRegions!.map((r) => r.id)).toEqual(['6']);
  });

  it('skips the version lookup when the robot and saved versions match', async () => {
    stubLogin();
    mockFetch.mockResolvedValueOnce(json(200, PMAPS));
    const client = new RoombaCloudClient({ email: 'a@b.com', password: 'x' });
    await client.getMaps('BLID1');
    expect(mockFetch).toHaveBeenCalledTimes(4);
  });

  it('reports rate limiting distinctly', async () => {
    stubLogin();
    mockFetch.mockResolvedValueOnce(json(429, {}));
    const client = new RoombaCloudClient({ email: 'a@b.com', password: 'x' });
    await expect(client.getMaps('BLID1')).rejects.toMatchObject({ kind: 'rate_limited' });
  });
});
