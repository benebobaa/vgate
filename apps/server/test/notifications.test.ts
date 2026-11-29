/** Notification rules, the SSRF guard, and signed, retried delivery. */
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll as after, beforeAll as before, describe, test } from 'bun:test';
import { MAX_ATTEMPTS, postGuarded, renderMessage, slackEscape, type NotificationPayload } from '../src/notify.ts';
import { assertSafeTarget, isPrivateAddress, UnsafeTargetError } from '../src/ssrf.ts';
import { assertStatus, doc, enrollRunner, push, world, type Runner, type World } from './helpers.ts';

describe('SSRF guard', () => {
  test('private, loopback, link-local, unique-local and multicast addresses are refused', () => {
    for (const ip of [
      '127.0.0.1',
      '127.1.2.3',
      '10.0.0.1',
      '10.255.255.255',
      '172.16.0.1',
      '172.31.255.1',
      '192.168.1.1',
      '169.254.169.254',
      '100.64.0.1',
      '0.0.0.0',
      '224.0.0.1',
      '255.255.255.255',
      '::1',
      '::',
      'fe80::1',
      'fc00::1',
      'fd12:3456::1',
      'ff02::1',
      '::ffff:127.0.0.1',
      '::ffff:169.254.169.254',
      '64:ff9b::7f00:1',
      'not an ip',
    ])
      assert.equal(isPrivateAddress(ip), true, ip);
    for (const ip of ['93.184.216.34', '1.1.1.1', '8.8.8.8', '2606:4700:4700::1111', '172.32.0.1', '11.0.0.1'])
      assert.equal(isPrivateAddress(ip), false, ip);
  });

  test('targets: scheme, credentials, and names that resolve privately', async () => {
    for (const url of [
      'https://127.0.0.1/hook',
      'https://169.254.169.254/latest/meta-data',
      'https://10.1.2.3/',
      'https://[::1]/',
      'https://[::ffff:7f00:1]/',
      'https://localhost/hook',
      'http://example.com/hook',
      'ftp://example.com/',
      'https://user:secret@example.com/',
      'not a url',
    ])
      await assert.rejects(assertSafeTarget(url, false), UnsafeTargetError, url);
    // Allowed private: loopback http is fine.
    assert.equal((await assertSafeTarget('http://127.0.0.1:9/x', true)).hostname, '127.0.0.1');
    await assert.rejects(assertSafeTarget('ftp://127.0.0.1/', true), UnsafeTargetError);
  });

  test('delivery re-checks the target at connection time', async () => {
    await assert.rejects(postGuarded('https://localhost:1/hook', '{}', {}, false), UnsafeTargetError);
    await assert.rejects(postGuarded('https://127.0.0.1:1/hook', '{}', {}, false), UnsafeTargetError);
  });
});

describe('rules', () => {
  let w: World;
  before(async () => {
    w = await world();
  });
  after(() => w.server.stop());

  test('creation validates targets (400) and never returns secrets again', async () => {
    for (const target of [
      'https://127.0.0.1/hook',
      'https://169.254.169.254/latest/meta-data/',
      'https://10.0.0.5/hook',
      'https://[::1]/hook',
      'https://localhost/hook',
      'http://hooks.example.test/x',
    ]) {
      const reply = await w.admin.post('/projects/shop/notifications', {
        channel: 'webhook',
        target,
        events: ['run.failed'],
      });
      assertStatus(reply, 400);
      assert.equal(reply.body.error, 'bad_request');
    }
    assertStatus(
      await w.admin.post('/projects/shop/notifications', {
        channel: 'slack',
        target: 'https://127.0.0.1/services/x',
        events: ['run.failed'],
      }),
      400,
    );
    assertStatus(
      await w.admin.post('/projects/shop/notifications', {
        channel: 'email',
        target: 'not-an-email',
        events: ['run.failed'],
      }),
      400,
    );
    assertStatus(
      await w.admin.post('/projects/shop/notifications', { channel: 'email', target: 'qa@example.test', events: [] }),
      400,
    );
    assertStatus(
      await w.admin.post('/projects/shop/notifications', {
        channel: 'email',
        target: 'qa@example.test',
        events: ['run.exploded'],
      }),
      400,
    );
    const email = await w.admin.post('/projects/shop/notifications', {
      channel: 'email',
      target: 'qa@example.test',
      events: ['run.failed', 'approval.recorded'],
      locale: 'id',
      filter: { stage: 'uat' },
    });
    assertStatus(email, 201);
    assert.equal(email.body.hasSecret, false);
    assert.equal(email.body.locale, 'id');
    assert.deepEqual(email.body.filter, { stage: 'uat' });
    const list = await w.admin.get('/projects/shop/notifications');
    assert.equal(list.body.items.length, 1);
    assert.ok(!('secret' in list.body.items[0]));
  });
});

