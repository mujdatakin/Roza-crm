// Yönetici paneli: görüşme ve kesin kayıt sayıları, danışman ve şube performansı, program talep dağılımı.
//  admin      : tüm şubeler (şube filtresi seçilebilir)
//  manager    : bağlı olduğu şubeler
//  consultant : sadece kendi özet istatistikleri
// Dönüşüm oranı (karar A6): dönemde gelen (oluşturulan) adaylardan bugün kesin kayıt olmuş olanların oranı.
const express = require('express');
const db = require('../db');
const A = require('../access');
const { requireLogin } = require('../auth');

const router = express.Router();
const TZ = 'Europe/Istanbul';
const PERIODS = [
  { key: 'today', label: 'Bugün' },
  { key: 'week', label: 'Bu hafta' },
  { key: 'month', label: 'Bu ay' },
  { key: 'last30', label: 'Son 30 gün' },
  { key: 'custom', label: 'Tarih aralığı' },
];
const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || '')) && !Number.isNaN(Date.parse(s));

// Dönem sınırları SQL ifadesi olarak ($2 = başlangıç tarihi, $3 = bitiş tarihi [dahil], Türkiye saati)
function periodDates(q) {
  const today = new Date(Date.now() + 3 * 3600000).toISOString().slice(0, 10); // Türkiye saati (UTC+3)
  const d = new Date(today + 'T00:00:00Z');
  const fmt = (x) => x.toISOString().slice(0, 10);
  let from = today, to = today, key = PERIODS.some((p) => p.key === q.p) ? q.p : 'month';
  if (key === 'week') { const w = new Date(d); w.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7)); from = fmt(w); }
  else if (key === 'month') from = today.slice(0, 8) + '01';
  else if (key === 'last30') { const w = new Date(d); w.setUTCDate(d.getUTCDate() - 29); from = fmt(w); }
  else if (key === 'custom') {
    if (isDate(q.from) && isDate(q.to) && q.from <= q.to) { from = q.from; to = q.to; } else key = 'month', from = today.slice(0, 8) + '01';
  }
  return { key, from, to };
}

// Kapsam: hangi şubeler / hangi kullanıcı
function scopeOf(u, q) {
  if (A.isAdmin(u)) {
    const b = Number(q.branch) || null;
    return { branchIds: b ? [b] : null, userId: null, branch: b };
  }
  if (A.isManager(u)) {
    const b = Number(q.branch) || null;
    const mine = A.branchIds(u);
    return { branchIds: b && mine.includes(b) ? [b] : mine, userId: null, branch: b && mine.includes(b) ? b : null };
  }
  return { branchIds: null, userId: u.id, branch: null };
}

