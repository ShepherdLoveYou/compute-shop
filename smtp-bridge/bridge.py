#!/usr/bin/env python3
"""Minimal SMTP -> HTTPS bridge for Sub2API and a Bearer-authenticated mail Worker.

Designed to bind ONLY to a private Docker bridge gateway IP (never public).
Sub2API connects with standard SMTP (UseTLS=false, AUTH PLAIN); this service
converts the message to JSON and POSTs it to the mail Worker over HTTPS.

Zero third-party dependencies (Python 3.11+ standard library only).
Configuration via environment variables:
  BIND_HOST        default 172.18.0.1
  BIND_PORT        default 1025
  BRIDGE_SMTP_USER required
  BRIDGE_SMTP_PASS required
  MAIL_WORKER_URL  required, e.g. https://sub2api-mail-sender.<subdomain>.workers.dev/send
  BRIDGE_TOKEN     required, Bearer token shared with the mail Worker
  MAIL_ALLOWED_FROM_DOMAIN optional, default example.com (only envelope senders in this domain accepted)
"""
import asyncio
import base64
import email
from email import policy
import html as html_lib
import json
import os
import re
import socket
import struct
import sys
import time
import urllib.error
import urllib.request

# When running inside a container's network namespace (nsenter -n) with the host's
# /etc/resolv.conf (systemd-resolved 127.0.0.53), stub DNS on 127.0.0.53 is unreachable.
# Fall back to direct UDP DNS A queries against public resolvers if system lookup fails.
_DNS_CACHE = {}
_ORIG_GETADDRINFO = socket.getaddrinfo


def _dns_query_a(domain, server, timeout=4):
    tid = os.urandom(2)
    header = tid + b'\x01\x00\x00\x01\x00\x00\x00\x00\x00\x00'
    qname = b''.join(bytes([len(p)]) + p.encode('ascii') for p in domain.rstrip('.').split('.')) + b'\x00'
    pkt = header + qname + struct.pack('!HH', 1, 1)
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    sock.settimeout(timeout)
    try:
        sock.sendto(pkt, (server, 53))
        data, _ = sock.recvfrom(2048)
    finally:
        sock.close()
    if data[:2] != tid:
        raise OSError('mismatched DNS id')
    ancount = struct.unpack('!H', data[6:8])[0]
    # skip question section
    idx = 12
    while data[idx] != 0:
        idx += 1 + data[idx]
    idx += 5
    ips = []
    for _ in range(ancount):
        # compressed name pointer (or labels)
        while True:
            b = data[idx]
            if b & 0xC0:
                idx += 2
                break
            if b == 0:
                idx += 1
                break
            idx += 1 + b
        rtype, rclass, _ttl, rdlen = struct.unpack('!HHIH', data[idx:idx + 10])
        idx += 10
        if rtype == 1 and rclass == 1 and rdlen == 4:
            ips.append('.'.join(str(x) for x in data[idx:idx + 4]))
        idx += rdlen
    return ips


def _getaddrinfo_resilient(host, port, *args, **kwargs):
    try:
        return _ORIG_GETADDRINFO(host, port, *args, **kwargs)
    except socket.gaierror:
        pass
    now = time.time()
    cached = _DNS_CACHE.get(host)
    ips = cached[1] if cached and cached[0] > now else []
    if not ips:
        for server in ('1.1.1.1', '8.8.8.8'):
            try:
                ips = _dns_query_a(host, server)
                if ips:
                    break
            except Exception:
                continue
        if ips:
            _DNS_CACHE[host] = (now + 60, ips)
    if not ips:
        raise socket.gaierror(f'DNS lookup failed for {host}')
    return [(socket.AF_INET, socket.SOCK_STREAM, 6, '', (ip, port)) for ip in ips]


socket.getaddrinfo = _getaddrinfo_resilient

BIND_HOST = os.environ.get('BIND_HOST', '172.18.0.1')
BIND_PORT = int(os.environ.get('BIND_PORT', '1025'))
SMTP_USER = os.environ.get('BRIDGE_SMTP_USER', '')
SMTP_PASS = os.environ.get('BRIDGE_SMTP_PASS', '')
WORKER_URL = os.environ.get('MAIL_WORKER_URL', '')
BRIDGE_TOKEN = os.environ.get('BRIDGE_TOKEN', '')
FROM_DOMAIN = os.environ.get('MAIL_ALLOWED_FROM_DOMAIN', 'example.com').lower()

