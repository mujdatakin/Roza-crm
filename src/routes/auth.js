const express = require('express');
const bcrypt = require('bcryptjs');
const QRCode = require('qrcode');
const db = require('../db');
const S = require('../security');
const { requireLogin } = require('../auth');

const router = express.Router();
const MIN_PASSWORD = 8;
const LOCKED_MSG = `Çok fazla hatalı deneme yapıldı. Hesabınız ${S.LOCK_MINUTES} dakika kilitlendi; sonra tekrar deneyin ya da "Şifremi unuttum" bağlantısını kullanın.`;

const renderLogin = (res, status, error, login = '') => res.status(status).render('login', { title: 'Giriş', error, login });

// Hatalı deneme sayacı: 5. hatada hesap kilitlenir (şifre ve iki adımlı kod hataları birlikte sayılır)
async function registerFailure(userId) {
  await db.query(
    `UPDATE users SET failed_logins = CASE WHEN failed_logins + 1 >= $2 THEN 0 ELSE failed_logins + 1 END,
            locked_until = CASE WHEN failed_logins + 1 >= $2 THEN now() + make_interval(mins => $3) ELSE locked_until END
      WHERE id = $1`,
    [userId, S.MAX_FAILED, S.LOCK_MINUTES]
  );
}
const isLocked = (u) => u.locked_until && new Date(u.locked_until) > new Date();

function startSession(req, res, next, userId) {
  req.session.regenerate((err) => {
    if (err) return next(err);
    req.session.userId = userId;
    res.redirect('/feed');
  });
}

router.get('/login', (req, res) => {
  if (req.user) return res.redirect('/feed');
  renderLogin(res, 200, null);
});

router.post('/login', async (req, res, next) => {
  try {
    const login = String(req.body.login || '').trim();
    const password = String(req.body.password || '');
    const { rows } = await db.query(
      `SELECT id, password_hash, status, locked_until, totp_enabled FROM users
        WHERE lower(email) = lower($1) OR lower(username) = lower($1)`,
      [login]
    );
    const u = rows[0];
    if (u && isLocked(u)) return renderLogin(res, 429, LOCKED_MSG, login);
    const ok = u && (await bcrypt.compare(password, u.password_hash));
    if (!ok) {
      if (u) await registerFailure(u.id);
      return renderLogin(res, 401, 'E-posta/kullanıcı adı veya şifre hatalı.', login);
    }
    if (u.status !== 'active') return renderLogin(res, 403, 'Hesabınız pasif durumda. Yöneticinizle görüşün.', login);
    await db.query('UPDATE users SET failed_logins = 0, locked_until = NULL WHERE id = $1', [u.id]);
    if (u.totp_enabled) {
      // Şifre doğru; oturum ancak doğrulama kodundan sonra açılır
      return req.session.regenerate((err) => {
        if (err) return next(err);
        req.session.pending2fa = { userId: u.id, at: Date.now() };
        res.redirect('/login/2fa');
      });
    }
    startSession(req, res, next, u.id);
  } catch (e) {
    next(e);
  }
});

// İki adımlı doğrulama kodu (şifreden sonra)
const pendingUser = (req) => {
  const p = req.session.pending2fa;
  return p && Date.now() - p.at < 5 * 60 * 1000 ? p.userId : null; // 5 dakika içinde girilmeli
};
router.get('/login/2fa', (req, res) => {
  if (!pendingUser(req)) return res.redirect('/login');
  res.render('auth/2fa-login', { title: 'Doğrulama kodu', error: null });
});
router.post('/login/2fa', async (req, res, next) => {
  try {
    const uid = pendingUser(req);
    if (!uid) return res.redirect('/login');
    const { rows: [u] } = await db.query('SELECT id, status, locked_until, totp_secret, totp_last_step FROM users WHERE id = $1', [uid]);
    if (!u || u.status !== 'active') return res.redirect('/login');
    if (isLocked(u)) {
      delete req.session.pending2fa;
      return renderLogin(res, 429, LOCKED_MSG);
    }
    const step = S.verifyTotp(u.totp_secret, req.body.code, u.totp_last_step);
    if (step == null) {
      await registerFailure(u.id);
      return res.status(401).render('auth/2fa-login', { title: 'Doğrulama kodu', error: 'Kod hatalı ya da süresi geçmiş.' });
    }
    await db.query('UPDATE users SET totp_last_step = $1, failed_logins = 0 WHERE id = $2', [step, u.id]);
    startSession(req, res, next, u.id);
  } catch (e) {
    next(e);
  }
});

router.post('/logout', (req, res) => {
  req.session.destroy(() => res.redirect('/login'));
});

// Şifremi unuttum: e-postaya 30 dakika geçerli, tek kullanımlık bağlantı gider.
// Yanıt her durumda aynıdır (hangi e-postanın kayıtlı olduğu dışarıdan anlaşılmaz).
const FORGOT_DONE = 'Bu e-posta sistemde kayıtlıysa şifre yenileme bağlantısı gönderildi. Bağlantı 30 dakika geçerlidir.';
router.get('/forgot', (req, res) => res.render('auth/forgot', { title: 'Şifremi unuttum', done: null, email: '' }));
router.post('/forgot', async (req, res, next) => {
  try {
    const email = String(req.body.email || '').trim().toLowerCase();
    const { rows: [u] } = await db.query(
      `SELECT id, full_name, email FROM users WHERE lower(email) = $1 AND status = 'active'`, [email]);
    if (u) {
      const { rows: [r] } = await db.query(
        `SELECT count(*)::int AS n FROM password_resets WHERE user_id = $1 AND created_at > now() - interval '1 hour'`, [u.id]);
      if (r.n < 3) {
        const token = S.newResetToken();
        await db.query(
          `INSERT INTO password_resets (user_id, token_hash, expires_at) VALUES ($1,$2, now() + make_interval(mins => $3))`,
          [u.id, S.hashToken(token), S.RESET_MINUTES]);
        const base = process.env.BASE_URL || `${req.protocol}://${req.get('host')}`;
        await S.sendMail({
          to: u.email,
          subject: 'Roza CRM şifre yenileme',
          text: `Merhaba ${u.full_name},\n\nŞifrenizi yenilemek için bağlantı (30 dakika geçerli, bir kez kullanılabilir):\n${base}/reset/${token}\n\nBu isteği siz yapmadıysanız bu e-postayı dikkate almayın.`,
        });
      }
    }
    res.render('auth/forgot', { title: 'Şifremi unuttum', done: FORGOT_DONE, email: '' });
  } catch (e) {
    next(e);
  }
});

