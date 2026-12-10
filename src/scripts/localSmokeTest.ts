// src/scripts/localSmokeTest.ts
//
// End-to-end check of the webhook + overview changes against YOUR LOCAL server and database.
//
//   1. apply the migration to your local DB   (npx prisma migrate deploy)
//   2. start the server                       (npm run dev)
//   3. npx ts-node src/scripts/localSmokeTest.ts [--client <clientId>] [--url http://localhost:3000]
//
// It posts correctly SIGNED webhooks (using MAILGUN_WEBHOOK_SIGNING_KEY), checks what landed in the
// database, checks the local overview numbers, then deletes every row it created (ids start with "smoke-").
// Nothing here talks to Mailgun.
import 'dotenv/config';
import crypto from 'crypto';
import prisma from '../infrastructure/database/prisma';
import { EmailEventRepository } from '../infrastructure/repositories/EmailEventRepository';

process.env.ANALYTICS_SOURCE = 'local'; // force the local path in this script
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { MailgunAnalyticsService } = require('../infrastructure/services/MailgunAnalyticsService');

const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
};

const baseUrl = (arg('url') || `http://localhost:${process.env.PORT || 3000}`).replace(/\/$/, '');
const signingKey = process.env.MAILGUN_WEBHOOK_SIGNING_KEY || '';
const runId = Date.now().toString(36);
const email = (name: string) => `${name}-${runId}@smoke.test`;

