const express = require('express');
const bcrypt = require('bcryptjs');
const db = require('../db');

const router = express.Router();

router.get('/login', (req, res) => {
  if (req.user) return res.redirect('/leads');
  res.render('login', { title: 'Giriş', error: null, login: '' });
});

router.post('/login', async (req, res, next) => {
  try {
    const login = String(req.body.login || '').trim();
    const password = String(req.body.password || '');
    const { rows } = await db.query(
      `SELECT id, password_hash, status FROM users
        WHERE lower(email) = lower($1) OR lower(username) = lower($1)`,
      [login]
    );
    const u = rows[0];
    const ok = u && (await bcrypt.compare(password, u.password_hash));
    if (!ok) {
      return res.status(401).render('login', { title: 'Giriş', error: 'E-posta/kullanıcı adı veya şifre hatalı.', login });
    }
    if (u.status !== 'active') {
      return res.status(403).render('login', { title: 'Giriş', error: 'Hesabınız pasif durumda. Yöneticinizle görüşün.', login });
    }
    req.session.regenerate((err) => {
      if (err) return next(err);
      req.session.userId = u.id;
      res.redirect('/leads');
    });
  } catch (e) {
    next(e);
  }
});

router.post('/logout', (req, res) => {
  req.session.destroy(() => res.redirect('/login'));
});

module.exports = router;
