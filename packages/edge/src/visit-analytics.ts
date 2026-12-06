// Shared visit-analytics helpers: the user-agent parser that labels a page
// view's device, browser and bot, and the range table the platform API, the
// dashboard and the CLI use. Pure string checks, no regex, no runtime APIs, so
// the dispatch worker can import this subpath without the rest of @void/edge.

export type VisitDevice = 'desktop' | 'mobile' | 'tablet' | 'bot' | 'unknown';
export type VisitBotGroup = 'ai' | 'search' | 'social' | 'seo' | 'monitor' | 'tool' | 'other';

export interface ParsedUserAgent {
  device: VisitDevice;
  /** Browser name such as `Chrome`; `Bot` for every bot, `Other` when unknown. */
  browser: string;
  /** Friendly bot name such as `GPTBot`; `''` for a human visitor. */
  botLabel: string;
  /** Bot group; `''` for a human visitor. */
  group: VisitBotGroup | '';
}

type BotToken = readonly [token: string, label: string, group: VisitBotGroup];

// Lowercase tokens, checked in order with `includes()`; the first match wins.
// Specific names come before anything they contain (`applebot-extended`
// before `applebot`), and every named bot comes before the generic words.
const BOT_TOKENS: ReadonlyArray<BotToken> = [
  // AI crawlers, AI search and AI assistants fetching on a user's behalf.
  ['gptbot', 'GPTBot', 'ai'],
  ['chatgpt-user', 'ChatGPT-User', 'ai'],
  ['oai-searchbot', 'OAI-SearchBot', 'ai'],
  ['claudebot', 'ClaudeBot', 'ai'],
  ['claude-user', 'Claude-User', 'ai'],
  ['claude-searchbot', 'Claude-SearchBot', 'ai'],
  ['claude-web', 'Claude-Web', 'ai'],
  ['anthropic-ai', 'anthropic-ai', 'ai'],
  ['perplexitybot', 'PerplexityBot', 'ai'],
  ['perplexity-user', 'Perplexity-User', 'ai'],
  ['meta-externalagent', 'Meta-ExternalAgent', 'ai'],
  ['meta-externalfetcher', 'Meta-ExternalFetcher', 'ai'],
  ['facebookbot', 'FacebookBot', 'ai'],
  ['bytespider', 'Bytespider', 'ai'],
  ['ccbot', 'CCBot', 'ai'],
  ['amazonbot', 'Amazonbot', 'ai'],
  ['duckassistbot', 'DuckAssistBot', 'ai'],
  ['google-cloudvertexbot', 'Google-CloudVertexBot', 'ai'],
  ['mistralai-user', 'MistralAI-User', 'ai'],
  ['cohere-ai', 'cohere-ai', 'ai'],
  ['cohere-training-data-crawler', 'cohere-ai', 'ai'],
  // Apple documents Applebot-Extended as a robots.txt token; match it anyway
  // so a UA that carries it is not counted as plain Applebot.
  ['applebot-extended', 'Applebot-Extended', 'ai'],
  ['youbot', 'YouBot', 'ai'],
  ['ai2bot', 'AI2Bot', 'ai'],
  ['diffbot', 'Diffbot', 'ai'],
  ['timpibot', 'Timpibot', 'ai'],
  ['imagesiftbot', 'ImagesiftBot', 'ai'],

  // Search engines.
  ['googlebot', 'Googlebot', 'search'],
  ['adsbot-google', 'Googlebot', 'search'],
  ['mediapartners-google', 'Googlebot', 'search'],
  ['storebot-google', 'Googlebot', 'search'],
  ['google-inspectiontool', 'Googlebot', 'search'],
  ['googleother', 'Googlebot', 'search'],
  ['bingbot', 'Bingbot', 'search'],
  ['bingpreview', 'Bingbot', 'search'],
  ['adidxbot', 'Bingbot', 'search'],
  ['applebot', 'Applebot', 'search'],
  ['duckduckbot', 'DuckDuckBot', 'search'],
  ['duckduckgo-favicons-bot', 'DuckDuckBot', 'search'],
  ['yandexbot', 'YandexBot', 'search'],
  ['yandex.com/bots', 'YandexBot', 'search'],
  ['baiduspider', 'Baiduspider', 'search'],
  ['yahoo! slurp', 'Yahoo Slurp', 'search'],
  ['sogou web spider', 'Sogou', 'search'],
  ['seznambot', 'SeznamBot', 'search'],
  ['petalbot', 'PetalBot', 'search'],
  ['qwantbot', 'Qwantbot', 'search'],
  ['mojeekbot', 'MojeekBot', 'search'],

  // Web archives. The dot in the name would cut a generic label short.
  ['archive.org_bot', 'archive.org_bot', 'other'],

  // Link previews in social and chat apps.
  ['facebookexternalhit', 'Facebook', 'social'],
  ['facebookcatalog', 'Facebook', 'social'],
  ['twitterbot', 'Twitterbot', 'social'],
  ['linkedinbot', 'LinkedInBot', 'social'],
  ['slackbot', 'Slackbot', 'social'],
  ['slack-imgproxy', 'Slackbot', 'social'],
  ['discordbot', 'Discordbot', 'social'],
  ['telegrambot', 'TelegramBot', 'social'],
  ['whatsapp/', 'WhatsApp', 'social'],
  ['pinterestbot', 'Pinterestbot', 'social'],
  ['redditbot', 'Redditbot', 'social'],
  ['skypeuripreview', 'Skype', 'social'],
  ['embedly', 'Embedly', 'social'],
  ['mastodon/', 'Mastodon', 'social'],
  ['cardyb', 'Bluesky', 'social'],

  // SEO crawlers and site auditors.
  ['ahrefsbot', 'AhrefsBot', 'seo'],
  ['ahrefssiteaudit', 'AhrefsBot', 'seo'],
  ['semrushbot', 'SemrushBot', 'seo'],
  ['siteauditbot', 'SemrushBot', 'seo'],
  ['mj12bot', 'MJ12bot', 'seo'],
  ['dotbot', 'DotBot', 'seo'],
  ['rogerbot', 'Rogerbot', 'seo'],
  ['blexbot', 'BLEXBot', 'seo'],
  ['serpstatbot', 'SerpstatBot', 'seo'],
  ['dataforseobot', 'DataForSeoBot', 'seo'],
  ['barkrowler', 'Barkrowler', 'seo'],
  ['screaming frog', 'Screaming Frog', 'seo'],

  // Uptime and synthetic monitors. Dispatch drops these before writing a view.
  ['uptimerobot', 'UptimeRobot', 'monitor'],
  ['pingdom', 'Pingdom', 'monitor'],
  ['statuscake', 'StatusCake', 'monitor'],
  ['checkly', 'Checkly', 'monitor'],
  ['site24x7', 'Site24x7', 'monitor'],
  ['better uptime', 'Better Stack', 'monitor'],
  ['betteruptime', 'Better Stack', 'monitor'],
  ['uptime-kuma', 'Uptime Kuma', 'monitor'],
  ['datadogsynthetics', 'Datadog', 'monitor'],
  ['newrelicpinger', 'New Relic', 'monitor'],
  ['freshping', 'Freshping', 'monitor'],
  ['hetrixtools', 'HetrixTools', 'monitor'],
  ['updown.io', 'updown.io', 'monitor'],
  ['cloudflare-healthchecks', 'Cloudflare Health Checks', 'monitor'],

  // HTTP libraries, command-line clients and headless browsers.
  ['curl/', 'curl', 'tool'],
  ['wget/', 'Wget', 'tool'],
  ['python-requests', 'python-requests', 'tool'],
  ['python-urllib', 'Python urllib', 'tool'],
  ['python-httpx', 'HTTPX', 'tool'],
  ['aiohttp', 'aiohttp', 'tool'],
  ['scrapy', 'Scrapy', 'tool'],
  ['go-http-client', 'Go-http-client', 'tool'],
  ['okhttp', 'OkHttp', 'tool'],
  ['axios/', 'axios', 'tool'],
  ['node-fetch', 'node-fetch', 'tool'],
  ['undici', 'undici', 'tool'],
  ['bun/', 'Bun', 'tool'],
  ['deno/', 'Deno', 'tool'],
  ['java/', 'Java', 'tool'],
  ['apache-httpclient', 'Java', 'tool'],
  ['libwww-perl', 'libwww-perl', 'tool'],
  ['postmanruntime', 'Postman', 'tool'],
  ['insomnia', 'Insomnia', 'tool'],
  ['httpie', 'HTTPie', 'tool'],
  ['headlesschrome', 'HeadlessChrome', 'tool'],
  // PageSpeed Insights and Lighthouse send a full Chrome UA with this suffix.
  ['chrome-lighthouse', 'Lighthouse', 'tool'],
  ['phantomjs', 'PhantomJS', 'tool'],
];

