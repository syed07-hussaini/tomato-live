import { createHmac, timingSafeEqual } from 'node:crypto';

const TOLERANCE_SECONDS = 300;

const hmac = (secret: string, timestamp: string, rawBody: Buffer) =>
  createHmac('sha256', secret).update(`${timestamp}.`).update(rawBody).digest();

/** Builds the X-Signature header: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<raw body>">. */
export function sign(secret: string, rawBody: Buffer, timestamp = Math.floor(Date.now() / 1000)) {
  return `t=${timestamp},v1=${hmac(secret, String(timestamp), rawBody).toString('hex')}`;
}

/** True only if the sender knew the secret, the body is unchanged, and the message is at most 5 minutes old. */
export function verify(secret: string, rawBody: Buffer, header: string | undefined, now = Date.now() / 1000): boolean {
  const match = /^t=(\d{1,12}),\s*v1=([0-9a-f]{64})$/i.exec(header ?? '');
  if (!match) return false;
  const [, timestamp = '', signature = ''] = match;
  if (Math.abs(now - Number(timestamp)) > TOLERANCE_SECONDS) return false;
  // Constant-time compare: a normal === stops at the first difference, which leaks how much was right.
  return timingSafeEqual(hmac(secret, timestamp, rawBody), Buffer.from(signature, 'hex'));
}
