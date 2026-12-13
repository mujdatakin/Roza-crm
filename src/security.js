// Giriş güvenliği yardımcıları: TOTP (RFC 6238), şifre sıfırlama jetonu, e-posta gönderimi.
const crypto = require('crypto');

const MAX_FAILED = 5;
const LOCK_MINUTES = 15;
const RESET_MINUTES = 30;

// --- Base32 (RFC 4648) ---
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function base32Encode(buf) {
  let bits = 0, value = 0, out = '';
  for (const byte of buf) {
    value = (value << 8) | byte; bits += 8;
    while (bits >= 5) { out += ALPHABET[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
}
function base32Decode(str) {
  const clean = String(str).toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0, value = 0;
  const out = [];
  for (const ch of clean) {
    value = (value << 5) | ALPHABET.indexOf(ch); bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(out);
}

// --- TOTP: 30 sn adım, 6 hane, SHA-1 (Google Authenticator, Microsoft Authenticator uyumlu) ---
const newTotpSecret = () => base32Encode(crypto.randomBytes(20));
function hotp(secret, counter) {
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(counter));
  const h = crypto.createHmac('sha1', base32Decode(secret)).update(buf).digest();
  const off = h[h.length - 1] & 15;
  const code = (h.readUInt32BE(off) & 0x7fffffff) % 1e6;
  return String(code).padStart(6, '0');
}
const totpStep = (t = Date.now()) => Math.floor(t / 30000);
const totpCode = (secret, t = Date.now()) => hotp(secret, totpStep(t));
// Doğruysa kullanılan adımı döner (±1 adım saat kayması), değilse null. lastStep: aynı kod iki kez kullanılamaz.
function verifyTotp(secret, code, lastStep, t = Date.now()) {
  const c = String(code || '').replace(/\s/g, '');
  if (!/^\d{6}$/.test(c) || !secret) return null;
  const now = totpStep(t);
  for (const s of [now - 1, now, now + 1]) {
    if (lastStep != null && s <= Number(lastStep)) continue;
    const a = Buffer.from(hotp(secret, s)), b = Buffer.from(c);
    if (crypto.timingSafeEqual(a, b)) return s;
  }
  return null;
}
const otpauthUrl = (secret, account, issuer = 'Roza CRM') =>
  `otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(account)}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;

// --- Şifre sıfırlama jetonu: kullanıcıya düz hali gider, veritabanında sadece özeti durur ---
const newResetToken = () => crypto.randomBytes(32).toString('base64url');
const hashToken = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');

// --- E-posta: SMTP_URL verilmişse gönderir, yoksa (geliştirme) konsola yazar ---
let transport;
const sentMail = []; // testler için son gönderilenler
async function sendMail({ to, subject, text }) {
  const from = process.env.MAIL_FROM || 'Roza CRM <no-reply@rozaegitim.com>';
  if (process.env.SMTP_URL) {
    if (!transport) transport = require('nodemailer').createTransport(process.env.SMTP_URL);
    await transport.sendMail({ from, to, subject, text });
  } else if (process.env.NODE_ENV !== 'test') {
    console.log(`[e-posta gönderilmedi: SMTP_URL yok] ${to} · ${subject}\n${text}`);
  }
  sentMail.push({ to, subject, text });
  if (sentMail.length > 20) sentMail.shift();
}

// Canlıda (NODE_ENV=production) genel yönetici için iki adımlı doğrulama zorunlu; REQUIRE_ADMIN_2FA=0/1 ile değiştirilebilir.
const adminTwoFactorRequired = () =>
  process.env.REQUIRE_ADMIN_2FA ? process.env.REQUIRE_ADMIN_2FA === '1' : process.env.NODE_ENV === 'production';

module.exports = {
  MAX_FAILED, LOCK_MINUTES, RESET_MINUTES,
  base32Encode, base32Decode, newTotpSecret, totpCode, verifyTotp, otpauthUrl,
  newResetToken, hashToken, sendMail, sentMail, adminTwoFactorRequired,
};
