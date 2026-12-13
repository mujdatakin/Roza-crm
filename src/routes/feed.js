// Haber akışı: tüm şubelerin ortak panosu
const express = require('express');
const db = require('../db');
const A = require('../access');
const F = require('../feed');
const { requireLogin, forbid } = require('../auth');

const router = express.Router();
router.use('/feed', requireLogin);
const PAGE = 30;

// Görünürlük: tümüne açık gönderiler + kendi şubesine yazılanlar (genel yönetici hepsini görür)
function visibility(u, params) {
  params.push(u.organization_id);
  let sql = `p.organization_id = $${params.length} AND p.deleted_at IS NULL`;
  if (!A.isAdmin(u)) {
    params.push(A.branchIds(u));
    sql += ` AND (p.branch_id IS NULL OR p.branch_id = ANY($${params.length}))`;
  }
  return sql;
}

// Okunmamış duyuru sayısı (menüdeki rozet)
async function unreadCount(u) {
  const params = [];
  const vis = visibility(u, params);
  params.push(u.id);
  const { rows } = await db.query(
    `SELECT count(*)::int AS n FROM posts p, users me
      WHERE ${vis} AND p.kind IN ('announcement', 'message') AND me.id = $${params.length}
        AND (p.author_id IS NULL OR p.author_id <> me.id)
        AND (me.feed_seen_at IS NULL OR p.created_at > me.feed_seen_at)`,
    params
  );
  return rows[0].n;
}

// Bugün ve bu hafta (Pazartesi'den beri) şube bazında kesin kayıt sıralaması, Türkiye saatiyle
async function leaderboard(orgId) {
  const { rows } = await db.query(
    `WITH bounds AS (
       SELECT (date_trunc('day', now() AT TIME ZONE 'Europe/Istanbul') AT TIME ZONE 'Europe/Istanbul') AS day_start,
              (date_trunc('week', now() AT TIME ZONE 'Europe/Istanbul') AT TIME ZONE 'Europe/Istanbul') AS week_start)
     SELECT b.id, b.name, b.city, b.type,
            count(p.id) FILTER (WHERE p.created_at >= bounds.day_start)::int AS today,
            count(p.id) FILTER (WHERE p.created_at >= bounds.week_start)::int AS week
       FROM branches b CROSS JOIN bounds
       LEFT JOIN leads l ON l.branch_id = b.id
       LEFT JOIN posts p ON p.lead_id = l.id AND p.kind = 'enrollment' AND p.deleted_at IS NULL
      WHERE b.organization_id = $1 AND b.active
      GROUP BY b.id, b.name, b.city, b.type
      ORDER BY week DESC, today DESC, b.name`,
    [orgId]
  );
  return rows;
}

router.get('/feed', async (req, res, next) => {
  try {
    const u = req.user;
    const params = [];
    const where = [visibility(u, params)];
    const f = req.query;
    if (['enrollment', 'announcement', 'message'].includes(f.kind)) {
      params.push(f.kind);
      where.push(`p.kind = $${params.length}`);
    }
    if (F.TAGS.some((t) => t.key === f.tag)) {
      params.push(f.tag);
      where.push(`p.tag = $${params.length}`);
    }
    if (A.isAdmin(u) && f.branch) {
      // O şubeye yazılan duyurular + o şubenin kayıt duyuruları
      params.push(Number(f.branch) || 0);
      where.push(`(p.branch_id = $${params.length} OR EXISTS (SELECT 1 FROM leads l WHERE l.id = p.lead_id AND l.branch_id = $${params.length}))`);
    }
    const page = Math.max(1, Number(f.page) || 1);
    const { rows: posts } = await db.query(
      `SELECT p.*, a.full_name AS author_name, a.role AS author_role, b.name AS branch_name
         FROM posts p LEFT JOIN users a ON a.id = p.author_id LEFT JOIN branches b ON b.id = p.branch_id
        WHERE ${where.join(' AND ')}
        ORDER BY p.pinned DESC, p.created_at DESC
        LIMIT ${PAGE + 1} OFFSET ${(page - 1) * PAGE}`,
      params
    );
    const seenAt = (await db.query('SELECT feed_seen_at FROM users WHERE id = $1', [u.id])).rows[0].feed_seen_at;
    await db.query('UPDATE users SET feed_seen_at = now() WHERE id = $1', [u.id]);
    res.locals.feedUnread = 0;
    res.render('feed/index', {
      title: 'Haber Akışı',
      posts: posts.slice(0, PAGE),
      hasMore: posts.length > PAGE,
      page,
      seenAt,
      filters: f,
      board: await leaderboard(u.organization_id),
      branches: A.isAdmin(u) ? await A.branches(u.organization_id) : [],
      myBranches: A.isAdmin(u) ? [] : await A.ownBranches(u),
    });
  } catch (e) {
    next(e);
  }
});