// Whole user agents that are too short to match with `includes()`. Node's
// built-in fetch() sends just `node`.
const EXACT_BOT_UAS: ReadonlyArray<BotToken> = [['node', 'Node.js', 'tool']];

const GENERIC_BOT_WORDS: ReadonlyArray<string> = ['bot', 'crawl', 'spider', 'scraper', 'fetcher'];
const MAX_GENERIC_LABEL = 40;

const TABLET_TOKENS: ReadonlyArray<string> = ['ipad', 'tablet', 'kindle', 'silk/', 'playbook'];
const MOBILE_TOKENS: ReadonlyArray<string> = [
  'mobile',
  'iphone',
  'ipod',
  'android',
  'windows phone',
  'blackberry',
  'opera mini',
];
const DESKTOP_TOKENS: ReadonlyArray<string> = [
  'windows',
  'macintosh',
  'mac os x',
  'x11',
  'linux',
  'cros ',
];

type BrowserToken = readonly [token: string, label: string];

// Checked in order: browsers built on Chrome or Safari put their own token in
// front of `Chrome/` and `Safari/`, so they come first.
const BROWSER_TOKENS: ReadonlyArray<BrowserToken> = [
  ['edg/', 'Edge'],
  ['edga/', 'Edge'],
  ['edgios/', 'Edge'],
  ['edge/', 'Edge'],
  ['opr/', 'Opera'],
  ['opios/', 'Opera'],
  ['opera', 'Opera'],
  ['samsungbrowser/', 'Samsung Internet'],
  ['yabrowser/', 'Yandex'],
  ['ucbrowser/', 'UC Browser'],
  ['vivaldi/', 'Vivaldi'],
  ['duckduckgo/', 'DuckDuckGo'],
  ['ddg/', 'DuckDuckGo'],
  ['fban/', 'In-app'],
  ['fbav/', 'In-app'],
  ['instagram', 'In-app'],
  ['micromessenger/', 'In-app'],
  ['line/', 'In-app'],
  ['bytedancewebview', 'In-app'],
  ['musical_ly', 'In-app'],
  ['snapchat', 'In-app'],
  ['; wv)', 'In-app'],
  ['firefox/', 'Firefox'],
  ['fxios/', 'Firefox'],
  ['crios/', 'Chrome'],
  ['chrome/', 'Chrome'],
  ['chromium/', 'Chrome'],
  ['safari/', 'Safari'],
];

