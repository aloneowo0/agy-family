import assert from 'node:assert/strict';
import test from 'node:test';
import { createSmtpSender } from '../packages/server-core/src/smtp.mjs';
import { sendDedupedAlert } from '../packages/server-core/src/webhooks.mjs';

const env = {
  SMTP_HOST: 'mail.example.test', SMTP_USER: 'mailer', SMTP_PASS: 'private-pass',
  SMTP_FROM: 'alerts@example.test', SMTP_TO: 'owner@example.test',
};
const b64 = (text) => Buffer.from(text).toString('base64');
const plain = `AUTH PLAIN ${b64(`\0${env.SMTP_USER}\0${env.SMTP_PASS}`)}`;
const ehlo = (auth) => ['250-mail.example.test\r', '\n250-AU', `TH ${auth}\r\n250 SIZE 65536\r\n`];

// One reply per write; arrays split a reply across stream chunks.
function fakeSocket(...replies) {
  let input;
  const writes = [];
  return {
    writes, closed: false,
    readable: new ReadableStream({
      start(controller) {
        input = controller;
        input.enqueue(Buffer.from('220 ready\r\n'));
      },
    }),
    writable: new WritableStream({
      write(bytes) {
        writes.push(Buffer.from(bytes).toString());
        const reply = replies.shift();
        if (reply) {
          for (const chunk of Array.isArray(reply) ? reply : [reply + '\r\n']) input.enqueue(Buffer.from(chunk));
        }
      },
    }),
    async close() { this.closed = true; input.close(); },
  };
}

for (const [auth, commands, challenges] of [
  ['PLAIN LOGIN', [plain], []],
  ['LOGIN', ['AUTH LOGIN', b64(env.SMTP_USER), b64(env.SMTP_PASS)], ['334 VXNlcm5hbWU6', '334 UGFzc3dvcmQ6']],
]) {
  test(`SMTP ${commands[0].split(' ')[1]} handles fragmented multiline EHLO and Unicode MIME`, async (t) => {
    const socket = fakeSocket(ehlo(auth), ...challenges, '235 authenticated', '250 ok', '250 ok', '354 go', '250 queued');
    const connect = t.mock.fn(() => socket);
    const title = '配额提醒 — Résumé 已更新';
    const message = '剩余 10%\n.\nCafé '.repeat(8);
    assert.deepEqual(await createSmtpSender(env, connect)(title, message), { type: 'smtp', sent: true });
    assert.deepEqual(connect.mock.calls[0].arguments, [env.SMTP_HOST, 465]);
    assert.equal(socket.closed, true);
    assert.deepEqual(socket.writes.slice(0, -2), [
      'EHLO agy-family.local', ...commands, `MAIL FROM:<${env.SMTP_FROM}>`, `RCPT TO:<${env.SMTP_TO}>`, 'DATA',
    ].map((line) => line + '\r\n'));
    assert.equal(socket.writes.at(-1), 'QUIT\r\n');
    const [headers, body] = socket.writes.at(-2).split('\r\n\r\n');
    assert.match(headers, /MIME-Version: 1\.0\r\nContent-Type: text\/plain; charset=UTF-8\r\nContent-Transfer-Encoding: base64/);
    const subject = headers.replaceAll('\r\n ', ' ').match(/^Subject: (.+)$/m)[1];
    const words = subject.split(' ').map((word) => word.match(/^=\?UTF-8\?B\?(.+)\?=$/)[1]);
    assert.equal(words.map((word) => Buffer.from(word, 'base64').toString()).join(''), title);
    assert.equal(body, b64(message).match(/.{1,76}/g).join('\r\n') + '\r\n.\r\n');
  });
}

test('SMTP auth rejection hides echoed credentials and stops before MAIL', async () => {
  const socket = fakeSocket(ehlo('PLAIN'), `535 rejected ${env.SMTP_USER} ${env.SMTP_PASS} ${plain}`);
  const result = await createSmtpSender(env, () => socket)('Title', 'Body');
  assert.deepEqual(socket.writes, ['EHLO agy-family.local\r\n', plain + '\r\n']);
  assert.equal(result.sent, false);
  assert.match(result.error, /SMTP delivery failed/);
  for (const secret of ['535', env.SMTP_USER, env.SMTP_PASS, plain.split(' ')[2]]) {
    assert.ok(!JSON.stringify(result).includes(secret));
  }
  assert.equal(socket.closed, true);
});

test('SMTP timeout covers connecting and closes a late socket without writing', async () => {
  const pending = Promise.withResolvers();
  const socket = fakeSocket();
  const result = await createSmtpSender(env, () => pending.promise, 10)('Title', 'Body');
  assert.equal(result.sent, false);
  pending.resolve(socket);
  await pending.promise;
  assert.equal(socket.closed, true);
  assert.deepEqual(socket.writes, []);
});

test('SMTP timeout closes a socket stalled on EHLO', async () => {
  const socket = fakeSocket();
  const result = await createSmtpSender(env, () => socket, 10)('Title', 'Body');
  assert.equal(result.sent, false);
  assert.deepEqual(socket.writes, ['EHLO agy-family.local\r\n']);
  assert.equal(socket.closed, true);
});

test('SMTP rejects envelope address injection before connecting', async (t) => {
  const connect = t.mock.fn();
  for (const field of ['SMTP_FROM', 'SMTP_TO']) {
    const send = createSmtpSender({ ...env, [field]: 'a@example.test\r\nBcc: b@example.test' }, connect);
    assert.equal((await send('Title', 'Body')).sent, false);
  }
  assert.equal(connect.mock.callCount(), 0);
});

test('SMTP never falls back to a stale webhook and dedupes successful retries without a URL', async (t) => {
  const keys = new Set();
  const db = { get: (_, [key]) => keys.has(key), run: (_, [key]) => keys.add(key) };
  const fetchFn = t.mock.fn();
  const settings = { webhookType: 'smtp', webhookUrl: 'https://example.test/stale' };
  const send = () => sendDedupedAlert({ db, settings, fetchFn, alertKey: 'quota:1', kind: 'quota', title: 'Low', message: '10%' });
  const missing = await send();
  assert.equal(missing.type, 'smtp');
  assert.equal(missing.logged, false);
  settings.smtpSend = async () => ({ type: 'smtp', sent: false, error: 'rejected' });
  assert.deepEqual(await send(), { type: 'smtp', sent: false, error: 'rejected', logged: false, deduped: false });
  settings.webhookUrl = '';
  settings.smtpSend = t.mock.fn(async () => ({ type: 'smtp', sent: true }));
  assert.deepEqual(await send(), { type: 'smtp', sent: true, logged: true, deduped: false });
  assert.deepEqual(await send(), { sent: false, deduped: true });
  assert.deepEqual(settings.smtpSend.mock.calls.map((call) => call.arguments), [['Low', '10%']]);
  assert.equal(fetchFn.mock.callCount(), 0);
});