interface Received {
  path: string;
  headers: IncomingMessage['headers'];
  body: string;
}

describe('delivery', () => {
  let w: World;
  let runner: Runner;
  let receiver: Server;
  let base = '';
  const received: Received[] = [];
  let failNext = 0;

  before(async () => {
    w = await world({ VGATE_ALLOW_PRIVATE_WEBHOOKS: '1' });
    runner = await enrollRunner(w);
    receiver = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        received.push({ path: req.url ?? '', headers: req.headers, body });
        if (failNext > 0) {
          failNext--;
          res.writeHead(500).end();
        } else res.writeHead(200).end('ok');
      });
    });
    await new Promise<void>((resolve) => receiver.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}`;
  });
  after(async () => {
    receiver.close();
    await w.server.stop();
  });

  const deliver = () => w.server.deps.notifier.deliverDue();

  test('a failed run is delivered to a signed webhook and to Slack, in the rule locale, with a link', async () => {
    const hook = await w.admin.post('/projects/shop/notifications', {
      channel: 'webhook',
      target: `${base}/hook`,
      events: ['run.failed', 'approval.recorded'],
      filter: { stage: 'pr' },
    });
    assertStatus(hook, 201);
    assert.equal(hook.body.hasSecret, true);
    assert.match(hook.body.secret, /^whsec_/);
    const secret = hook.body.secret as string;
    const slack = await w.admin.post('/projects/shop/notifications', {
      channel: 'slack',
      target: `${base}/slack/T000/B000/XXXXsecret`,
      events: ['run.failed'],
      locale: 'id',
    });
    assertStatus(slack, 201);
    assert.equal(slack.body.target.includes('XXXXsecret'), false, 'a Slack URL is a credential and is not shown again');
    received.length = 0;

    const { runId } = await push(w, runner, [doc('verdict.json', { schema: 'vgate.verdict/1', verdict: 'fail' })], {
      outcome: 'failed',
      verdict: 'fail',
      stage: 'pr',
      title: 'gate <!channel> <https://evil.example.test|click>',
    });
    assert.equal(await deliver(), 2);
    const webhook = received.find((r) => r.path === '/hook')!;
    assert.ok(webhook);
    const expected = `sha256=${createHmac('sha256', secret).update(webhook.body).digest('hex')}`;
    assert.equal(webhook.headers['x-vgate-signature'], expected);
    assert.equal(webhook.headers['x-vgate-event'], 'run.failed');
    const payload = JSON.parse(webhook.body);
    assert.equal(payload.event, 'run.failed');
    assert.equal(payload.run.id, runId);
    assert.equal(payload.url, `http://vgate.test/projects/shop/runs/${runId}`);
    const slackMessage = received.find((r) => r.path.startsWith('/slack'))!;
    const text = JSON.parse(slackMessage.body).text as string;
    assert.match(text, /GAGAL/);
    assert.ok(text.includes('&lt;!channel&gt; &lt;https://evil.example.test|click&gt;'), 'Slack markup is escaped');
    assert.ok(!text.includes('<!channel>'));
    assert.ok(text.includes(`http://vgate.test/projects/shop/runs/${runId}`));
    assert.equal(slackMessage.headers['x-vgate-signature'], undefined);

    // Filters: a failed run on another stage goes to Slack (no filter) but not the pr-only webhook.
    received.length = 0;
    await push(w, runner, [], { outcome: 'failed', verdict: 'fail', stage: 'sit' });
    assert.equal(await deliver(), 1);
    assert.ok(received[0].path.startsWith('/slack'));
    // A passing run matches neither rule.
    received.length = 0;
    await push(w, runner, [], { outcome: 'passed', verdict: 'pass', stage: 'pr' });
    assert.equal(await deliver(), 0);

    // Sign-off goes to the webhook.
    received.length = 0;
    assertStatus(
      await w.admin.post(`/runs/${runId}/approvals`, { decision: 'reject', comment: 'Not on my watch' }),
      201,
    );
    assert.equal(await deliver(), 1);
    const signoff = JSON.parse(received[0].body);
    assert.equal(signoff.event, 'approval.recorded');
    assert.equal(signoff.approval.decision, 'reject');
    assert.equal(signoff.approval.comment, 'Not on my watch');
  });

  test('a failing target is retried with backoff, then given up after the last attempt', async () => {
    await w.server.sql.query('DELETE FROM notification_rules');
    const hook = await w.admin.post('/projects/shop/notifications', {
      channel: 'webhook',
      target: `${base}/flaky`,
      events: ['run.attention'],
    });
    assertStatus(hook, 201);
    failNext = 1;
    await push(w, runner, [], { outcome: 'attention', verdict: 'needs-approval' });
    assert.equal(await deliver(), 1);
    let row = (await w.server.sql.query(`SELECT * FROM notification_outbox ORDER BY id DESC LIMIT 1`)).rows[0];
    assert.equal(row.status, 'pending');
    assert.equal(row.attempts, 1);
    assert.match(row.last_error, /500/);
    const wait = (row.next_attempt_at.getTime() - Date.now()) / 1000;
    assert.ok(wait > 20 && wait <= 31, `backoff ${wait}s`);
    assert.equal(await deliver(), 0, 'not due yet');
    await w.server.sql.query('UPDATE notification_outbox SET next_attempt_at = now() WHERE id = $1', [row.id]);
    assert.equal(await deliver(), 1);
    row = (await w.server.sql.query('SELECT * FROM notification_outbox WHERE id = $1', [row.id])).rows[0];
    assert.equal(row.status, 'delivered');

    // Always failing: gives up after MAX_ATTEMPTS.
    failNext = 100;
    await push(w, runner, [], { outcome: 'attention', verdict: 'needs-approval' });
    const id = (await w.server.sql.query('SELECT max(id) AS id FROM notification_outbox')).rows[0].id;
    for (let i = 0; i < MAX_ATTEMPTS + 2; i++) {
      await w.server.sql.query(
        `UPDATE notification_outbox SET next_attempt_at = now() WHERE id = $1 AND status = 'pending'`,
        [id],
      );
      await deliver();
    }
    row = (await w.server.sql.query('SELECT * FROM notification_outbox WHERE id = $1', [id])).rows[0];
    assert.equal(row.status, 'failed');
    assert.equal(row.attempts, MAX_ATTEMPTS);
    failNext = 0;
  });

  test('email without SMTP is skipped with a note, not retried forever', async () => {
    await w.server.sql.query('DELETE FROM notification_rules');
    assertStatus(
      await w.admin.post('/projects/shop/notifications', {
        channel: 'email',
        target: 'qa@example.test',
        events: ['run.passed'],
      }),
      201,
    );
    await push(w, runner, [], { outcome: 'passed', verdict: 'pass' });
    assert.equal(await deliver(), 1);
    const row = (await w.server.sql.query('SELECT * FROM notification_outbox ORDER BY id DESC LIMIT 1')).rows[0];
    assert.equal(row.status, 'delivered');
    assert.match(row.last_error, /SMTP/);
  });

  test('messages in English and Indonesian', () => {
    const payload: NotificationPayload = {
      event: 'run.attention',
      project: { slug: 'shop', name: 'Example Shop' },
      run: {
        id: 'r1',
        title: 'gate example-orders/local',
        outcome: 'attention',
        verdict: 'needs-approval',
        kind: 'gate',
        stage: 'uat',
        service: 'example-orders',
        commit: 'a1b2c3d4e5',
        branch: 'main',
        summary: 'needs a person',
        manual: false,
      },
      url: 'https://vgate.example.test/projects/shop/runs/r1',
      at: '2026-11-28T10:00:00.000Z',
    };
    assert.match(
      renderMessage(payload, 'en').text,
      /NEEDS ATTENTION[\s\S]*example-orders · uat · a1b2c3d[\s\S]*https:\/\/vgate/,
    );
    assert.match(renderMessage(payload, 'id').subject, /PERLU PERHATIAN/);
    const approval = {
      ...payload,
      event: 'approval.recorded' as const,
      approval: { decision: 'approve' as const, comment: null, user: 'Sari', role: 'stakeholder' },
    };
    assert.match(renderMessage(approval, 'id').subject, /disetujui oleh Sari/);
    assert.match(renderMessage(approval, 'en').subject, /approved by Sari/);
    assert.equal(slackEscape('<!here> a & b <x|y>'), '&lt;!here&gt; a &amp; b &lt;x|y&gt;');
  });
});