async function findReset(token) {
  const { rows } = await db.query(
    `SELECT r.id, r.user_id FROM password_resets r JOIN users u ON u.id = r.user_id
      WHERE r.token_hash = $1 AND r.used_at IS NULL AND r.expires_at > now() AND u.status = 'active'`,
    [S.hashToken(token)]);
  return rows[0];
}
const BAD_LINK = 'Bağlantı geçersiz ya da süresi dolmuş. "Şifremi unuttum" ile yeni bağlantı isteyin.';
router.get('/reset/:token', async (req, res, next) => {
  try {
    const r = await findReset(req.params.token);
    res.status(r ? 200 : 410).render('auth/reset', { title: 'Yeni şifre', error: r ? null : BAD_LINK, valid: !!r, token: req.params.token });
  } catch (e) {
    next(e);
  }
});
router.post('/reset/:token', async (req, res, next) => {
  try {
    const r = await findReset(req.params.token);
    const view = (status, error) => res.status(status).render('auth/reset', { title: 'Yeni şifre', error, valid: !!r, token: req.params.token });
    if (!r) return view(410, BAD_LINK);
    const pw = String(req.body.password || '');
    if (pw.length < MIN_PASSWORD) return view(422, `Şifre en az ${MIN_PASSWORD} karakter olmalı.`);
    if (pw !== String(req.body.password2 || '')) return view(422, 'Şifreler aynı değil.');
    await db.query('UPDATE users SET password_hash = $1, failed_logins = 0, locked_until = NULL WHERE id = $2', [await bcrypt.hash(pw, 10), r.user_id]);
    // Bu kişinin tüm bekleyen bağlantıları geçersiz; açık oturumları kapanır
    await db.query('UPDATE password_resets SET used_at = now() WHERE user_id = $1 AND used_at IS NULL', [r.user_id]);
    await db.query(`DELETE FROM session WHERE (sess->>'userId')::int = $1`, [r.user_id]);
    req.session.flash = 'Şifreniz yenilendi. Yeni şifrenizle giriş yapın.';
    res.redirect('/login');
  } catch (e) {
    next(e);
  }
});

// Hesabım > İki adımlı doğrulama (herkes açabilir; canlıda genel yönetici için zorunlu)
router.get('/account/2fa', requireLogin, async (req, res, next) => {
  try {
    const { rows: [u] } = await db.query('SELECT totp_enabled FROM users WHERE id = $1', [req.user.id]);
    let qr = null, secret = null;
    if (!u.totp_enabled) {
      if (!req.session.totpSetup) req.session.totpSetup = S.newTotpSecret();
      secret = req.session.totpSetup;
      qr = await QRCode.toDataURL(S.otpauthUrl(secret, req.user.email), { margin: 1, width: 200 });
    }
    res.render('auth/2fa-setup', { title: 'İki adımlı doğrulama', enabled: u.totp_enabled, qr, secret, error: null,
      required: req.user.role === 'admin' && S.adminTwoFactorRequired() });
  } catch (e) {
    next(e);
  }
});
router.post('/account/2fa', requireLogin, async (req, res, next) => {
  try {
    const secret = req.session.totpSetup;
    const step = secret && S.verifyTotp(secret, req.body.code, null);
    if (step == null) {
      req.session.flash = 'Kod hatalı. Uygulamadaki güncel 6 haneli kodu girin.';
      return res.redirect('/account/2fa');
    }
    await db.query('UPDATE users SET totp_secret = $1, totp_enabled = true, totp_last_step = $2 WHERE id = $3', [secret, step, req.user.id]);
    delete req.session.totpSetup;
    req.session.flash = 'İki adımlı doğrulama açıldı. Bundan sonra girişte uygulamadaki kod istenecek.';
    res.redirect('/feed');
  } catch (e) {
    next(e);
  }
});
router.post('/account/2fa/disable', requireLogin, async (req, res, next) => {
  try {
    if (req.user.role === 'admin' && S.adminTwoFactorRequired()) {
      req.session.flash = 'Genel yönetici için iki adımlı doğrulama zorunludur.';
      return res.redirect('/account/2fa');
    }
    const { rows: [u] } = await db.query('SELECT totp_secret, totp_last_step FROM users WHERE id = $1', [req.user.id]);
    if (S.verifyTotp(u.totp_secret, req.body.code, u.totp_last_step) == null) {
      req.session.flash = 'Kod hatalı.';
      return res.redirect('/account/2fa');
    }
    await db.query('UPDATE users SET totp_enabled = false, totp_secret = NULL, totp_last_step = NULL WHERE id = $1', [req.user.id]);
    req.session.flash = 'İki adımlı doğrulama kapatıldı.';
    res.redirect('/account/2fa');
  } catch (e) {
    next(e);
  }
});

module.exports = router;
