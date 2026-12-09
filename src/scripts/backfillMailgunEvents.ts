// src/scripts/backfillMailgunEvents.ts
//
// Re-imports events that the webhook missed, straight from Mailgun's Events API.
//
//   npm run backfill:mailgun -- --client <clientId> --from 2026-11-30 --to 2026-12-01 [--domain mg.example.com] [--dry-run]
//
// Events are replayed through the same code path as the webhook (MailgunWebhookService.processEvent),
// so attribution, event mapping, suppression updates and campaign counters all behave identically.
// Events that are already stored are skipped, so the script is safe to re-run.
//
// Note: Mailgun only keeps events for a limited time (depends on plan), so run this soon after an incident.
import 'dotenv/config';
import prisma from '../infrastructure/database/prisma';
import { normalizeMailgunBaseUrl } from '../infrastructure/services/MailgunMetricsService';
import { MailgunWebhookService } from '../infrastructure/services/MailgunWebhookService';

const TRACKED_EVENTS = ['delivered', 'opened', 'clicked', 'failed', 'complained', 'unsubscribed'];

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main() {
  const clientId = arg('client');
  const from = arg('from');
  const to = arg('to');
  const dryRun = process.argv.includes('--dry-run');

  if (!clientId || !from || !to) {
    console.error('Usage: backfill:mailgun -- --client <clientId> --from <date> --to <date> [--domain <domain>] [--dry-run]');
    process.exit(1);
  }

  const begin = new Date(from);
  const end = new Date(to);
  if (isNaN(begin.getTime()) || isNaN(end.getTime()) || begin >= end) {
    console.error('Invalid --from/--to (use ISO dates, from must be before to)');
    process.exit(1);
  }

  const apiKey = process.env.MAILGUN_API_KEY;
  if (!apiKey) {
    console.error('MAILGUN_API_KEY is not set');
    process.exit(1);
  }

  const client = await prisma.client.findUnique({ where: { id: clientId }, select: { id: true, mailgunDomain: true } });
  if (!client) {
    console.error(`Client ${clientId} not found`);
    process.exit(1);
  }

  const domain = arg('domain') || client.mailgunDomain || process.env.MAILGUN_DOMAIN;
  if (!domain) {
    console.error('No Mailgun domain (pass --domain, set client.mailgunDomain or MAILGUN_DOMAIN)');
    process.exit(1);
  }

  const baseUrl = normalizeMailgunBaseUrl(process.env.MAILGUN_BASE_URL);
  const auth = `Basic ${Buffer.from(`api:${apiKey}`).toString('base64')}`;
  const tag = `client-${clientId}`;

  const params = new URLSearchParams({
    begin: String(Math.floor(begin.getTime() / 1000)),
    end: String(Math.floor(end.getTime() / 1000)),
    ascending: 'yes',
    limit: '300',
    tags: tag,
    event: TRACKED_EVENTS.join(' OR '),
  });

  console.log(`Backfilling ${tag} on ${domain} from ${begin.toISOString()} to ${end.toISOString()}${dryRun ? ' (dry run)' : ''}`);

  const webhookService = new MailgunWebhookService();
  const outcomes: Record<string, number> = {};
  const bump = (key: string) => (outcomes[key] = (outcomes[key] ?? 0) + 1);

  let url: string | undefined = `${baseUrl}/v3/${domain}/events?${params.toString()}`;
  let pages = 0;

  while (url) {
    const response: Response = await fetch(url, { headers: { Authorization: auth }, signal: AbortSignal.timeout(30_000) });
    if (!response.ok) {
      throw new Error(`Mailgun Events API ${response.status}: ${(await response.text()).slice(0, 300)}`);
    }

    const json: any = await response.json();
    const items: any[] = json.items ?? [];
    if (items.length === 0) break;
    pages++;

    for (const item of items) {
      if (dryRun) {
        bump(`would process ${item.event}`);
        continue;
      }
      try {
        const result = await webhookService.processEvent(item, { checkExisting: true });
        bump(result.message);
      } catch (error) {
        bump('ERROR');
        console.error(`Failed to process ${item.event} ${item.id}:`, error instanceof Error ? error.message : error);
      }
    }

    console.log(`page ${pages}: ${items.length} events`);
    url = json.paging?.next;
  }

  console.log('Done.', JSON.stringify(outcomes, null, 2));
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
    process.exit();
  });