const NO_USER_AGENT: ParsedUserAgent = {
  device: 'bot',
  browser: 'Bot',
  botLabel: 'No user agent',
  group: 'tool',
};

/**
 * Labels one request from its `User-Agent`, `Sec-CH-UA-Mobile` and `Sec-CH-UA`
 * headers. Bots are matched first, so a crawler that sends a browser-like UA is
 * still reported as a bot with device `bot` and browser `Bot`.
 */
export function parseUserAgent(
  ua: string | null | undefined,
  secChUaMobile?: string | null,
  secChUa?: string | null,
): ParsedUserAgent {
  const original = (ua ?? '').trim();
  if (original === '') {
    return { ...NO_USER_AGENT };
  }
  const lower = original.toLowerCase();

  const bot = matchBot(original, lower);
  if (bot) {
    return { device: 'bot', browser: 'Bot', botLabel: bot.label, group: bot.group };
  }

  return {
    device: matchDevice(lower, secChUaMobile),
    browser: matchBrowser(lower, secChUa),
    botLabel: '',
    group: '',
  };
}

function matchBot(original: string, lower: string): { label: string; group: VisitBotGroup } | null {
  for (const [token, label, group] of EXACT_BOT_UAS) {
    if (lower === token) {
      return { label, group };
    }
  }
  for (const [token, label, group] of BOT_TOKENS) {
    if (lower.includes(token)) {
      return { label, group };
    }
  }
  const index = genericBotIndex(lower);
  if (index !== -1) {
    return { label: nameAround(original, index), group: 'other' };
  }
  if (lower.includes('+http')) {
    return { label: 'Other bot', group: 'other' };
  }
  return null;
}