router.get('/dashboard', requireLogin, async (req, res, next) => {
  try {
    const u = req.user;
    const period = periodDates(req.query);
    const scope = scopeOf(u, req.query);
    // $1 org, $2 from, $3 to, $4 branchIds (null = hepsi), $5 userId (null = hepsi)
    const P = [u.organization_id, period.from, period.to, scope.branchIds, scope.userId];
    const inPeriod = (col) => `${col} >= ($2::date::timestamp AT TIME ZONE '${TZ}') AND ${col} < (($3::date + 1)::timestamp AT TIME ZONE '${TZ}')`;
    const leadScope = `l.organization_id = $1 AND ($4::int[] IS NULL OR l.branch_id = ANY($4)) AND ($5::int IS NULL OR l.assigned_user_id = $5)`;
    const noteScope = `i.organization_id = $1 AND i.kind = 'note' AND ($4::int[] IS NULL OR l.branch_id = ANY($4)) AND ($5::int IS NULL OR i.user_id = $5)`;
    const enrScope = `e.organization_id = $1 AND ($4::int[] IS NULL OR e.branch_id = ANY($4)) AND ($5::int IS NULL OR e.consultant_id = $5)`;

    // Günlük / haftalık / aylık toplamlar (dönem seçiminden bağımsız)
    const { rows: [fixed] } = await db.query(
      `WITH b AS (SELECT date_trunc('day', now() AT TIME ZONE '${TZ}') AS d, date_trunc('week', now() AT TIME ZONE '${TZ}') AS w,
                         date_trunc('month', now() AT TIME ZONE '${TZ}') AS m
                  WHERE $2::date IS NOT NULL AND $3::date IS NOT NULL)
       SELECT
         (SELECT count(*) FILTER (WHERE i.occurred_at >= (b.d AT TIME ZONE '${TZ}')) FROM interactions i JOIN leads l ON l.id = i.lead_id WHERE ${noteScope} AND i.occurred_at >= (b.m AT TIME ZONE '${TZ}') - interval '7 days')::int AS calls_day,
         (SELECT count(*) FILTER (WHERE i.occurred_at >= (b.w AT TIME ZONE '${TZ}')) FROM interactions i JOIN leads l ON l.id = i.lead_id WHERE ${noteScope} AND i.occurred_at >= (b.m AT TIME ZONE '${TZ}') - interval '7 days')::int AS calls_week,
         (SELECT count(*) FILTER (WHERE i.occurred_at >= (b.m AT TIME ZONE '${TZ}')) FROM interactions i JOIN leads l ON l.id = i.lead_id WHERE ${noteScope} AND i.occurred_at >= (b.m AT TIME ZONE '${TZ}') - interval '7 days')::int AS calls_month,
         (SELECT count(*) FILTER (WHERE e.created_at >= (b.d AT TIME ZONE '${TZ}')) FROM enrollments e WHERE ${enrScope} AND e.created_at >= (b.m AT TIME ZONE '${TZ}') - interval '7 days')::int AS enr_day,
         (SELECT count(*) FILTER (WHERE e.created_at >= (b.w AT TIME ZONE '${TZ}')) FROM enrollments e WHERE ${enrScope} AND e.created_at >= (b.m AT TIME ZONE '${TZ}') - interval '7 days')::int AS enr_week,
         (SELECT count(*) FILTER (WHERE e.created_at >= (b.m AT TIME ZONE '${TZ}')) FROM enrollments e WHERE ${enrScope} AND e.created_at >= (b.m AT TIME ZONE '${TZ}') - interval '7 days')::int AS enr_month
       FROM b`, P);

    // Seçilen dönem
    const { rows: [kpi] } = await db.query(
      `SELECT
         (SELECT count(*) FROM leads l WHERE ${leadScope} AND ${inPeriod('l.created_at')})::int AS new_leads,
         (SELECT count(*) FROM leads l WHERE ${leadScope} AND ${inPeriod('l.created_at')} AND l.status = 'enrolled')::int AS cohort_enrolled,
         (SELECT count(*) FROM interactions i JOIN leads l ON l.id = i.lead_id WHERE ${noteScope} AND ${inPeriod('i.occurred_at')})::int AS calls,
         (SELECT count(DISTINCT i.lead_id) FROM interactions i JOIN leads l ON l.id = i.lead_id WHERE ${noteScope} AND ${inPeriod('i.occurred_at')})::int AS called_leads,
         (SELECT count(*) FROM enrollments e WHERE ${enrScope} AND ${inPeriod('e.created_at')})::int AS enrollments,
         (SELECT count(*) FROM leads l WHERE ${leadScope} AND l.assigned_user_id IS NULL)::int AS pool,
         (SELECT count(*) FROM tasks t WHERE t.organization_id = $1 AND t.status = 'pending' AND t.due_at < now()
             AND ($4::int[] IS NULL OR t.branch_id = ANY($4)) AND ($5::int IS NULL OR t.assigned_user_id = $5))::int AS overdue`, P);

    // Danışman performansı (dönemde etkinliği olan ya da kapsamda aktif olan herkes)
    const { rows: people } = scope.userId ? { rows: [] } : await db.query(
      `WITH us AS (
         SELECT u.id, u.full_name, u.role, u.status FROM users u
          WHERE u.organization_id = $1 AND u.role <> 'admin' AND ($5::int IS NULL OR u.id = $5)
            AND ($4::int[] IS NULL OR u.branch_id = ANY($4) OR EXISTS (SELECT 1 FROM user_branches ub WHERE ub.user_id = u.id AND ub.branch_id = ANY($4))))
       SELECT us.*,
         (SELECT count(*) FROM interactions i JOIN leads l ON l.id = i.lead_id WHERE ${noteScope} AND i.user_id = us.id AND ${inPeriod('i.occurred_at')})::int AS calls,
         (SELECT count(DISTINCT i.lead_id) FROM interactions i JOIN leads l ON l.id = i.lead_id WHERE ${noteScope} AND i.user_id = us.id AND ${inPeriod('i.occurred_at')})::int AS called_leads,
         (SELECT count(*) FROM enrollments e WHERE ${enrScope} AND e.consultant_id = us.id AND ${inPeriod('e.created_at')})::int AS enrollments,
         (SELECT count(*) FROM leads l WHERE ${leadScope} AND l.assigned_user_id = us.id AND ${inPeriod('l.created_at')})::int AS new_leads,
         (SELECT count(*) FROM leads l WHERE ${leadScope} AND l.assigned_user_id = us.id AND ${inPeriod('l.created_at')} AND l.status = 'enrolled')::int AS cohort_enrolled,
         (SELECT count(*) FROM tasks t WHERE t.assigned_user_id = us.id AND t.status = 'pending' AND t.due_at < now())::int AS overdue
       FROM us`, P);
    const team = people
      .filter((p) => p.status === 'active' || p.calls || p.enrollments || p.new_leads)
      .sort((a, b) => b.enrollments - a.enrollments || b.calls - a.calls || a.full_name.localeCompare(b.full_name, 'tr'));

    // Şube özeti (yönetici ve müdür)
    const { rows: branchRows } = scope.userId ? { rows: [] } : await db.query(
      `SELECT b.id, b.name, b.city, b.type,
         (SELECT count(*) FROM leads l WHERE l.organization_id = $1 AND l.branch_id = b.id AND ${inPeriod('l.created_at')})::int AS new_leads,
         (SELECT count(*) FROM leads l WHERE l.organization_id = $1 AND l.branch_id = b.id AND ${inPeriod('l.created_at')} AND l.status = 'enrolled')::int AS cohort_enrolled,
         (SELECT count(*) FROM interactions i JOIN leads l ON l.id = i.lead_id WHERE i.kind = 'note' AND l.branch_id = b.id AND ${inPeriod('i.occurred_at')})::int AS calls,
         (SELECT count(*) FROM enrollments e WHERE e.branch_id = b.id AND ${inPeriod('e.created_at')})::int AS enrollments,
         (SELECT count(*) FROM leads l WHERE l.branch_id = b.id AND l.assigned_user_id IS NULL)::int AS pool
       FROM branches b WHERE b.organization_id = $1 AND b.active AND ($4::int[] IS NULL OR b.id = ANY($4)) AND $5::int IS NULL
       ORDER BY b.city COLLATE "tr-TR-x-icu" NULLS LAST, b.type, b.name COLLATE "tr-TR-x-icu"`, P);

    // Program talep dağılımı: dönemde gelen adayların ilgilendiği program
    const { rows: programs } = await db.query(
      `SELECT COALESCE(p.name, 'Belirtilmemiş') AS name, count(*)::int AS n, count(*) FILTER (WHERE l.status = 'enrolled')::int AS enrolled
         FROM leads l LEFT JOIN programs p ON p.id = l.program_id
        WHERE ${leadScope} AND ${inPeriod('l.created_at')}
        GROUP BY 1 ORDER BY n DESC, name`, P);

    res.render('dashboard/index', {
      title: A.isAdmin(u) || A.isManager(u) ? 'Yönetici Paneli' : 'Özetim',
      PERIODS, period, scope, fixed, kpi, team, branchRows, programs,
      filterBranches: A.isAdmin(u) ? await A.branches(u.organization_id) : A.isManager(u) ? await A.ownBranches(u) : [],
      pct: (a, b) => (b ? Math.round((a / b) * 1000) / 10 : null),
    });
  } catch (e) {
    next(e);
  }
});

module.exports = router;
module.exports.periodDates = periodDates;