let failures = 0;
function check(name: string, ok: boolean, detail?: unknown) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `  -> ${JSON.stringify(detail)}`}`);
  if (!ok) failures++;
}

function signed(eventData: Record<string, unknown>, validSignature = true) {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const token = crypto.randomBytes(16).toString('hex');
  const signature = validSignature
    ? crypto.createHmac('sha256', signingKey).update(timestamp + token).digest('hex')
    : 'f'.repeat(64);
  return { signature: { timestamp, token, signature }, 'event-data': eventData };
}

async function post(clientId: string, eventData: Record<string, unknown>, opts: { tags?: string[]; validSignature?: boolean } = {}) {
  const body = signed(
    {
      timestamp: Date.now() / 1000,
      tags: opts.tags ?? [`client-${clientId}`],
      ...eventData,
    },
    opts.validSignature ?? true
  );
  const res = await fetch(`${baseUrl}/webhooks/mailgun`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const json: any = await res.json().catch(() => ({}));
  return { status: res.status, message: json.message as string | undefined };
}

const rows = (clientId: string, where: Record<string, unknown> = {}) =>
  prisma.emailEvent.count({ where: { clientId, mailgunId: { startsWith: 'smoke-' }, ...where } });

async function main() {
  if (!signingKey) {
    console.error('MAILGUN_WEBHOOK_SIGNING_KEY is not set in .env - the server would reject every webhook.');
    process.exit(1);
  }

  const client = arg('client')
    ? await prisma.client.findUnique({ where: { id: arg('client')! } })
    : await prisma.client.findFirst();
  if (!client) {
    console.error('No client found in the local database (pass --client <id>).');
    process.exit(1);
  }
  const clientId = client.id;
  console.log(`Using local client ${clientId} (${client.name}) against ${baseUrl}\n`);

  const windowStart = new Date(Date.now() - 2000);
  const a = email('a');
  const b = email('b');
  const c = email('c');

  try {
    // ---- the SENT side (written by the app at send time): shared batch id, distinct recipients
    const repo = new EmailEventRepository();
    const sentRows = [a, b, c].map((contactEmail) => ({
      clientId,
      contactEmail,
      eventType: 'SENT' as const,
      mailgunId: `smoke-batch-${runId}`,
    }));
    await repo.createMany(sentRows);
    await repo.createMany(sentRows); // retry of the same batch must not duplicate or throw
    check('SENT batch (one message id, 3 recipients) stored once, retry is harmless', (await rows(clientId, { eventType: 'SENT' })) === 3);

    // ---- webhook basics
    let r = await post(clientId, { event: 'delivered', id: `smoke-del-a-${runId}`, recipient: a });
    check('delivered event accepted and stored', r.status === 200 && r.message === 'Event processed successfully', r);

    r = await post(clientId, { event: 'delivered', id: `smoke-del-a-${runId}`, recipient: a });
    check('same event sent again is a duplicate', r.status === 200 && r.message === 'Duplicate event ignored', r);

    // ---- the race that used to double-insert: 8 identical events at the same instant
    const race = await Promise.all(
      Array.from({ length: 8 }, () => post(clientId, { event: 'delivered', id: `smoke-del-b-${runId}`, recipient: b }))
    );
    check('8 simultaneous identical events all answered 200', race.every((x) => x.status === 200), race.map((x) => x.status));
    check('...but only ONE row stored (unique index works)', (await rows(clientId, { mailgunId: `smoke-del-b-${runId}` })) === 1);

    // ---- opens: 3 opens by the same person = 3 events, 1 unique recipient
    for (let i = 1; i <= 3; i++) {
      await post(clientId, { event: 'opened', id: `smoke-open-${i}-${runId}`, recipient: a });
    }
    check('3 open events stored', (await rows(clientId, { eventType: 'OPENED' })) === 3);

    // ---- failures
    r = await post(clientId, { event: 'failed', severity: 'temporary', id: `smoke-tmp-${runId}`, recipient: c });
    check('temporary failure is ignored (Mailgun will retry)', r.status === 200 && /Temporary failure ignored/.test(r.message || ''), r);
    check('...nothing stored for it', (await rows(clientId, { mailgunId: `smoke-tmp-${runId}` })) === 0);
    check('...and the address was NOT suppressed', (await prisma.suppressionList.count({ where: { clientId, email: c } })) === 0);

    r = await post(clientId, { event: 'failed', severity: 'permanent', id: `smoke-perm-${runId}`, recipient: c, 'delivery-status': { message: 'no such user' } });
    check('permanent failure stored', r.status === 200 && (await rows(clientId, { eventType: 'FAILED' })) === 1, r);
    check('...and the address was suppressed', (await prisma.suppressionList.count({ where: { clientId, email: c, type: 'BOUNCE' } })) === 1);

    // ---- rejected / ignored requests
    r = await post(clientId, { event: 'delivered', id: `smoke-badsig-${runId}`, recipient: a }, { validSignature: false });
    check('bad signature is rejected with 401', r.status === 401, r);
    r = await post(clientId, { event: 'delivered', id: `smoke-notmine-${runId}`, recipient: a }, { tags: [] });
    check('event with no client tag is ignored with 200', r.status === 200 && /no client ID/.test(r.message || ''), r);

    // ---- what the (local) overview reports for just this run's window
    const svc = new MailgunAnalyticsService();
    const o = await svc.getClientAnalyticsOverview(clientId, windowStart, new Date(Date.now() + 60_000));
    console.log('\nLocal overview for this run:', JSON.stringify(o));
    check('overview: sent = 3', o.totalSent === 3, o.totalSent);
    check('overview: delivered = 2, deliveryRate = 66.67', o.totalDelivered === 2 && o.deliveryRate === 66.67, [o.totalDelivered, o.deliveryRate]);
    check('overview: opened = 1 unique recipient (3 open events), openRate = 50', o.totalOpened === 1 && o.totalOpenEvents === 3 && o.openRate === 50, [o.totalOpened, o.totalOpenEvents, o.openRate]);
    check('overview: bounced = 1', o.totalBounced === 1, o.totalBounced);
    check('overview: source = local', o.source === 'local', o.source);
  } finally {
    const del = await prisma.emailEvent.deleteMany({ where: { clientId, mailgunId: { startsWith: 'smoke-' } } });
    const sup = await prisma.suppressionList.deleteMany({ where: { clientId, email: { endsWith: `-${runId}@smoke.test` } } });
    console.log(`\nCleaned up ${del.count} test events and ${sup.count} suppression rows.`);
  }

  console.log(failures === 0 ? '\nALL SMOKE CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
  process.exitCode = failures === 0 ? 0 : 1;
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
    process.exit();
  });
