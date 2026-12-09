// src/infrastructure/services/MailgunMetricsService.ts
//
// Reads aggregate counts straight from Mailgun's Metrics API, filtered by tag.
// Every campaign email is sent with a `client-<clientId>` tag (see MailgunService.sendCampaign),
// so filtering on that tag gives the same numbers as Mailgun's dashboard
// (Analytics -> Metrics -> Filters -> Tag = client-<clientId>).

export interface TagMetrics {
  accepted: number;
  delivered: number;
  /** Every open event (a recipient opening 5 times counts 5). */
  opened: number;
  /** Distinct recipients that opened. */
  uniqueOpened: number;
  clicked: number;
  uniqueClicked: number;
  /** Hard failures (Mailgun will not retry). */
  permanentFailed: number;
  /** Soft failures (Mailgun retries these; they may still be delivered). */
  temporaryFailed: number;
  /** permanent + temporary - the dashboard's "Failed (all)". */
  failed: number;
  complained: number;
  unsubscribed: number;
}

const METRIC_NAMES = [
  'accepted_count',
  'delivered_count',
  'opened_count',
  'unique_opened_count',
  'clicked_count',
  'unique_clicked_count',
  'permanent_failed_count',
  'temporary_failed_count',
  'failed_count',
  'complained_count',
  'unsubscribed_count',
] as const;

/**
 * MAILGUN_BASE_URL is sometimes configured with an API version on the end
 * (e.g. https://api.mailgun.net/v3). Strip it so we can append our own /v1/... or /v3/... path.
 */
export function normalizeMailgunBaseUrl(url?: string): string {
  const base = (url || 'https://api.mailgun.net').trim().replace(/\/+$/, '');
  return base.replace(/\/v\d+$/i, '');
}

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** RFC 2822 date in UTC, the format the Metrics API documents for start/end. */
export function formatMailgunDate(date: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return (
    `${DAYS[date.getUTCDay()]}, ${p(date.getUTCDate())} ${MONTHS[date.getUTCMonth()]} ${date.getUTCFullYear()} ` +
    `${p(date.getUTCHours())}:${p(date.getUTCMinutes())}:${p(date.getUTCSeconds())} +0000`
  );
}

/** Pull the aggregate block out of a Metrics API response (falls back to summing the time-series items). */
export function parseMetricsResponse(json: any): TagMetrics {
  const totals: Record<string, number> = {};

  const aggregate = json?.aggregates?.metrics;
  if (aggregate && typeof aggregate === 'object') {
    for (const [k, v] of Object.entries(aggregate)) totals[k] = Number(v) || 0;
  } else if (Array.isArray(json?.items)) {
    for (const item of json.items) {
      for (const [k, v] of Object.entries(item?.metrics ?? {})) {
        totals[k] = (totals[k] ?? 0) + (Number(v) || 0);
      }
    }
  }

  const n = (name: string) => totals[name] ?? 0;
  const permanentFailed = n('permanent_failed_count');
  const temporaryFailed = n('temporary_failed_count');

  return {
    accepted: n('accepted_count'),
    delivered: n('delivered_count'),
    opened: n('opened_count'),
    uniqueOpened: n('unique_opened_count'),
    clicked: n('clicked_count'),
    uniqueClicked: n('unique_clicked_count'),
    permanentFailed,
    temporaryFailed,
    failed: totals['failed_count'] ?? permanentFailed + temporaryFailed,
    complained: n('complained_count'),
    unsubscribed: n('unsubscribed_count'),
  };
}

export class MailgunMetricsService {
  private cache = new Map<string, { expires: number; value: TagMetrics }>();

  constructor(
    private readonly apiKey = process.env.MAILGUN_API_KEY,
    private readonly baseUrl = normalizeMailgunBaseUrl(process.env.MAILGUN_BASE_URL),
    private readonly cacheTtlMs = 60_000,
    private readonly timeoutMs = 15_000
  ) {}

  /**
   * Aggregate counts for everything sent with `tag` between start and end.
   * Cached briefly so dashboard refreshes don't hit Mailgun every time.
   */
  async getTagMetrics(tag: string, start: Date, end: Date): Promise<TagMetrics> {
    if (!this.apiKey) throw new Error('MAILGUN_API_KEY is not set');

    const cacheKey = `${tag}|${start.getTime()}|${end.getTime()}`;
    const hit = this.cache.get(cacheKey);
    if (hit && hit.expires > Date.now()) return hit.value;

    const body = {
      start: formatMailgunDate(start),
      end: formatMailgunDate(end),
      resolution: 'day',
      metrics: METRIC_NAMES,
      filter: {
        AND: [
          {
            attribute: 'tag',
            comparator: '=',
            values: [{ label: tag, value: tag }],
          },
        ],
      },
      include_aggregates: true,
    };

    const response = await fetch(`${normalizeMailgunBaseUrl(this.baseUrl)}/v1/analytics/metrics`, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${Buffer.from(`api:${this.apiKey}`).toString('base64')}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(this.timeoutMs),
    });

    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new Error(`Mailgun Metrics API ${response.status}: ${text.slice(0, 300)}`);
    }

    const value = parseMetricsResponse(await response.json());

    // Keep the cache from growing without bound
    if (this.cache.size > 500) this.cache.clear();
    this.cache.set(cacheKey, { expires: Date.now() + this.cacheTtlMs, value });
    return value;
  }
}