MAX_LINE = 8192
MAX_MESSAGE = 2 * 1024 * 1024
ADDR_RE = re.compile(r'<([^<>]+)>')
EMAIL_RE = re.compile(r'^[^\s@,;<>"\'()\\]+@[^\s@,;<>"\'()\\]+\.[^\s@,;<>"\'()\\]+$')


def log(msg):
    print(msg, flush=True)


def html_to_text(s):
    s = re.sub(r'<(style|script)[\s\S]*?</\1>', '', s, flags=re.I)
    s = re.sub(r'<br\s*/?>', '\n', s, flags=re.I)
    s = re.sub(r'</(p|div|h\d|li)>', '\n', s, flags=re.I)
    s = re.sub(r'<[^>]+>', '', s)
    s = html_lib.unescape(s)
    return re.sub(r'\n{3,}', '\n\n', s).strip()


def extract_parts(raw):
    msg = email.message_from_bytes(raw, policy=policy.default)
    subject = str(msg.get('Subject', '')) or 'Notification'
    html_body = ''
    text_body = ''
    try:
        part = msg.get_body(preferencelist=('html', 'plain'))
        if part is not None:
            content = part.get_content()
            if isinstance(content, bytes):
                content = content.decode('utf-8', errors='replace')
            if part.get_content_type() == 'text/html':
                html_body = content
            else:
                text_body = content
    except Exception:
        payload = msg.get_payload(decode=True)
        if isinstance(payload, bytes):
            text_body = payload.decode('utf-8', errors='replace')
        else:
            text_body = str(payload or '')
    if not text_body:
        text_body = html_to_text(html_body)
    return subject[:998], html_body, text_body


async def post_to_worker(to, subject, html_body, text_body):
    body = json.dumps(
        {'to': to, 'subject': subject, 'html': html_body, 'text': text_body},
        ensure_ascii=False,
    ).encode('utf-8')
    req = urllib.request.Request(
        WORKER_URL,
        data=body,
        method='POST',
        headers={
            'Content-Type': 'application/json; charset=utf-8',
            'Authorization': 'Bearer ' + BRIDGE_TOKEN,
            'User-Agent': 'sub2api-smtp-bridge/1.0',
        },
    )
    def _send():
        try:
            with urllib.request.urlopen(req, timeout=25) as resp:
                return resp.status, resp.read(512).decode('utf-8', errors='replace')
        except urllib.error.HTTPError as e:
            return e.code, ''
        except Exception as e:
            return -1, str(e)[:120]

    return await asyncio.to_thread(_send)


async def read_line(reader, timeout=30):
    line = await asyncio.wait_for(reader.readline(), timeout)
    if len(line) > MAX_LINE:
        raise ValueError('line too long')
    return line.decode('utf-8', errors='replace').strip('\r\n')


