// src/scripts/checkMailgunMetrics.ts
//
// Read-only: asks Mailgun's Metrics API for one client's tag and prints the numbers, so you can
// compare them with the Mailgun dashboard (Analytics -> Metrics -> Tag = client-<id>).
//
//   npx ts-node src/scripts/checkMailgunMetrics.ts --client cmlifb1ma0005mrm0mboajhnj --from 2026-11-30T00:00:00Z --to 2026-11-30T23:59:59Z
//
// Uses MAILGUN_API_KEY / MAILGUN_BASE_URL from .env. Makes no database calls and sends no email.
import 'dotenv/config';
import { MailgunMetricsService, normalizeMailgunBaseUrl } from '../infrastructure/services/MailgunMetricsService';

const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
};

async function main() {
  const clientId = arg('client');
  const from = arg('from');
  const to = arg('to');
  if (!clientId || !from || !to) {
    console.error('Usage: --client <clientId> --from <ISO date/time> --to <ISO date/time>');
    process.exit(1);
  }

  const start = new Date(from);
  const end = new Date(to);
  if (isNaN(start.getTime()) || isNaN(end.getTime())) {
    console.error('Invalid --from / --to');
    process.exit(1);
  }

  const tag = `client-${clientId}`;
  console.log(`Tag:    ${tag}\nRange:  ${start.toISOString()} -> ${end.toISOString()}  (UTC)\nRegion: ${normalizeMailgunBaseUrl(process.env.MAILGUN_BASE_URL)}\n`);

  const m = await new MailgunMetricsService().getTagMetrics(tag, start, end);
  console.table({
    'accepted (= CRM "Sent")': m.accepted,
    delivered: m.delivered,
    'opened (all events)': m.opened,
    'opened (unique)': m.uniqueOpened,
    'clicked (all events)': m.clicked,
    'clicked (unique)': m.uniqueClicked,
    'failed - permanent': m.permanentFailed,
    'failed - temporary': m.temporaryFailed,
    'failed (all)': m.failed,
    complained: m.complained,
    unsubscribed: m.unsubscribed,
  });
  const pct = (n: number, d: number) => (d > 0 ? `${((n / d) * 100).toFixed(2)}%` : '0%');
  console.log(`delivery rate ${pct(m.delivered, m.accepted)} | open rate ${pct(m.uniqueOpened, m.delivered)} | click rate ${pct(m.uniqueClicked, m.delivered)}`);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
