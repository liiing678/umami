import { expect, test } from './fixtures';
import { CACHE_HEADER } from './helpers/constants';
import { HOSTNAME } from './seed/dataset';

const TEST_IP = '10.0.99.1';
const TEST_UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36';
const UTM_SOURCE = 'google';
const UTM_MEDIUM = 'cpc';
const UTM_CAMPAIGN = 'spring-sale';

function pageview(
  website: string,
  overrides: Record<string, unknown> = {},
  timestamp?: number,
) {
  return {
    type: 'event' as const,
    payload: {
      website,
      hostname: HOSTNAME,
      language: 'en-US',
      screen: '1920x1080',
      userAgent: TEST_UA,
      ip: TEST_IP,
      ...overrides,
      ...(timestamp !== undefined ? { timestamp } : {}),
    },
  };
}

test.describe('Source attribution and deduplication', () => {
  test.describe.configure({ mode: 'serial' });

  test('retains source through internal navigation and deduplicates gateway retries', async ({
    api,
    admin,
    seed,
    share,
  }) => {
    const nowSec = Math.floor(Date.now() / 1000);

    // Step 1: Sourced landing page with UTM params
    const landingUrl = `/landing?utm_source=${UTM_SOURCE}&utm_medium=${UTM_MEDIUM}&utm_campaign=${UTM_CAMPAIGN}`;
    const step1 = await api.post(
      '/api/send',
      pageview(
        seed.website.id,
        { url: landingUrl, title: 'Landing Page' },
        nowSec - 120,
      ),
    );
    expect(step1.status).toBe(200);
    expect(step1.body.sessionId).toBeTruthy();
    expect(step1.body.visitId).toBeTruthy();
    const cache = step1.body.cache;

    // Step 2: Internal navigation – page 2 (no UTM, no referrer)
    const step2 = await api.post(
      '/api/send',
      pageview(seed.website.id, { url: '/page2', title: 'Page 2', referrer: '' }, nowSec - 60),
      { headers: { [CACHE_HEADER]: cache } },
    );
    expect(step2.status).toBe(200);
    expect(step2.body.sessionId).toBe(step1.body.sessionId);
    expect(step2.body.visitId).toBe(step1.body.visitId);

    // Step 3: Internal navigation – page 3 (no UTM, no referrer)
    const step3 = await api.post(
      '/api/send',
      pageview(seed.website.id, { url: '/page3', title: 'Page 3', referrer: '' }, nowSec - 30),
      { headers: { [CACHE_HEADER]: step2.body.cache } },
    );
    expect(step3.status).toBe(200);
    expect(step3.body.sessionId).toBe(step1.body.sessionId);
    expect(step3.body.visitId).toBe(step1.body.visitId);

    // Step 4: Simulate gateway retry – resend landing page event WITHOUT cache token
    const retry = await api.post(
      '/api/send',
      pageview(
        seed.website.id,
        { url: landingUrl, title: 'Landing Page' },
        nowSec - 120,
      ),
    );
    expect(retry.status).toBe(200);

    // Wait for data to settle
    await new Promise(r => setTimeout(r, 500));

    const dateParams = {
      startAt: (nowSec - 300) * 1000,
      endAt: (nowSec + 60) * 1000,
    };

    // Verify session and visitor counts: 1 session, 1 visitor
    const stats = await admin.get(`/api/websites/${seed.website.id}/stats`, {
      params: dateParams,
    });
    expect(stats.status).toBe(200);
    expect(Number(stats.body.pageviews)).toBe(3); // 3 unique events, retry deduplicated
    expect(Number(stats.body.visitors)).toBe(1);
    expect(Number(stats.body.visits)).toBe(1);

    // Verify first-click attribution: should show UTM source
    const firstClick = await admin.post('/api/reports/attribution', {
      websiteId: seed.website.id,
      type: 'attribution',
      parameters: {
        startDate: new Date((nowSec - 300) * 1000).toISOString(),
        endDate: new Date((nowSec + 60) * 1000).toISOString(),
        model: 'first-click',
        type: 'path',
        step: '/page3',
      },
      filters: {},
    });
    expect(firstClick.status).toBe(200);
    const firstUtmSource = firstClick.body.utm_source.find(
      (row: any) => row.name === UTM_SOURCE,
    );
    expect(firstUtmSource).toBeTruthy();
    expect(firstUtmSource.value).toBe(1);
    const firstUtmMedium = firstClick.body.utm_medium.find(
      (row: any) => row.name === UTM_MEDIUM,
    );
    expect(firstUtmMedium).toBeTruthy();
    expect(firstUtmMedium.value).toBe(1);
    const firstUtmCampaign = firstClick.body.utm_campaign.find(
      (row: any) => row.name === UTM_CAMPAIGN,
    );
    expect(firstUtmCampaign).toBeTruthy();
    expect(firstUtmCampaign.value).toBe(1);

    // Verify last-click attribution: should also show UTM source
    // (not "direct" from the last internal navigation)
    const lastClick = await admin.post('/api/reports/attribution', {
      websiteId: seed.website.id,
      type: 'attribution',
      parameters: {
        startDate: new Date((nowSec - 300) * 1000).toISOString(),
        endDate: new Date((nowSec + 60) * 1000).toISOString(),
        model: 'last-click',
        type: 'path',
        step: '/page3',
      },
      filters: {},
    });
    expect(lastClick.status).toBe(200);
    const lastUtmSource = lastClick.body.utm_source.find(
      (row: any) => row.name === UTM_SOURCE,
    );
    expect(lastUtmSource).toBeTruthy();
    expect(lastUtmSource.value).toBe(1);
    const lastUtmMedium = lastClick.body.utm_medium.find(
      (row: any) => row.name === UTM_MEDIUM,
    );
    expect(lastUtmMedium).toBeTruthy();
    expect(lastUtmMedium.value).toBe(1);
    const lastUtmCampaign = lastClick.body.utm_campaign.find(
      (row: any) => row.name === UTM_CAMPAIGN,
    );
    expect(lastUtmCampaign).toBeTruthy();
    expect(lastUtmCampaign.value).toBe(1);

    // Verify share endpoint also returns correct attribution
    const shared = await (await share()).post('/api/reports/attribution', {
      websiteId: seed.website.id,
      type: 'attribution',
      parameters: {
        startDate: new Date((nowSec - 300) * 1000).toISOString(),
        endDate: new Date((nowSec + 60) * 1000).toISOString(),
        model: 'first-click',
        type: 'path',
        step: '/page3',
      },
      filters: {},
    });
    expect(shared.status).toBe(200);
    const sharedUtmSource = shared.body.utm_source.find(
      (row: any) => row.name === UTM_SOURCE,
    );
    expect(sharedUtmSource).toBeTruthy();
    expect(sharedUtmSource.value).toBe(1);

    // Verify total counts in attribution
    expect(firstClick.body.total.visitors).toBe(1);
    expect(firstClick.body.total.visits).toBe(1);
    expect(lastClick.body.total.visitors).toBe(1);
    expect(lastClick.body.total.visits).toBe(1);
  });
});
