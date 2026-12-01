import { isbot } from 'isbot';
import clickhouse from '@/lib/clickhouse';
import { detectBot } from '@/lib/bot-detection';
import { type CollectionCache, resolveIdentifiedSession } from '@/lib/collection-session';
import { CACHE_TOKEN_TYPE, COLLECTION_TYPE, EVENT_TYPE, FIELD_LENGTH } from '@/lib/constants';
import { hash, secret } from '@/lib/crypto';
import { getClientInfo, hasBlockedIp } from '@/lib/detect';
import { truncateString } from '@/lib/format';
import { createToken, parseToken } from '@/lib/jwt';
import { fetchWebsite } from '@/lib/load';
import { parseRequest } from '@/lib/request';
import { badRequest, forbidden, json, serverError } from '@/lib/response';
import { safeDecodeURI, safeDecodeURIComponent } from '@/lib/url';
import { saveBotEvent } from '@/queries/sql/bot-detection/saveBotEvent';
import {
  createSession,
  saveEvent,
  saveSessionData,
  saveSessionLink,
  tryClaimAnonymousSession,
  updateSession,
} from '@/queries/sql';
import { collectionSchema } from './request-schema';

export async function POST(request: Request) {
  try {
    const { body, error } = await parseRequest(request, collectionSchema, { skipAuth: true });

    if (error) {
      return error();
    }

    const { type, payload } = body;

    if (type === 'error') {
      const { collectError } = await import('@/lib/errors/collect');
      return collectError(request, payload);
    }

    const {
      website: websiteId,
      pixel: pixelId,
      link: linkId,
      hostname,
      screen,
      language,
      url,
      referrer,
      name,
      data,
      title,
      tag,
      timestamp,
      id,
      salt,
      lcp,
      inp,
      cls,
      fcp,
      ttfb,
    } = payload;

    const sourceId = websiteId || pixelId || linkId;

    // Cache check
    let cache: CollectionCache | null = null;

    if (websiteId) {
      const cacheHeader = request.headers.get('x-umami-cache');

      if (cacheHeader) {
        const result = await parseToken(cacheHeader, secret());

        if (result?.type === CACHE_TOKEN_TYPE && result.websiteId === websiteId) {
          cache = result;
        }
      }

      // Find website. Account collection blocks are enforced by the cloud gateway.
      if (!cache?.websiteId) {
        const website = await fetchWebsite(websiteId);

        if (!website) {
          return badRequest({ message: 'Website not found.' });
        }
      }
    }

    // Carried forward in the cache token so repeat identify calls skip identity writes
    let sessionLinkId = cache?.sessionLinkId;

    // Client info
    const { ip, userAgent, device, browser, os, country, region, city } = await getClientInfo(
      request,
      payload,
    );

    // Bot check
    if (!process.env.DISABLE_BOT_CHECK && isbot(userAgent)) {
      return json({ beep: 'boop' });
    }

    // IP block
    if (hasBlockedIp(ip)) {
      return forbidden();
    }

    const createdAt = timestamp !== undefined ? new Date(timestamp * 1000) : new Date();
    const distinctId = truncateString(id, FIELD_LENGTH.distinctId);

    const { sessionId, visitId, iat, sessionDrift } = await resolveIdentifiedSession({
      websiteId,
      sourceId,
      ip,
      userAgent,
      distinctId,
      salt,
      createdAt,
      cache,
      historical: timestamp !== undefined,
      claimSession: tryClaimAnonymousSession,
    });

    const shouldEnsureSession = !clickhouse.enabled && sessionDrift;

    // Create a session if not found
    if ((!clickhouse.enabled && !cache?.sessionId) || shouldEnsureSession) {
      await createSession({
        id: sessionId,
        websiteId: sourceId,
        browser,
        os,
        device,
        screen,
        language,
        country,
        region,
        city,
        distinctId,
        createdAt,
      });
    }

    if (type === COLLECTION_TYPE.event) {
      const base = hostname ? `https://${hostname}` : 'https://localhost';
      const currentUrl = new URL(url, base);

      let urlPath =
        currentUrl.pathname === '/undefined' ? '' : currentUrl.pathname + currentUrl.hash;
      const urlQuery = currentUrl.search.substring(1);
      const urlDomain = currentUrl.hostname.replace(/^www\./, '');

      let referrerPath: string;
      let referrerQuery: string;
      let referrerDomain: string;

      // UTM Params
      const utmSource = currentUrl.searchParams.get('utm_source');
      const utmMedium = currentUrl.searchParams.get('utm_medium');
      const utmCampaign = currentUrl.searchParams.get('utm_campaign');
      const utmContent = currentUrl.searchParams.get('utm_content');
      const utmTerm = currentUrl.searchParams.get('utm_term');

      // Click IDs
      const gclid = currentUrl.searchParams.get('gclid');
      const fbclid = currentUrl.searchParams.get('fbclid');
      const msclkid = currentUrl.searchParams.get('msclkid');
      const ttclid = currentUrl.searchParams.get('ttclid');
      const lifatid = currentUrl.searchParams.get('li_fat_id');
      const twclid = currentUrl.searchParams.get('twclid');

      if (process.env.REMOVE_TRAILING_SLASH) {
        // Never strip the root slash, otherwise the home page is saved with an empty path
        urlPath = urlPath.replace(/(?!^)\/(?=(#.*)?$)/, '');
      }

      const decodedUrlPath = safeDecodeURI(urlPath);

      // --- Bot detection: fingerprint match + trajectory pattern ---
      const botResult = detectBot(ip, userAgent, browser, os, sourceId, urlPath);

      if (botResult.isBot) {
        const eventType = linkId
          ? EVENT_TYPE.linkEvent
          : pixelId
            ? EVENT_TYPE.pixelEvent
            : name
              ? EVENT_TYPE.customEvent
              : EVENT_TYPE.pageView;

        await saveBotEvent({
          websiteId: sourceId,
          sessionId,
          visitId,
          eventType,
          createdAt,
          pageTitle: safeDecodeURIComponent(title),
          hostname: hostname || urlDomain,
          urlPath: decodedUrlPath,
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
          eventName: name,
          detectionReason: botResult.reason,
          matchedIp: botResult.matchedRule?.ip,
          matchedBrowser: botResult.matchedRule?.browser,
          matchedOs: botResult.matchedRule?.os,
          userAgent,
          clientIp: ip,
        });

        // Return a normal response — do not tip off the bot.
        const token = createToken(
          { websiteId, sessionId, visitId, iat, sessionLinkId, type: CACHE_TOKEN_TYPE },
          secret(),
        );
        return json({ cache: token, sessionId, visitId });
      }

      if (referrer) {
        // Canonicalize the event domain (lowercase, punycode, no port) so it
        // compares correctly against the parsed referrer hostname
        let eventDomain = urlDomain;
        if (hostname) {
          try {
            eventDomain = new URL(`https://${hostname}`).hostname.replace(/^www\./, '');
          } catch {
            eventDomain = hostname.replace(/^www\./, '');
          }
        }
        // Resolve path-only referrers against the event's domain, not the localhost fallback
        const referrerUrl = new URL(referrer, eventDomain ? `https://${eventDomain}` : base);

        referrerPath = referrerUrl.pathname;
        referrerQuery = referrerUrl.search.substring(1);
        referrerDomain = referrerUrl.hostname.replace(/^www\./, '');

        // Never save the referrer domain for self-referrals
        if (referrerDomain === eventDomain) {
          referrerDomain = undefined;
        }
      }

      const eventType = linkId
        ? EVENT_TYPE.linkEvent
        : pixelId
          ? EVENT_TYPE.pixelEvent
          : name
            ? EVENT_TYPE.customEvent
            : EVENT_TYPE.pageView;

      await saveEvent({
        websiteId: sourceId,
        sessionId,
        visitId,
        eventType,
        createdAt,

        // Page
        pageTitle: safeDecodeURIComponent(title),
        hostname: hostname || urlDomain,
        urlPath: decodedUrlPath,
        urlQuery,
        referrerPath: safeDecodeURI(referrerPath),
        referrerQuery,
        referrerDomain,

        // Session
        distinctId,
        browser,
        os,
        device,
        screen,
        language,
        country,
        region,
        city,

        // Events
        eventName: name,
        eventData: data,
        tag,

        // UTM
        utmSource,
        utmMedium,
        utmCampaign,
        utmContent,
        utmTerm,

        // Click IDs
        gclid,
        fbclid,
        msclkid,
        ttclid,
        lifatid,
        twclid,
      });
    } else if (type === COLLECTION_TYPE.identify) {
      // --- Bot detection for identify (fingerprint-only, no trajectory) ---
      const botResult = detectBot(ip, userAgent, browser, os, sourceId, '');

      if (botResult.isBot) {
        await saveBotEvent({
          websiteId: sourceId,
          sessionId,
          visitId,
          eventType: EVENT_TYPE.customEvent,
          createdAt,
          urlPath: '',
          distinctId,
          browser,
          os,
          device,
          language,
          detectionReason: `identify_${botResult.reason}`,
          matchedIp: botResult.matchedRule?.ip,
          matchedBrowser: botResult.matchedRule?.browser,
          matchedOs: botResult.matchedRule?.os,
          userAgent,
          clientIp: ip,
        });
      }

      if (websiteId && distinctId) {
        const newLinkId = hash(sessionId, distinctId);

        if (sessionLinkId !== newLinkId) {
          // Best-effort: identity link failures must not block the session data write below.
          try {
            await Promise.all([
              saveSessionLink({
                websiteId,
                sessionId,
                distinctId,
                createdAt,
              }),
              updateSession({
                websiteId,
                sessionId,
                distinctId,
              }),
            ]);
            sessionLinkId = newLinkId;
          } catch (e) {
            // eslint-disable-next-line no-console
            console.error('Failed to save session link:', e);
          }
        }
      }

      if (data) {
        await saveSessionData({
          websiteId,
          sessionId,
          sessionData: data,
          distinctId,
          createdAt,
        });
      }
    } else if (type === COLLECTION_TYPE.performance) {
      const base = hostname ? `https://${hostname}` : 'https://localhost';
      const currentUrl = new URL(url, base);
      const urlPath = currentUrl.pathname === '/undefined' ? '' : currentUrl.pathname;

      // --- Bot detection for performance (fingerprint-only, no trajectory) ---
      const botResult = detectBot(ip, userAgent, browser, os, sourceId, '');

      if (botResult.isBot) {
        await saveBotEvent({
          websiteId: sourceId,
          sessionId,
          visitId,
          eventType: EVENT_TYPE.performance,
          createdAt,
          urlPath,
          pageTitle: safeDecodeURIComponent(title),
          browser,
          os,
          device,
          language,
          detectionReason: `performance_${botResult.reason}`,
          matchedIp: botResult.matchedRule?.ip,
          matchedBrowser: botResult.matchedRule?.browser,
          matchedOs: botResult.matchedRule?.os,
          userAgent,
          clientIp: ip,
        });

        // Return a normal response — do not tip off the bot.
        const token = createToken(
          { websiteId, sessionId, visitId, iat, sessionLinkId, type: CACHE_TOKEN_TYPE },
          secret(),
        );
        return json({ cache: token, sessionId, visitId });
      }

      await saveEvent({
        websiteId: sourceId,
        sessionId,
        visitId,
        urlPath,
        pageTitle: safeDecodeURIComponent(title),
        eventType: EVENT_TYPE.performance,
        browser,
        os,
        device,
        screen,
        language,
        country,
        region,
        city,
        lcp,
        inp,
        cls,
        fcp,
        ttfb,
        createdAt,
      });
    }

    const token = createToken(
      { websiteId, sessionId, visitId, iat, sessionLinkId, type: CACHE_TOKEN_TYPE },
      secret(),
    );

    return json({ cache: token, sessionId, visitId });
  } catch (e) {
    return serverError(e);
  }
}