async def handle_client(reader, writer):
    peer = writer.get_extra_info('peername')
    try:
        await writer.drain()
        writer.write(b'220 localhost ESMTP bridge ready\r\n')
        await writer.drain()

        authed = False
        mail_from = ''
        rcpt_to = ''

        async def reply(s):
            writer.write((s + '\r\n').encode('ascii'))
            await writer.drain()

        while True:
            try:
                line = await read_line(reader, timeout=120)
            except asyncio.TimeoutError:
                await reply('421 4.4.2 Idle timeout')
                break
            except ValueError:
                await reply('500 5.5.6 Line too long')
                break
            if not line:
                break
            verb = line.split(' ', 1)[0].upper()

            if verb in ('EHLO', 'HELO'):
                mail_from = rcpt_to = ''
                await reply(f'250-localhost\r\n250-AUTH PLAIN\r\n250-8BITMIME\r\n250 SIZE {MAX_MESSAGE}')
            elif verb == 'AUTH':
                rest = line[5:].strip()
                if not rest.upper().startswith('PLAIN'):
                    await reply('504 5.5.4 Only AUTH PLAIN supported')
                    continue
                parts = rest.split(None, 1)
                b64 = parts[1] if len(parts) > 1 else ''
                if not b64:
                    await reply('334 ')
                    b64 = await read_line(reader, timeout=30)
                try:
                    raw = base64.b64decode(b64)
                    fields = raw.split(b'\x00')
                    user = fields[-2].decode('utf-8')
                    pw = fields[-1].decode('utf-8')
                except Exception:
                    await reply('535 5.7.8 Bad credentials')
                    continue
                if user == SMTP_USER and pw == SMTP_PASS:
                    authed = True
                    await reply('235 2.7.0 Authentication succeeded')
                else:
                    await reply('535 5.7.8 Bad credentials')
            elif verb == 'MAIL':
                if not authed:
                    await reply('530 5.7.0 Authentication required')
                    continue
                m = ADDR_RE.search(line)
                addr = (m.group(1) if m else '').strip().lower()
                if not addr or not addr.endswith('@' + FROM_DOMAIN):
                    await reply('553 5.1.8 Sender address not allowed')
                    continue
                mail_from = addr
                rcpt_to = ''
                await reply('250 2.1.0 Ok')
            elif verb == 'RCPT':
                if not mail_from:
                    await reply('503 5.5.1 Need MAIL before RCPT')
                    continue
                m = ADDR_RE.search(line)
                addr = (m.group(1) if m else '').strip().lower()
                if not EMAIL_RE.match(addr):
                    await reply('550 5.1.1 Bad recipient')
                    continue
                if rcpt_to and rcpt_to != addr:
                    await reply('550 5.5.4 Only one recipient allowed')
                    continue
                rcpt_to = addr
                await reply('250 2.1.1 Ok')
            elif verb == 'DATA':
                if not rcpt_to:
                    await reply('503 5.5.1 Need RCPT before DATA')
                    continue
                await reply('354 End data with <CRLF>.<CRLF>')
                chunks = []
                total = 0
                too_big = False
                while True:
                    raw_line = await asyncio.wait_for(reader.readline(), timeout=60)
                    if not raw_line:
                        raise ConnectionError('closed in DATA')
                    if raw_line in (b'.\r\n', b'.\n'):
                        break
                    if raw_line.startswith(b'..'):
                        raw_line = raw_line[1:]
                    total += len(raw_line)
                    if total > MAX_MESSAGE:
                        too_big = True
                        continue
                    chunks.append(raw_line)
                if too_big:
                    await reply('552 5.3.4 Message too big')
                    continue

                subject, html_body, text_body = extract_parts(b''.join(chunks))
                status, info = await post_to_worker(rcpt_to, subject, html_body, text_body)
                if 200 <= status < 300:
                    log(f'sent status={status} peer_port={peer[1] if peer else "?"}')
                    await reply('250 2.0.0 Ok: queued')
                elif status in (429, 502, -1) or status >= 500:
                    log(f'temporary_fail status={status} info={info if status == -1 else ""}')
                    await reply('451 4.3.0 Temporary delivery failure')
                else:
                    log(f'permanent_fail status={status}')
                    await reply('550 5.7.1 Message rejected')
                mail_from = rcpt_to = ''
            elif verb == 'RSET':
                mail_from = rcpt_to = ''
                await reply('250 2.0.0 Ok')
            elif verb == 'NOOP':
                await reply('250 2.0.0 Ok')
            elif verb == 'QUIT':
                await reply('221 2.0.0 Bye')
                break
            else:
                await reply('502 5.5.1 Command not implemented')
    except Exception as e:
        log(f'session_error {type(e).__name__}')
    finally:
        try:
            writer.close()
            await writer.wait_closed()
        except Exception:
            pass


async def main():
    if not (SMTP_USER and SMTP_PASS and WORKER_URL and BRIDGE_TOKEN):
        log('missing required env vars')
        sys.exit(1)
    server = await asyncio.start_server(handle_client, BIND_HOST, BIND_PORT)
    log(f'smtp-bridge listening on {BIND_HOST}:{BIND_PORT}')
    async with server:
        await server.serve_forever()


if __name__ == '__main__':
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        pass
