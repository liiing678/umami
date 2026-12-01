import clickhouse from '@/lib/clickhouse';
import { CLICKHOUSE, PRISMA, runQuery } from '@/lib/db';
import { uuid } from '@/lib/crypto';
import { truncateString } from '@/lib/format';
import { FIELD_LENGTH } from '@/lib/constants';

export interface SaveBotEventArgs {
  websiteId: string;
  sessionId: string;
  visitId: string;
  eventType: number;
  createdAt: Date;
  // Page
  pageTitle?: string;
  hostname?: string;
  urlPath: string;
  urlQuery?: string;
  referrerDomain?: string;
  // Session
  distinctId?: string;
  browser?: string;
  os?: string;
  device?: string;
  screen?: string;
  language?: string;
  country?: string;
  region?: string;
  city?: string;
  // Events
  eventName?: string;
  // Bot detection metadata
  detectionReason: string;
  matchedIp?: string;
  matchedBrowser?: string;
  matchedOs?: string;
  userAgent: string;
  clientIp: string;
}

export async function saveBotEvent(args: SaveBotEventArgs): Promise<void> {
  return runQuery({
    [PRISMA]: () => relationalQuery(args),
    [CLICKHOUSE]: () => clickhouseQuery(args),
  });
}

async function relationalQuery(args: SaveBotEventArgs): Promise<void> {
  // Bot events are ClickHouse-only; no-op for PostgreSQL mode
}

async function clickhouseQuery({
  websiteId,
  sessionId,
  visitId,
  eventType,
  createdAt,
  pageTitle,
  hostname,
  urlPath,
  urlQuery,
  referrerDomain,
  distinctId,
  browser,
  os,
  device,
  screen,
  language,
  country,
  region,
  city,
  eventName,
  detectionReason,
  matchedIp,
  matchedBrowser,
  matchedOs,
  userAgent,
  clientIp,
}: SaveBotEventArgs): Promise<void> {
  const { insert, getUTCString } = clickhouse;
  const eventId = uuid();

  const message = {
    website_id: websiteId,
    session_id: sessionId,
    visit_id: visitId,
    event_id: eventId,
    hostname: truncateString(hostname, FIELD_LENGTH.hostname),
    browser: truncateString(browser, FIELD_LENGTH.browser),
    os: truncateString(os, FIELD_LENGTH.os),
    device: truncateString(device, FIELD_LENGTH.device),
    screen: truncateString(screen, FIELD_LENGTH.screen),
    language: truncateString(language, FIELD_LENGTH.language),
    country: truncateString(country, FIELD_LENGTH.country),
    region: truncateString(
      country && region ? (region.includes('-') ? region : `${country}-${region}`) : null,
      FIELD_LENGTH.region,
    ),
    city: truncateString(city, FIELD_LENGTH.city),
    url_path: truncateString(urlPath, FIELD_LENGTH.url),
    url_query: truncateString(urlQuery, FIELD_LENGTH.url),
    referrer_domain: truncateString(referrerDomain, FIELD_LENGTH.url),
    page_title: truncateString(pageTitle, FIELD_LENGTH.pageTitle),
    event_type: eventType,
    event_name: truncateString(eventName, FIELD_LENGTH.eventName) ?? null,
    distinct_id: truncateString(distinctId, FIELD_LENGTH.distinctId),
    created_at: getUTCString(createdAt),
    detection_reason: detectionReason,
    matched_ip: matchedIp || '',
    matched_browser: matchedBrowser || '',
    matched_os: matchedOs || '',
    user_agent: truncateString(userAgent, 500),
    client_ip: clientIp,
  };

  await insert('bot_event', [message]);
}
