const path = require('path');
const crypto = require('crypto');
const express = require('express');
const session = require('express-session');
const PgStore = require('connect-pg-simple')(session);
const db = require('./db');
const C = require('./constants');
const { formatPhone } = require('./phone');
const A = require('./access');
const S = require('./security');
const SRC = require('./sources');

function createApp() {
  const app = express();
  app.set('view engine', 'ejs');
  app.set('views', path.join(__dirname, '..', 'views'));
  app.set('trust proxy', 1);

  app.use(express.static(path.join(__dirname, '..', 'public')));
  app.use(express.urlencoded({ extended: false }));
  app.use(express.json());

  app.use(
    session({
      store: new PgStore({ pool: db.pool, tableName: 'session' }),
      secret: process.env.SESSION_SECRET || 'dev-secret-degistir',
      resave: false,
      saveUninitialized: false,
      cookie: {
        httpOnly: true,
        sameSite: 'lax',
        secure: process.env.NODE_ENV === 'production',
        maxAge: 1000 * 60 * 60 * 12, // 12 saat
      },
    })
  );

  // Oturumdaki kullanıcıyı her istekte veritabanından yükle.
  // Pasife alınan kullanıcı bir sonraki isteğinde otomatik çıkış yapar.
  app.use(async (req, res, next) => {
    try {
      req.user = null;
      if (req.session.userId) {
        const { rows } = await db.query(
          `SELECT u.id, u.organization_id, u.branch_id, u.full_name, u.email, u.role, u.status, u.can_post_feed, u.totp_enabled,
                  o.name AS org_name, ${A.USER_BRANCH_NAMES} AS branch_name, ${A.USER_BRANCH_IDS} AS branch_ids
             FROM users u JOIN organizations o ON o.id = u.organization_id
             LEFT JOIN branches b ON b.id = u.branch_id
            WHERE u.id = $1`,
          [req.session.userId]
        );
        const u = rows[0];
        if (u && u.status === 'active') req.user = u;
        else req.session.userId = null;
      }
      // Canlıda genel yönetici iki adımlı doğrulamayı açmadan başka sayfaya geçemez
      if (req.user && req.user.role === 'admin' && !req.user.totp_enabled && S.adminTwoFactorRequired()
          && !['/account/2fa', '/logout'].includes(req.path)) {
        return res.redirect('/account/2fa');
      }
      next();
    } catch (e) {
      next(e);
    }
  });

  // Basit CSRF koruması: her formda oturuma bağlı bir token.
  app.use((req, res, next) => {
    if (!req.session.csrf) req.session.csrf = crypto.randomBytes(24).toString('hex');
    res.locals.csrf = req.session.csrf;
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
      const token = (req.body && req.body._csrf) || req.query._csrf || req.get('x-csrf-token');
      if (token !== req.session.csrf) return res.status(403).send('Geçersiz form anahtarı. Sayfayı yenileyip tekrar deneyin.');
    }
    next();
  });

  app.use((req, res, next) => {
    req.sources = [];
    res.locals.sources = [];
    res.locals.sourceLabel = (k) => k;
    if (!req.user) return next();
    SRC.list(req.user.organization_id).then((list) => {
      req.sources = list;
      res.locals.sources = list;
      res.locals.sourceLabel = SRC.labelOf(list);
      next();
    }, next);
  });

  app.use((req, res, next) => {
    res.locals.user = req.user;
    res.locals.C = C;
    res.locals.A = require('./access');
    res.locals.F = require('./feed');
    res.locals.formatPhone = formatPhone;
    res.locals.fmtDate = fmtDate;
    res.locals.path = req.path;
    res.locals.flash = req.session.flash;
    res.locals.feedUnread = 0;
    res.locals.taskBadge = { overdue: 0, due: 0 };
    delete req.session.flash;
    if (!req.user || req.method !== 'GET' || req.path.startsWith('/api')) return next();
    Promise.all([require('./routes/feed').unreadCount(req.user), require('./routes/tasks').badge(req.user)]).then(([n, t]) => {
      res.locals.feedUnread = n;
      res.locals.taskBadge = t;
      next();
    }, next);
  });

  app.use(require('./routes/auth'));
  app.use(require('./routes/leads'));
  app.use(require('./routes/feed'));
  app.use(require('./routes/tasks'));
  app.use(require('./routes/enrollments'));
  app.use(require('./routes/kvkk'));
  app.use(require('./routes/dashboard'));
  app.use('/admin', require('./routes/admin'));
  app.use('/imports', require('./routes/imports'));

  app.get('/', (req, res) => res.redirect(req.user ? '/feed' : '/login'));

  app.use((req, res) => res.status(404).render('error', { title: 'Bulunamadı', message: 'Aradığınız sayfa bulunamadı.' }));
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    console.error(err);
    res.status(500).render('error', { title: 'Hata', message: 'Beklenmeyen bir hata oluştu.' });
  });

  return app;
}

const TZ = 'Europe/Istanbul';
function fmtDate(d, withTime = true) {
  if (!d) return '';
  const opts = { timeZone: TZ, day: '2-digit', month: '2-digit', year: 'numeric' };
  if (withTime) Object.assign(opts, { hour: '2-digit', minute: '2-digit' });
  return new Intl.DateTimeFormat('tr-TR', opts).format(new Date(d));
}

module.exports = { createApp };