// Duyuru yaz: genel yönetici tüm şubelere veya bir şubeye; şube müdürü yalnızca kendi şubesine
router.post('/feed', async (req, res, next) => {
  try {
    const u = req.user;
    // kind=message: başlıksız, etiketsiz düz mesaj (tebrik, motivasyon...). Aksi halde duyuru.
    const isMessage = req.body.kind === 'message';
    if (isMessage && !A.canPostMessage(u)) return forbid(res, 'Akışa mesaj yazma yetkiniz kapalı. Yöneticinizle görüşün.');
    if (!isMessage && !A.canDistribute(u)) return forbid(res, 'Duyuruyu yalnızca yönetici ve şube müdürleri yazabilir.');
    const title = isMessage ? '' : String(req.body.title || '').trim().slice(0, 200);
    const body = String(req.body.body || '').trim().slice(0, 5000);
    const tag = isMessage ? null : F.TAGS.some((t) => t.key === req.body.tag) ? req.body.tag : 'general';
    let branchId = null;
    if (A.isManager(u)) {
      // Müdür yalnızca kendi şube(ler)ine yazar
      const want = Number(req.body.branch_id) || u.branch_id;
      branchId = A.inBranches(u, want) ? want : u.branch_id;
    } else if (!A.isAdmin(u)) {
      // Danışman: tüm şubelere ya da bağlı olduğu bir şubeye
      const want = req.body.branch_id === 'own' ? u.branch_id : Number(req.body.branch_id) || null;
      branchId = want && A.inBranches(u, want) ? want : null;
    } else if (req.body.branch_id) {
      const br = (await A.branches(u.organization_id)).find((b) => b.id === Number(req.body.branch_id));
      if (!br) {
        req.session.flash = 'Şube geçersiz.';
        return res.redirect('/feed');
      }
      branchId = br.id;
    }
    if (!body) {
      req.session.flash = 'Mesaj boş olamaz.';
      return res.redirect('/feed');
    }
    const pinned = !isMessage && A.isAdmin(u) && req.body.pinned === '1';
    await db.query(
      `INSERT INTO posts (organization_id, branch_id, author_id, kind, tag, title, body, pinned)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [u.organization_id, branchId, u.id, isMessage ? 'message' : 'announcement', tag, title || null, body, pinned]
    );
    req.session.flash = isMessage ? 'Mesaj gönderildi.' : 'Duyuru yayınlandı.';
    res.redirect('/feed');
  } catch (e) {
    next(e);
  }
});

async function managedPost(req, res) {
  const { rows } = await db.query(
    `SELECT * FROM posts WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL`,
    [Number(req.params.id) || 0, req.user.organization_id]
  );
  const p = rows[0];
  const u = req.user;
  // Genel yönetici her gönderiyi, müdür yalnızca kendi yazdığı duyuruyu yönetir.
  if (!p || !(A.isAdmin(u) || (p.kind !== 'enrollment' && p.author_id === u.id))) {
    forbid(res, 'Bu gönderi üzerinde yetkiniz yok.');
    return null;
  }
  return p;
}

router.post('/feed/:id/pin', async (req, res, next) => {
  try {
    if (!A.isAdmin(req.user)) return forbid(res, 'Sabitleme yalnızca genel yöneticiler içindir.');
    const p = await managedPost(req, res);
    if (!p) return;
    await db.query('UPDATE posts SET pinned = NOT pinned WHERE id = $1', [p.id]);
    res.redirect('/feed');
  } catch (e) {
    next(e);
  }
});

// Gönderiyi akıştan kaldır (veritabanında kalır, sadece gizlenir)
router.post('/feed/:id/hide', async (req, res, next) => {
  try {
    const p = await managedPost(req, res);
    if (!p) return;
    await db.query('UPDATE posts SET deleted_at = now(), pinned = false WHERE id = $1', [p.id]);
    req.session.flash = 'Gönderi akıştan kaldırıldı.';
    res.redirect('/feed');
  } catch (e) {
    next(e);
  }
});

module.exports = router;
module.exports.unreadCount = unreadCount;
