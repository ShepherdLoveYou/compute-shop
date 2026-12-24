// Dedicated transactional mail sender for 算力小铺 (compute-shop).
// Speaks a minimal Bearer-authenticated HTTPS JSON protocol to the OCI SMTP bridge,
// and delivers via Cloudflare Email Sending (`send_email` binding).
// Isolated from crisis-lab's clp-mail-relay: separate script, separate secret, fixed sender.

const DEFAULT_FROM_ADDRESS = 'verify@alphacrisis.com';
const DEFAULT_FROM_NAME = '算力小铺';
const MAX_BODY = 256 * 1024;
const ADDRESS_RE = /^[^\s@,;<>"'()\\]+@[^\s@,;<>"'()\\]+\.[^\s@,;<>"'()\\]+$/;
const CRLF_RE = /[\r\n]/;

function json(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function htmlToText(html) {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|h\d|li)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method !== 'POST' || url.pathname !== '/send') {
      return json(404, { error: 'not_found' });
    }
    const auth = request.headers.get('authorization') || '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    if (!env.BRIDGE_TOKEN || !safeEqual(token, env.BRIDGE_TOKEN)) {
      return json(401, { error: 'unauthorized' });
    }

    const declared = Number(request.headers.get('content-length') || '0');
    if (declared > MAX_BODY) return json(413, { error: 'too_large' });

    let p;
    try {
      p = await request.json();
    } catch {
      return json(400, { error: 'invalid_json' });
    }
    if (!p || typeof p !== 'object') return json(422, { error: 'rejected' });

    const { to, subject, html, text } = p;
    if (typeof to !== 'string' || to.length > 254 || !ADDRESS_RE.test(to)) {
      return json(422, { error: 'invalid_recipient' });
    }
    if (typeof subject !== 'string' || subject.length < 1 || subject.length > 998 || CRLF_RE.test(subject)) {
      return json(422, { error: 'invalid_subject' });
    }
    const htmlBody = typeof html === 'string' ? html : '';
    const textBody = typeof text === 'string' && text !== '' ? text : htmlToText(htmlBody);
    if (!htmlBody && !textBody) return json(422, { error: 'empty_body' });
    if ((htmlBody + textBody).length > MAX_BODY) return json(413, { error: 'too_large' });

    const fromAddress = String(env.MAIL_FROM_ADDRESS || DEFAULT_FROM_ADDRESS).trim();
    const fromName = String(env.MAIL_FROM_NAME || DEFAULT_FROM_NAME).trim();
    const replyTo = String(env.MAIL_REPLY_TO || fromAddress).trim();
    if (!ADDRESS_RE.test(fromAddress) || !ADDRESS_RE.test(replyTo) || CRLF_RE.test(fromName) || !env.EMAIL) {
      console.log(JSON.stringify({ event: 'configuration_error' }));
      return json(500, { error: 'configuration_error' });
    }

    const message = {
      from: { email: fromAddress, name: fromName },
      to,
      replyTo,
      subject,
      text: textBody || htmlToText(htmlBody),
    };
    if (htmlBody) message.html = htmlBody;

    try {
      const res = await env.EMAIL.send(message);
      return json(200, { message_id: res?.messageId || '' });
    } catch (err) {
      const code = typeof err?.code === 'string' ? err.code : '';
      // Never log recipient address, subject, or body.
      console.log(JSON.stringify({ event: 'send_failed', cf_code: code || 'UNKNOWN' }));
      if (code === 'E_RECIPIENT_SUPPRESSED') return json(409, { error: 'suppressed', cf_code: code });
      if (code === 'E_DAILY_LIMIT_EXCEEDED' || code === 'E_RATE_LIMIT_EXCEEDED') {
        return json(429, { error: 'rate_limited', cf_code: code });
      }
      if (code.startsWith('E_VALIDATION') || code.startsWith('E_FIELD') || code.startsWith('E_SENDER')) {
        return json(422, { error: 'rejected', cf_code: code });
      }
      return json(502, { error: 'upstream_error', cf_code: code });
    }
  },
};
