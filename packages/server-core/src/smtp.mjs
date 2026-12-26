// SMTP submission over implicit TLS only. Credentials and envelope addresses are
// deployment settings, never read from a board request or returned in its JSON.
const encoder = new TextEncoder();
const base64 = (text) => btoa(String.fromCharCode(...encoder.encode(text)));
const mailbox = /^[a-z0-9_+%-]+(?:\.[a-z0-9_+%-]+)*@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i;

function formatMail(from, to, title, message) {
  const subject = Array.from(title).slice(0, 180).join('').match(/.{1,10}/gsu) || [];
  return [
    `From: <${from}>`,
    `To: <${to}>`,
    `Date: ${new Date().toUTCString()}`,
    `Subject: ${subject.map((part) => `=?UTF-8?B?${base64(part)}?=`).join('\r\n ')}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    base64(message.slice(0, 16000)).match(/.{1,76}/g)?.join('\r\n') || '',
    '.',
  ].join('\r\n');
}

async function submit(socket, config, title, message) {
  const reader = socket.readable.getReader();
  const writer = socket.writable.getWriter();
  const decoder = new TextDecoder();
  let buffer = '';
  async function exchange(command, expected) {
    if (command !== null) await writer.write(encoder.encode(command + '\r\n'));
    const lines = [];
    let size = 0;
    while (true) {
      while (!buffer.includes('\r\n')) {
        const { value, done } = await reader.read();
        if (done || (size += value.length) > 16384) throw new Error('Invalid SMTP reply');
        buffer += decoder.decode(value, { stream: true });
      }
      const end = buffer.indexOf('\r\n');
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      if (!/^\d{3}([ -]|$)/.test(line) || !expected.includes(Number(line.slice(0, 3)))) {
        // SMTP servers may echo credentials or message contents in their replies.
        throw new Error('SMTP command rejected');
      }
      lines.push(line.slice(4));
      if (line[3] !== '-') return lines;
    }
  }
  try {
    await exchange(null, [220]);
    const features = await exchange('EHLO agy-family.local', [250]);
    const auth = features.find((line) => /^AUTH[ =]/i.test(line)) || '';
    if (/\bPLAIN\b/i.test(auth)) {
      await exchange(`AUTH PLAIN ${base64(`\0${config.user}\0${config.pass}`)}`, [235]);
    } else if (/\bLOGIN\b/i.test(auth)) {
      await exchange('AUTH LOGIN', [334]);
      await exchange(base64(config.user), [334]);
      await exchange(base64(config.pass), [235]);
    } else {
      throw new Error('Unsupported SMTP authentication');
    }
    await exchange(`MAIL FROM:<${config.from}>`, [250]);
    await exchange(`RCPT TO:<${config.to}>`, [250, 251]);
    await exchange('DATA', [354]);
    await exchange(formatMail(config.from, config.to, title, message), [250]);
    // DATA acceptance is final. A disconnect during QUIT must not trigger a retry.
    writer.write(encoder.encode('QUIT\r\n')).catch(() => {});
  } finally {
    reader.releaseLock();
    writer.releaseLock();
  }
}

export function createSmtpSender(env, connectTls, timeoutMs = 8000) {
  const config = {
    host: env.SMTP_HOST, port: Number(env.SMTP_PORT || 465),
    user: env.SMTP_USER, pass: env.SMTP_PASS, from: env.SMTP_FROM, to: env.SMTP_TO,
  };
  return async (title, message) => {
    const failure = { type: 'smtp', sent: false };
    if (!config.host || !config.user || !config.pass || !mailbox.test(config.from) || !mailbox.test(config.to) ||
        !Number.isInteger(config.port) || config.port < 1 || config.port > 65535) {
      return { ...failure, error: 'Check SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, SMTP_FROM and SMTP_TO.' };
    }
    let socket, timer;
    let expired = false;
    async function deliver() {
      socket = await connectTls(config.host, config.port);
      if (expired) return socket.close();
      await submit(socket, config, title, message);
    }
    try {
      await Promise.race([
        deliver(),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('SMTP timeout')), timeoutMs); }),
      ]);
      return { type: 'smtp', sent: true };
    } catch {
      return { ...failure, error: 'SMTP delivery failed. Check implicit TLS, authentication and addresses.' };
    } finally {
      expired = true;
      clearTimeout(timer);
      if (socket) socket.close().catch(() => {});
    }
  };
}