describe('email over SMTP (nodemailer on Bun)', () => {
  test('a rule with an email target is delivered through the configured SMTP server', async () => {
    const received: { from: string; to: string[]; data: string }[] = [];
    const { createServer: createTcpServer } = await import('node:net');
    const smtp = createTcpServer((socket) => {
      let mail = { from: '', to: [] as string[], data: '' };
      let inData = false;
      let buffer = '';
      socket.write('220 smtp.example.test ESMTP\r\n');
      socket.on('data', (chunk) => {
        buffer += chunk.toString();
        let i: number;
        while ((i = buffer.indexOf('\r\n')) >= 0) {
          const line = buffer.slice(0, i);
          buffer = buffer.slice(i + 2);
          if (inData) {
            if (line === '.') {
              inData = false;
              received.push(mail);
              mail = { from: '', to: [], data: '' };
              socket.write('250 queued\r\n');
            } else mail.data += `${line}\n`;
            continue;
          }
          const verb = line.slice(0, 4).toUpperCase();
          if (verb === 'EHLO' || verb === 'HELO') socket.write('250 smtp.example.test\r\n');
          else if (verb === 'MAIL') ((mail.from = line), socket.write('250 ok\r\n'));
          else if (verb === 'RCPT') (mail.to.push(line), socket.write('250 ok\r\n'));
          else if (verb === 'DATA') ((inData = true), socket.write('354 go ahead\r\n'));
          else if (verb === 'QUIT') socket.end('221 bye\r\n');
          else socket.write('250 ok\r\n');
        }
      });
    });
    await new Promise<void>((resolve) => smtp.listen(0, '127.0.0.1', resolve));
    const port = (smtp.address() as AddressInfo).port;
    const w = await world({
      VGATE_SMTP_URL: `smtp://127.0.0.1:${port}`,
      VGATE_SMTP_FROM: 'vgate <vgate@example.test>',
    });
    try {
      const runner = await enrollRunner(w);
      assertStatus(
        await w.admin.post('/projects/shop/notifications', {
          channel: 'email',
          target: 'qa@example.test',
          events: ['run.failed'],
          locale: 'id',
        }),
        201,
      );
      const { runId } = await push(w, runner, [], { outcome: 'failed', verdict: 'fail' });
      assert.equal(await w.server.deps.notifier.deliverDue(), 1);
      assert.equal(received.length, 1);
      assert.match(received[0].from, /vgate@example\.test/);
      assert.match(received[0].to[0], /qa@example\.test/);
      assert.match(received[0].data, /GAGAL/);
      // Quoted-printable soft line breaks folded back.
      assert.ok(received[0].data.replace(/=\n/g, '').includes(`http://vgate.test/projects/shop/runs/${runId}`));
      const row = (await w.server.sql.query('SELECT status, last_error FROM notification_outbox')).rows[0];
      assert.deepEqual(row, { status: 'delivered', last_error: null });
    } finally {
      smtp.close();
      await w.server.stop();
    }
  });
});
