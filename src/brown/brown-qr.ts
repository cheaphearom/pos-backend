// Copyright (c) 2026 Chea Phearom. All rights reserved.
// Proprietary and confidential: see the LICENSE file.
/**
 * Signed member QR shown in the BROWN app: BRN1.<member id>.<expiry>.<signature>
 *   member id  BROWN member id (letters, digits, _ or -, up to 40)
 *   expiry     Unix time in seconds when the code stops working (the app makes a new code every minute)
 *   signature  base64url HMAC-SHA256 of "BRN1.<member id>.<expiry>" with the member's QR key
 * Member QR key = HMAC-SHA256(BROWN_QR_SECRET, "member:" + member id). BROWN's server works it out and gives it to the
 * app when the member signs in; the shared secret itself never goes on a phone, so someone who unpacks the app can only
 * sign codes for their own member. The app signs on the phone, so scanning never waits on BROWN's server.
 * A copied code stops working at its expiry.
 */
import { createHmac, timingSafeEqual } from 'crypto';

export const BROWN_QR_PREFIX = 'BRN1.';
const QR = /^BRN1\.([A-Za-z0-9_-]{1,40})\.(\d{9,11})\.([A-Za-z0-9_-]{43})$/;
/** Phone clocks are not exact: a code still works this long after its expiry */
const GRACE_SEC = 30;

export const isBrownQr = (code: string) => code.startsWith(BROWN_QR_PREFIX);

/** The key BROWN's server gives the app for one member (raw bytes) */
export const memberQrKey = (memberId: string, secret: string) => createHmac('sha256', secret).update(`member:${memberId}`).digest();
const sign = (body: string, key: Buffer) => createHmac('sha256', key).update(body).digest('base64url');

/** Makes a code the way the BROWN app does (tests and BROWN's developers): secret = BROWN_QR_SECRET */
export function signBrownQr(memberId: string, expiresAt: number, secret: string) {
  const body = `BRN1.${memberId}.${expiresAt}`;
  return `${body}.${sign(body, memberQrKey(memberId, secret))}`;
}

export type BrownQrResult = { ok: true; memberId: string } | { ok: false; reason: string };

/** Checks a scanned BROWN member QR. nowSec: Unix time in seconds. */
export function verifyBrownQr(code: string, secret: string, maxLifeSec: number, nowSec = Math.floor(Date.now() / 1000)): BrownQrResult {
  if (!secret) return { ok: false, reason: 'BROWN member QR codes are not set up on this POS (BROWN_QR_SECRET)' };
  const m = QR.exec(code);
  if (!m) return { ok: false, reason: 'This BROWN member QR is not readable. Ask the customer to show it again.' };
  const [, memberId, exp, sig] = m;
  const want = Buffer.from(sign(`BRN1.${memberId}.${exp}`, memberQrKey(memberId, secret)));
  const got = Buffer.from(sig);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return { ok: false, reason: 'This BROWN member QR is not genuine.' };
  const expires = Number(exp);
  if (nowSec > expires + GRACE_SEC) return { ok: false, reason: 'This BROWN member QR has expired. Ask the customer to refresh it in the app.' };
  if (expires - nowSec > maxLifeSec) return { ok: false, reason: 'This BROWN member QR is valid for too long. Check the phone clock or the app.' };
  return { ok: true, memberId };
}
