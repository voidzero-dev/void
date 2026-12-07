import { describe, expect, it } from 'vite-plus/test';
import {
  botGroupName,
  isVisitRangeId,
  parseUserAgent,
  VISIT_RANGES,
} from '../../src/visit-analytics.ts';
import type { VisitBotGroup } from '../../src/visit-analytics.ts';

const CHROME_MAC =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const CHROME_WINDOWS =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const CHROME_ANDROID =
  'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';

describe('parseUserAgent bots', () => {
  it.each<[string, string, VisitBotGroup]>([
    [
      'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.2; +https://openai.com/gptbot)',
      'GPTBot',
      'ai',
    ],
    [
      'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; ChatGPT-User/1.0; +https://openai.com/bot',
      'ChatGPT-User',
      'ai',
    ],
    [
      'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; OAI-SearchBot/1.0; +https://openai.com/searchbot',
      'OAI-SearchBot',
      'ai',
    ],
    [
      'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; ClaudeBot/1.0; +claudebot@anthropic.com)',
      'ClaudeBot',
      'ai',
    ],
    [
      'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Claude-User/1.0; +Claude-User@anthropic.com)',
      'Claude-User',
      'ai',
    ],
    [
      'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Claude-SearchBot/1.0; +https://www.anthropic.com)',
      'Claude-SearchBot',
      'ai',
    ],
    [
      'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; PerplexityBot/1.0; +https://perplexity.ai/perplexitybot)',
      'PerplexityBot',
      'ai',
    ],
    [
      'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Perplexity-User/1.0; +https://perplexity.ai/perplexity-user)',
      'Perplexity-User',
      'ai',
    ],
    [
      'meta-externalagent/1.1 (+https://developers.facebook.com/docs/sharing/webmasters/crawler)',
      'Meta-ExternalAgent',
      'ai',
    ],
    [
      'meta-externalfetcher/1.1 (+https://developers.facebook.com/docs/sharing/webmasters/crawler)',
      'Meta-ExternalFetcher',
      'ai',
    ],
    [
      'Mozilla/5.0 (Linux; Android 5.0) AppleWebKit/537.36 (KHTML, like Gecko) Mobile Safari/537.36 (compatible; Bytespider; spider-feedback@bytedance.com)',
      'Bytespider',
      'ai',
    ],
    ['CCBot/2.0 (https://commoncrawl.org/faq/)', 'CCBot', 'ai'],
    [
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/119.0.0.0 Safari/537.36 (compatible; Amazonbot/0.1; +https://developer.amazon.com/support/amazonbot)',
      'Amazonbot',
      'ai',
    ],
    ['DuckAssistBot/1.2; (+http://duckduckgo.com/duckassistbot.html)', 'DuckAssistBot', 'ai'],
    [
      'Mozilla/5.0 (Linux; Android 6.0.1; Nexus 5X Build/MMB29P) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36 (compatible; Google-CloudVertexBot; +https://cloud.google.com/enterprise-search)',
      'Google-CloudVertexBot',
      'ai',
    ],
    [
      'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; MistralAI-User/1.0; +https://docs.mistral.ai/robots)',
      'MistralAI-User',
      'ai',
    ],
    ['cohere-ai', 'cohere-ai', 'ai'],
    ['Mozilla/5.0 (compatible; Applebot-Extended/0.1)', 'Applebot-Extended', 'ai'],
    [
      'Mozilla/5.0 (Linux; Android 6.0.1; Nexus 5X Build/MMB29P) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.6778.69 Mobile Safari/537.36 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
      'Googlebot',
      'search',
    ],
    ['Googlebot-Image/1.0', 'Googlebot', 'search'],
    [
      'Mozilla/5.0 (Linux; Android 6.0.1; Nexus 5X Build/MMB29P) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36 (compatible; AdsBot-Google-Mobile; +http://www.google.com/mobile/adsbot.html)',
      'Googlebot',
      'search',
    ],
    [
      'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm) Chrome/116.0.1938.76 Safari/537.36',
      'Bingbot',
      'search',
    ],
    [
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_5) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/13.1.1 Safari/605.1.15 (Applebot/0.1; +http://www.apple.com/go/applebot)',
      'Applebot',
      'search',
    ],
    ['DuckDuckBot-Https/1.1; (+https://duckduckgo.com/duckduckbot)', 'DuckDuckBot', 'search'],
    ['Mozilla/5.0 (compatible; YandexBot/3.0; +http://yandex.com/bots)', 'YandexBot', 'search'],
    ['Mozilla/5.0 (compatible; YandexImages/3.0; +http://yandex.com/bots)', 'YandexBot', 'search'],
    [
      'Mozilla/5.0 (compatible; Baiduspider/2.0; +http://www.baidu.com/search/spider.html)',
      'Baiduspider',
      'search',
    ],
    [
      'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)',
      'Facebook',
      'social',
    ],
    ['Twitterbot/1.0', 'Twitterbot', 'social'],
    [
      'LinkedInBot/1.0 (compatible; Mozilla/5.0; Apache-HttpClient +http://www.linkedin.com)',
      'LinkedInBot',
      'social',
    ],
    ['Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)', 'Slackbot', 'social'],
    ['Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)', 'Discordbot', 'social'],
    ['Mozilla/5.0 (compatible; AhrefsBot/7.0; +http://ahrefs.com/robot/)', 'AhrefsBot', 'seo'],
    [
      'Mozilla/5.0 (compatible; SemrushBot/7~bl; +http://www.semrush.com/bot.html)',
      'SemrushBot',
      'seo',
    ],
    ['Mozilla/5.0 (compatible; MJ12bot/v1.4.8; http://mj12bot.com/)', 'MJ12bot', 'seo'],
    [
      'Mozilla/5.0 (compatible; DotBot/1.2; +https://opensiteexplorer.org/dotbot; help@moz.com)',
      'DotBot',
      'seo',
    ],
    [
      'Mozilla/5.0+(compatible; UptimeRobot/2.0; http://www.uptimerobot.com/)',
      'UptimeRobot',
      'monitor',
    ],
    ['Pingdom.com_bot_version_1.4_(http://www.pingdom.com/)', 'Pingdom', 'monitor'],
    [
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64; StatusCake) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/89.0.4389.82 Safari/537.36',
      'StatusCake',
      'monitor',
    ],
    ['Checkly/1.0 (https://www.checklyhq.com)', 'Checkly', 'monitor'],
    [
      'Mozilla/5.0 (compatible;Cloudflare-Healthchecks/1.0;+https://www.cloudflare.com/; healthcheck-id: 66151f529152a159)',
      'Cloudflare Health Checks',
      'monitor',
    ],
    ['node', 'Node.js', 'tool'],
    ['Node', 'Node.js', 'tool'],
    [
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36 Chrome-Lighthouse',
      'Lighthouse',
      'tool',
    ],
    [
      'Mozilla/5.0 (compatible; archive.org_bot +http://archive.org/details/archive.org_bot)',
      'archive.org_bot',
      'other',
    ],
    ['curl/8.7.1', 'curl', 'tool'],
    ['Wget/1.21.4', 'Wget', 'tool'],
    ['python-requests/2.32.3', 'python-requests', 'tool'],
    ['Go-http-client/2.0', 'Go-http-client', 'tool'],
    [
      'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/131.0.0.0 Safari/537.36',
      'HeadlessChrome',
      'tool',
    ],
  ])('labels %s', (ua, botLabel, group) => {
    expect(parseUserAgent(ua)).toEqual({ device: 'bot', browser: 'Bot', botLabel, group });
  });

  it('matches the named AI bot before the generic bot word', () => {
    expect(
      parseUserAgent('Mozilla/5.0 (compatible; ChatGPT-User/1.0; +https://openai.com/bot)'),
    ).toMatchObject({ botLabel: 'ChatGPT-User', group: 'ai' });
  });

  it.each([
    'Mozilla/5.0 (compatible; ExampleBot/1.0; +https://example.com/bot)',
    'ExampleBot',
    'SomeCrawler/2.1',
    'my-spider',
    'PageScraper/3',
    'FeedFetcher',
    'Mozilla/5.0 (compatible; Foo/1.0; +http://foo.example)',
    `${'x'.repeat(60)}bot/1.0`,
  ])('labels the unknown bot %s as Other bot, never by its own name', (ua) => {
    expect(parseUserAgent(ua)).toEqual({
      device: 'bot',
      browser: 'Bot',
      botLabel: 'Other bot',
      group: 'other',
    });
  });

  it('gives every unknown bot the same label', () => {
    const labels = new Set(
      ['aabot/1.0', 'visitor-123-bot', 'ZZcrawler'].map((ua) => parseUserAgent(ua).botLabel),
    );
    expect([...labels]).toEqual(['Other bot']);
  });

  it.each(['', '   ', null, undefined])('treats %j as a tool with no user agent', (ua) => {
    expect(parseUserAgent(ua)).toEqual({
      device: 'bot',
      browser: 'Bot',
      botLabel: 'No user agent',
      group: 'tool',
    });
  });

  it('does not treat a Cubot phone as a bot', () => {
    expect(
      parseUserAgent(
        'Mozilla/5.0 (Linux; Android 10; CUBOT_X30) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.6099.230 Mobile Safari/537.36',
      ),
    ).toEqual({ device: 'mobile', browser: 'Chrome', botLabel: '', group: '' });
    expect(
      parseUserAgent(
        'Mozilla/5.0 (Linux; Android 11; CUBOT P50) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36',
      ).group,
    ).toBe('');
  });

  it('still catches a bot word after a Cubot model name', () => {
    expect(parseUserAgent('Mozilla/5.0 (Linux; Android 10; CUBOT_X30) ProbeBot/1.0')).toMatchObject(
      {
        botLabel: 'Other bot',
        group: 'other',
      },
    );
  });
});

