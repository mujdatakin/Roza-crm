const express = require('express');
const bcrypt = require('bcryptjs');
const db = require('../db');
const { requireAdmin } = require('../auth');

const router = express.Router();
router.use(requireAdmin);

const MIN_PASSWORD = 8;

async function listUsers(orgId) {
  const { rows } = await db.query(
    `SELECT u.id, u.full_name, u.email, u.username, u.role, u.status, u.created_at,
            (SELECT count(*) FROM leads l WHERE l.assigned_user_id = u.id)::int AS lead_count
       FROM users u WHERE u.organization_id = $1
      ORDER BY u.status, u.full_name`,
    [orgId]
  );
  return rows;
}

router.get('/users', async (req, res, next) => {
  try {
    res.render('admin/users', { title: 'Kullanıcılar', users: await listUsers(req.user.organization_id), values: { role: 'consultant' }, errors: {} });
  } catch (e) {
    next(e);
  }
});

router.post('/users', async (req, res, next) => {
  try {
    const orgId = req.user.organization_id;
    const values = {
      full_name: String(req.body.full_name || '').trim(),
      email: String(req.body.email || '').trim().toLowerCase(),
      username: String(req.body.username || '').trim().toLowerCase(),
      role: req.body.role === 'admin' ? 'admin' : 'consultant',
    };
    const password = String(req.body.password || '');
    const errors = {};
    if (!values.full_name) errors.full_name = 'Ad soyad zorunludur.';
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(values.email)) errors.email = 'Geçerli bir e-posta girin.';
    if (values.username && !/^[a-z0-9._-]{3,}$/.test(values.username)) errors.username = 'Kullanıcı adı en az 3 karakter; harf, rakam, nokta, tire.';
    if (password.length < MIN_PASSWORD) errors.password = `Şifre en az ${MIN_PASSWORD} karakter olmalı.`;
    if (!errors.email || !errors.username) {
      const { rows } = await db.query(
        `SELECT lower(email) AS email, lower(username) AS username FROM users WHERE lower(email) = $1 OR ($2 <> '' AND lower(username) = $2)`,
        [values.email, values.username]
      );
      if (rows.some((r) => r.email === values.email)) errors.email = 'Bu e-posta zaten kullanılıyor.';
      if (values.username && rows.some((r) => r.username === values.username)) errors.username = 'Bu kullanıcı adı zaten kullanılıyor.';
    }
    if (Object.keys(errors).length) {
      return res.status(422).render('admin/users', { title: 'Kullanıcılar', users: await listUsers(orgId), values, errors });
    }
    await db.query(
      `INSERT INTO users (organization_id, full_name, email, username, password_hash, role)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [orgId, values.full_name, values.email, values.username || null, await bcrypt.hash(password, 10), values.role]
    );
    req.session.flash = `${values.full_name} eklendi.`;
    res.redirect('/admin/users');
  } catch (e) {
    next(e);
  }
});

async function findOrgUser(req) {
  const { rows } = await db.query('SELECT * FROM users WHERE id = $1 AND organization_id = $2', [
    Number(req.params.id) || 0,
    req.user.organization_id,
  ]);
  return rows[0];
}

router.post('/users/:id/password', async (req, res, next) => {
  try {
    const target = await findOrgUser(req);
    if (!target) return res.status(404).render('error', { title: 'Bulunamadı', message: 'Kullanıcı bulunamadı.' });
    const password = String(req.body.password || '');
    if (password.length < MIN_PASSWORD) {
      req.session.flash = `Şifre en az ${MIN_PASSWORD} karakter olmalı.`;
      return res.redirect('/admin/users');
    }
    await db.query('UPDATE users SET password_hash = $1 WHERE id = $2', [await bcrypt.hash(password, 10), target.id]);
    // Şifresi sıfırlanan kişinin açık oturumlarını kapat.
    await db.query(`DELETE FROM session WHERE (sess->>'userId')::int = $1`, [target.id]);
    req.session.flash = `${target.full_name} için şifre güncellendi.`;
    res.redirect('/admin/users');
  } catch (e) {
    next(e);
  }
});

// Pasife al / aktifleştir. Kullanıcılar asla silinmez (geçmiş veri korunur).
router.post('/users/:id/status', async (req, res, next) => {
  try {
    const target = await findOrgUser(req);
    if (!target) return res.status(404).render('error', { title: 'Bulunamadı', message: 'Kullanıcı bulunamadı.' });
    if (target.id === req.user.id) {
      req.session.flash = 'Kendi hesabınızı pasife alamazsınız.';
      return res.redirect('/admin/users');
    }
    const status = req.body.status === 'passive' ? 'passive' : 'active';
    await db.query('UPDATE users SET status = $1 WHERE id = $2', [status, target.id]);
    req.session.flash = `${target.full_name} ${status === 'passive' ? 'pasife alındı' : 'aktifleştirildi'}.`;
    res.redirect('/admin/users');
  } catch (e) {
    next(e);
  }
});

// Eğitim programları
router.get('/programs', async (req, res, next) => {
  try {
    const { rows } = await db.query(
      `SELECT p.*, (SELECT count(*) FROM leads l WHERE l.program_id = p.id)::int AS lead_count
         FROM programs p WHERE organization_id = $1 ORDER BY active DESC, name`,
      [req.user.organization_id]
    );
    res.render('admin/programs', { title: 'Eğitim Programları', programs: rows });
  } catch (e) {
    next(e);
  }
});

router.post('/programs', async (req, res, next) => {
  try {
    const name = String(req.body.name || '').trim();
    if (!name) {
      req.session.flash = 'Program adı boş olamaz.';
      return res.redirect('/admin/programs');
    }
    const r = await db.query(
      `INSERT INTO programs (organization_id, name) VALUES ($1,$2) ON CONFLICT (organization_id, name) DO NOTHING`,
      [req.user.organization_id, name]
    );
    req.session.flash = r.rowCount ? `${name} eklendi.` : 'Bu program zaten var.';
    res.redirect('/admin/programs');
  } catch (e) {
    next(e);
  }
});

router.post('/programs/:id/toggle', async (req, res, next) => {
  try {
    await db.query('UPDATE programs SET active = NOT active WHERE id = $1 AND organization_id = $2', [
      Number(req.params.id) || 0,
      req.user.organization_id,
    ]);
    res.redirect('/admin/programs');
  } catch (e) {
    next(e);
  }
});

module.exports = router;
