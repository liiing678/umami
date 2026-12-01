import { hash } from '@/lib/crypto';

/**
 * Bot detection based on multi-dimensional fingerprint:
 * IP + browser + OS + trajectory pattern within the same site.
 *
 * Configuration via environment variables:
 * - BOT_DETECTION_ENABLED: "1" or "true" to enable
 * - BOT_DETECTION_FINGERPRINTS: JSON array of {ip, browser, os} rules
 * - BOT_DETECTION_TRAJECTORY_WINDOW_MS: time window for trajectory check (default 5000ms)
 * - BOT_DETECTION_TRAJECTORY_MIN_PAGES: minimum rapid page loads to flag (default 5)
 */

export interface BotFingerprintRule {
  ip: string;
  browser: string;
  os: string;
}

export interface BotDetectionResult {
  isBot: boolean;
  reason: string;
  matchedRule?: BotFingerprintRule;
}

interface TrajectoryEntry {
  pages: string[];
  firstTimestamp: number;
  lastTimestamp: number;
}

const trajectoryCache = new Map<string, TrajectoryEntry>();

const TRAJECTORY_WINDOW_MS = parseInt(
  process.env.BOT_DETECTION_TRAJECTORY_WINDOW_MS || '5000',
  10,
);
const TRAJECTORY_MIN_PAGES = parseInt(
  process.env.BOT_DETECTION_TRAJECTORY_MIN_PAGES || '5',
  10,
);
const TRAJECTORY_MAX_ENTRIES = 10000;

function parseFingerprintRules(): BotFingerprintRule[] {
  const raw = process.env.BOT_DETECTION_FINGERPRINTS;
  if (!raw) return [];

  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (r: any) =>
        typeof r.ip === 'string' &&
        typeof r.browser === 'string' &&
        typeof r.os === 'string',
    );
  } catch {
    return [];
  }
}

let cachedRules: BotFingerprintRule[] | null = null;
let cachedRulesHash = '';

function getFingerprintRules(): BotFingerprintRule[] {
  const raw = process.env.BOT_DETECTION_FINGERPRINTS || '';
  const currentHash = raw;
  if (cachedRules && cachedRulesHash === currentHash) {
    return cachedRules;
  }
  cachedRules = parseFingerprintRules();
  cachedRulesHash = currentHash;
  return cachedRules;
}

function makeTrajectoryKey(ip: string, browser: string, os: string, websiteId: string): string {
  return hash(ip, browser, os, websiteId);
}

function checkTrajectory(
  ip: string,
  browser: string,
  os: string,
  websiteId: string,
  urlPath: string,
): boolean {
  const key = makeTrajectoryKey(ip, browser, os, websiteId);
  const now = Date.now();
  const entry = trajectoryCache.get(key);

  if (!entry) {
    trajectoryCache.set(key, {
      pages: [urlPath],
      firstTimestamp: now,
      lastTimestamp: now,
    });
    pruneTrajectoryCache();
    return false;
  }

  if (now - entry.firstTimestamp > TRAJECTORY_WINDOW_MS) {
    trajectoryCache.set(key, {
      pages: [urlPath],
      firstTimestamp: now,
      lastTimestamp: now,
    });
    return false;
  }

  entry.pages.push(urlPath);
  entry.lastTimestamp = now;

  const uniquePages = new Set(entry.pages);
  if (uniquePages.size >= TRAJECTORY_MIN_PAGES) {
    return true;
  }

  return false;
}

function pruneTrajectoryCache(): void {
  if (trajectoryCache.size <= TRAJECTORY_MAX_ENTRIES) return;

  const now = Date.now();
  const toDelete: string[] = [];
  for (const [key, entry] of trajectoryCache) {
    if (now - entry.lastTimestamp > TRAJECTORY_WINDOW_MS * 2) {
      toDelete.push(key);
    }
  }
  for (const key of toDelete) {
    trajectoryCache.delete(key);
  }
}

export function isBotDetectionEnabled(): boolean {
  const value = process.env.BOT_DETECTION_ENABLED;
  return value === '1' || value === 'true';
}

/**
 * Detect whether a collection request is from an automated test bot.
 *
 * Detection signals:
 * 1. Fingerprint match: (IP, browser, OS) matches a configured rule
 * 2. Trajectory pattern: same (IP, browser, OS) visits many unique pages
 *    within a short window, typical of automated test scripts
 */
export function detectBot(
  ip: string,
  userAgent: string,
  browser: string,
  os: string,
  websiteId: string,
  urlPath: string,
): BotDetectionResult {
  if (!isBotDetectionEnabled()) {
    return { isBot: false, reason: 'disabled' };
  }

  if (!ip) {
    return { isBot: false, reason: 'no_ip' };
  }

  const rules = getFingerprintRules();
  for (const rule of rules) {
    if (rule.ip === ip && rule.browser === browser && rule.os === os) {
      return {
        isBot: true,
        reason: `fingerprint_match: ip=${ip}, browser=${browser}, os=${os}`,
        matchedRule: rule,
      };
    }
  }

  if (urlPath && checkTrajectory(ip, browser, os, websiteId, urlPath)) {
    return {
      isBot: true,
      reason: `trajectory_pattern: rapid pages from ip=${ip}, browser=${browser}, os=${os}`,
    };
  }

  return { isBot: false, reason: 'clean' };
}