describe('parseUserAgent browsers and devices', () => {
  it.each([
    [CHROME_MAC, 'Chrome', 'desktop'],
    [CHROME_WINDOWS, 'Chrome', 'desktop'],
    [CHROME_ANDROID, 'Chrome', 'mobile'],
    [
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0',
      'Edge',
      'desktop',
    ],
    [
      'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36 EdgA/131.0.0.0',
      'Edge',
      'mobile',
    ],
    [
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 EdgiOS/131.0.2903.68 Mobile/15E148 Safari/605.1.15',
      'Edge',
      'mobile',
    ],
    [
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15',
      'Safari',
      'desktop',
    ],
    [
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1',
      'Safari',
      'mobile',
    ],
    [
      'Mozilla/5.0 (iPad; CPU OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1',
      'Safari',
      'tablet',
    ],
    [
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.6778.73 Mobile/15E148 Safari/604.1',
      'Chrome',
      'mobile',
    ],
    [
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/132.0 Mobile/15E148 Safari/605.1.15',
      'Firefox',
      'mobile',
    ],
    [
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0',
      'Firefox',
      'desktop',
    ],
    ['Mozilla/5.0 (Android 14; Mobile; rv:133.0) Gecko/133.0 Firefox/133.0', 'Firefox', 'mobile'],
    [
      'Mozilla/5.0 (Linux; Android 14; SAMSUNG SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/26.0 Chrome/122.0.0.0 Mobile Safari/537.36',
      'Samsung Internet',
      'mobile',
    ],
    [
      'Mozilla/5.0 (Linux; Android 13; SM-X710) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      'Chrome',
      'tablet',
    ],
    [
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 OPR/115.0.0.0',
      'Opera',
      'desktop',
    ],
    [
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 YaBrowser/24.12.0.0 Safari/537.36',
      'Yandex',
      'desktop',
    ],
    [
      'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36 DuckDuckGo/5',
      'DuckDuckGo',
      'mobile',
    ],
    [
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/22B83 [FBAN/FBIOS;FBAV/490.0.0.0;FBBV/1;FBDV/iPhone15,2;FBMD/iPhone;FBSN/iOS;FBSV/18.1]',
      'In-app',
      'mobile',
    ],
    [
      'Mozilla/5.0 (Linux; Android 14; Pixel 8 Build/AP2A.240805.005; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0.0.0 Mobile Safari/537.36',
      'In-app',
      'mobile',
    ],
    [
      'Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      'Chrome',
      'desktop',
    ],
    ['SomeCustomClient/1.0', 'Other', 'unknown'],
    ['nodejs-client', 'Other', 'unknown'],
  ])('reads %s', (ua, browser, device) => {
    expect(parseUserAgent(ua)).toEqual({ device, browser, botLabel: '', group: '' });
  });

  it('reports Brave from Sec-CH-UA', () => {
    const brave = '"Brave";v="131", "Chromium";v="131", "Not_A Brand";v="24"';
    expect(parseUserAgent(CHROME_MAC, '?0', brave).browser).toBe('Brave');
    expect(
      parseUserAgent(CHROME_MAC, '?0', '"Google Chrome";v="131", "Chromium";v="131"').browser,
    ).toBe('Chrome');
  });

  it('keeps a non-Chrome browser even when Sec-CH-UA names Brave', () => {
    const edge =
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0';
    expect(parseUserAgent(edge, null, '"Brave";v="131"').browser).toBe('Edge');
  });

  it('treats Sec-CH-UA-Mobile ?1 as mobile', () => {
    // An Android UA without `Mobile` reads as a tablet; the hint wins over it.
    const reduced =
      'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
    expect(parseUserAgent(reduced).device).toBe('tablet');
    expect(parseUserAgent(reduced, '?1').device).toBe('mobile');
    expect(parseUserAgent(CHROME_MAC, ' ?1 ').device).toBe('mobile');
    expect(parseUserAgent(CHROME_MAC, '?0').device).toBe('desktop');
  });

  it('ignores client hints for bots', () => {
    expect(parseUserAgent('curl/8.7.1', '?1', '"Brave";v="131"')).toEqual({
      device: 'bot',
      browser: 'Bot',
      botLabel: 'curl',
      group: 'tool',
    });
  });
});