// Finds the first generic bot word. `bot` inside `cubot` is a phone brand
// (`CUBOT_X30`), not a crawler.
function genericBotIndex(lower: string): number {
  for (const word of GENERIC_BOT_WORDS) {
    let from = 0;
    while (true) {
      const index = lower.indexOf(word, from);
      if (index === -1) {
        break;
      }
      const isCubot = word === 'bot' && index >= 2 && lower.slice(index - 2, index) === 'cu';
      if (!isCubot) {
        return index;
      }
      from = index + word.length;
    }
  }
  return -1;
}

// Returns the word around `index`, e.g. `FooBot` in `compatible; FooBot/1.0`.
function nameAround(original: string, index: number): string {
  let start = index;
  while (start > 0 && isNameChar(original.charCodeAt(start - 1))) {
    start--;
  }
  let end = index;
  while (end < original.length && isNameChar(original.charCodeAt(end))) {
    end++;
  }
  const name = original.slice(start, end);
  return name.length > MAX_GENERIC_LABEL ? 'Other bot' : name;
}

function isNameChar(code: number): boolean {
  return (
    (code >= 48 && code <= 57) || // 0-9
    (code >= 65 && code <= 90) || // A-Z
    (code >= 97 && code <= 122) || // a-z
    code === 45 || // -
    code === 95 // _
  );
}

function matchDevice(lower: string, secChUaMobile: string | null | undefined): VisitDevice {
  if (secChUaMobile?.trim() === '?1') {
    return 'mobile';
  }
  // Android tablets leave `Mobile` out of the UA; iPads include it, so tablets
  // are checked before phones.
  if (
    TABLET_TOKENS.some((token) => lower.includes(token)) ||
    (lower.includes('android') && !lower.includes('mobile'))
  ) {
    return 'tablet';
  }
  if (MOBILE_TOKENS.some((token) => lower.includes(token))) {
    return 'mobile';
  }
  if (DESKTOP_TOKENS.some((token) => lower.includes(token))) {
    return 'desktop';
  }
  return 'unknown';
}

function matchBrowser(lower: string, secChUa: string | null | undefined): string {
  for (const [token, label] of BROWSER_TOKENS) {
    if (lower.includes(token)) {
      // Brave sends a plain Chrome UA and names itself only in Sec-CH-UA.
      if (label === 'Chrome' && secChUa?.toLowerCase().includes('"brave"')) {
        return 'Brave';
      }
      return label;
    }
  }
  return 'Other';
}

const BOT_GROUP_NAMES: ReadonlyMap<string, string> = new Map<VisitBotGroup | '', string>([
  ['ai', 'AI crawlers & assistants'],
  ['search', 'Search engines'],
  ['social', 'Social previews'],
  ['seo', 'SEO tools'],
  ['monitor', 'Uptime monitors'],
  ['tool', 'Scripts & tools'],
  ['other', 'Other bots'],
  ['', 'Humans'],
]);

/** Friendly name for a bot group; `''` means a human visitor, unknown values read as other bots. */
export function botGroupName(group: string): string {
  return BOT_GROUP_NAMES.get(group) ?? 'Other bots';
}

export type VisitRangeId = '24h' | '7d' | '30d' | '90d';

export interface VisitRange {
  readonly id: VisitRangeId;
  readonly label: string;
  readonly bucketSeconds: number;
  readonly buckets: number;
  /** Only the hosted platform keeps data this long; native Cloudflare zones keep 31 days. */
  readonly hostedOnly: boolean;
}

const HOUR = 3600;
const DAY = 24 * HOUR;

export const VISIT_RANGES: Readonly<Record<VisitRangeId, VisitRange>> = {
  '24h': { id: '24h', label: 'Last 24 hours', bucketSeconds: HOUR, buckets: 24, hostedOnly: false },
  '7d': { id: '7d', label: 'Last 7 days', bucketSeconds: 6 * HOUR, buckets: 28, hostedOnly: false },
  '30d': { id: '30d', label: 'Last 30 days', bucketSeconds: DAY, buckets: 30, hostedOnly: false },
  '90d': { id: '90d', label: 'Last 90 days', bucketSeconds: DAY, buckets: 90, hostedOnly: true },
};

export function isVisitRangeId(value: string): value is VisitRangeId {
  return Object.hasOwn(VISIT_RANGES, value);
}