describe('VISIT_RANGES', () => {
  it('defines the bucket layout for each range', () => {
    expect(
      Object.values(VISIT_RANGES).map(({ id, bucketSeconds, buckets, hostedOnly }) => [
        id,
        bucketSeconds,
        buckets,
        hostedOnly,
      ]),
    ).toEqual([
      ['24h', 3600, 24, false],
      ['7d', 21_600, 28, false],
      ['30d', 86_400, 30, false],
      ['90d', 86_400, 90, true],
    ]);
  });

  it('covers exactly the range length with its buckets', () => {
    const days = { '24h': 1, '7d': 7, '30d': 30, '90d': 90 };
    for (const range of Object.values(VISIT_RANGES)) {
      expect(range.bucketSeconds * range.buckets).toBe(days[range.id] * 86_400);
    }
  });

  it('checks range ids', () => {
    expect(isVisitRangeId('7d')).toBe(true);
    expect(isVisitRangeId('90d')).toBe(true);
    expect(isVisitRangeId('1y')).toBe(false);
    expect(isVisitRangeId('toString')).toBe(false);
    expect(isVisitRangeId('__proto__')).toBe(false);
  });
});

describe('botGroupName', () => {
  it.each([
    ['ai', 'AI crawlers & assistants'],
    ['search', 'Search engines'],
    ['social', 'Social previews'],
    ['seo', 'SEO tools'],
    ['monitor', 'Uptime monitors'],
    ['tool', 'Scripts & tools'],
    ['other', 'Other bots'],
    ['', 'Humans'],
    ['unknown-group', 'Other bots'],
    ['toString', 'Other bots'],
  ])('names %j as %s', (group, name) => {
    expect(botGroupName(group)).toBe(name);
  });
});
