const express = require('express');
const db = require('../db');
const C = require('../constants');
const { normalizePhone } = require('../phone');
const { requireLogin, forbid } = require('../auth');
const A = require('../access');
const SRC = require('../sources');
const K = require('../kvkk');
const { postEnrollment } = require('../feed');
const T = require('../tasks');
const E = require('../enrollment');
const { isAdmin } = A;

const router = express.Router();
router.use(['/leads', '/api'], requireLogin);

// datetime-local alanı saat dilimi taşımaz; Türkiye saati (UTC+3, yaz saati yok) kabul ediyoruz.
function parseLocalDateTime(v) {
  if (!v) return null;
  const m = String(v).match(/^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})$/);
  if (!m) return undefined; // geçersiz
  const d = new Date(`${m[1]}T${m[2]}:00+03:00`);
  return isNaN(d) ? undefined : d;
}
function toLocalInput(d) {
  if (!d) return '';
  const t = new Date(new Date(d).getTime() + 3 * 3600 * 1000);
  return t.toISOString().slice(0, 16);
}

async function getPrograms(orgId, includeId) {
  const { rows } = await db.query(
    `SELECT id, name FROM programs WHERE organization_id = $1 AND (active OR id = $2) ORDER BY name`,
    [orgId, includeId || 0]
  );
  return rows.map((p) => ({ ...p, is_yks: C.isYksProgram(p.name), kind: C.programKind(p.name) }));
}

// Veli telefonuna göre kurum içinde mevcut kaydı bul (mükerrer kontrolü). Aynı veli = aynı aile;
// ailenin asıl kaydı döner, family = ailedeki tüm öğrencilerin adları.
async function findDuplicate(orgId, phone, excludeLeadId) {
  const { rows } = await db.query(
    `SELECT l.id, l.full_name, l.status, l.assigned_user_id, l.branch_id, u.full_name AS consultant_name, b.name AS branch_name,
            (SELECT max(occurred_at) FROM interactions i WHERE i.lead_id = l.id AND i.kind = 'note') AS last_interaction_at
       FROM leads l LEFT JOIN users u ON u.id = l.assigned_user_id LEFT JOIN branches b ON b.id = l.branch_id
      WHERE l.organization_id = $1 AND l.phone = $2
        -- Aynı aile (asıl kayıt + kardeşleri) kendi içinde mükerrer sayılmaz
        AND COALESCE(l.sibling_of, l.id) <> COALESCE((SELECT COALESCE(x.sibling_of, x.id) FROM leads x WHERE x.id = $3), 0)
      ORDER BY l.sibling_of NULLS FIRST, l.id`,
    [orgId, phone, excludeLeadId || 0]
  );
  if (!rows.length) return null;
  return { ...rows[0], family: rows.map((r) => r.full_name) };
}

// Aynı ailede aynı adlı öğrenci var mı (büyük/küçük harf ve boşluk farkı önemsiz)
const nameKey = (s) => String(s || '').toLocaleLowerCase('tr-TR').replace(/\s+/g, ' ').trim();
const sameStudentInFamily = (dup, name) => dup.family.some((n) => nameKey(n) === nameKey(name));

function duplicateMessage(dup, fmtDate) {
  return (
    `Uyarı: Bu veli telefonu sistemde kayıtlıdır. Öğrenci: ${dup.family.join(', ')} | İlgili Danışman: ${dup.consultant_name || 'Atanmamış (havuzda)'}` +
    `${dup.branch_name ? ` (${dup.branch_name})` : ''} | ` +
    `Son Görüşme: ${dup.last_interaction_at ? fmtDate(dup.last_interaction_at) : '-'} | Durum: ${C.statusLabel(dup.status)}`
  );
}

const canAccess = A.canSeeLead;

// Mükerrer telefon kontrolü (form yazılırken anlık çağrılır)
router.get('/api/phone-check', async (req, res, next) => {
  try {
    const phone = normalizePhone(req.query.phone);
    if (!phone) return res.json({ valid: false });
    const dup = await findDuplicate(req.user.organization_id, phone, Number(req.query.exclude) || 0);
    if (!dup) return res.json({ valid: true, exists: false });
    res.json({
      valid: true,
      exists: true,
      message: duplicateMessage(dup, res.locals.fmtDate),
      leadId: canAccess(req.user, { ...dup, organization_id: req.user.organization_id }) ? dup.id : null,
      // "Sahibine bildir": kayıt başkasındaysa (veya havuzdaysa) sorumluya görev düşer
      notifyId: dup.assigned_user_id !== req.user.id ? dup.id : null,
      // Aynı velinin başka bir çocuğu kardeş kaydı olarak açılabilir (aynı adlı öğrenci açılamaz)
      canSibling: true,
    });
  } catch (e) {
    next(e);
  }
});

// Mükerrer uyarısındaki "Sahibine bildir": kaydın sorumlusuna (havuzdaysa şube müdürüne) hemen görev düşer,
// aday geçmişine sistem notu yazılır. Aynı kişi aynı aday için günde bir kez bildirebilir.
router.post('/leads/:id/notify-owner', async (req, res, next) => {
  const u = req.user;
  const json = req.accepts(['html', 'json']) === 'json';
  const done = (status, message) => (json ? res.status(status).json({ message }) : ((req.session.flash = message), res.redirect('back')));
  try {
    const { rows: [lead] } = await db.query(
      `SELECT l.id, l.full_name, l.phone, l.status, l.branch_id, l.assigned_user_id, l.program_id, o.full_name AS owner_name
         FROM leads l LEFT JOIN users o ON o.id = l.assigned_user_id AND o.status = 'active'
        WHERE l.id = $1 AND l.organization_id = $2`, [Number(req.params.id) || 0, u.organization_id]);
    if (!lead) return done(404, 'Kayıt bulunamadı.');
    if (lead.assigned_user_id === u.id) return done(400, 'Bu kayıt zaten sizde.');
    let ownerId = lead.owner_name ? lead.assigned_user_id : null;
    if (!ownerId) {
      const { rows } = await db.query(
        `SELECT u.id FROM users u WHERE u.organization_id = $1 AND u.status = 'active' AND u.role = 'manager'
            AND (u.branch_id = $2 OR EXISTS (SELECT 1 FROM user_branches ub WHERE ub.user_id = u.id AND ub.branch_id = $2))
          ORDER BY u.id LIMIT 1`, [u.organization_id, lead.branch_id]);
      ownerId = rows[0] ? rows[0].id : null;
    }
    if (!ownerId) return done(422, 'Bu kaydın bildirim alacak sorumlusu yok. Yöneticinizle görüşün.');
    const marker = `Sahibine bildir: ${u.full_name}`;
    const { rows: recent } = await db.query(
      `SELECT 1 FROM interactions WHERE lead_id = $1 AND kind = 'system' AND note LIKE $2 AND occurred_at > now() - interval '1 day'`,
      [lead.id, marker + '%']);
    if (recent.length) return done(200, 'Bu kayıt için bugün zaten bildirim gönderdiniz.');
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO interactions (organization_id, lead_id, user_id, status, note, kind) VALUES ($1,$2,$3,$4,$5,'system')`,
        [u.organization_id, lead.id, u.id, lead.status, `${marker} — aday bu numarayla tekrar iletişime geçti.`]);
      await client.query(
        `INSERT INTO tasks (organization_id, branch_id, assigned_user_id, created_by_user_id, lead_id, lead_name, phone, program_id, due_at, description)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8, now(), $9)`,
        [u.organization_id, lead.branch_id, ownerId, u.id, lead.id, lead.full_name, lead.phone, lead.program_id,
          `${u.full_name} bildirdi: aday bu numarayla tekrar iletişime geçti, geri arayın.`]);
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
    done(200, 'Kaydın sorumlusuna bildirildi, görevlerine eklendi.');
  } catch (e) {
    next(e);
  }
});

// Yeni aday formundaki şube seçenekleri: yönetici hepsi; birden çok şubeli kişi kendi şubeleri; tek şubeli kişi seçim yapmaz
async function formBranches(u) {
  if (isAdmin(u)) return A.branches(u.organization_id);
  return A.branchIds(u).length > 1 ? A.ownBranches(u) : [];
}

// Liste filtresi (liste ve toplu dağıtım aynı filtreyi kullanır)
function buildLeadFilter(u, query) {
  const where = [];
  const params = [];
  A.scopeLeads(u, where, params);
  const add = (sql, v) => { params.push(v); where.push(sql.replace('?', `$${params.length}`)); };
  const q = String(query.q || '').trim();
  if (q) {
    const digits = q.replace(/\D/g, '');
    params.push(`%${q}%`);
    let cond = `l.full_name ILIKE $${params.length} OR l.parent_name ILIKE $${params.length}`;
    if (digits.length >= 3) {
      params.push(`%${digits.replace(/^0/, '')}%`);
      cond += ` OR l.phone LIKE $${params.length} OR l.student_phone LIKE $${params.length}`;
    }
    where.push(`(${cond})`);
  }
  if (query.status && C.isStatus(query.status)) add('l.status = ?', query.status);
  if (query.source) add('l.source = ?', String(query.source));
  if (query.grade) add('l.grade = ?', String(query.grade));
  if (query.program) add('l.program_id = ?', Number(query.program) || 0);
  if (query.batch) add('l.import_batch_id = ?', Number(query.batch) || 0);
  // Kayıt tarihi aralığı (Türkiye saatiyle gün bazında)
  const isDay = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) && !Number.isNaN(Date.parse(v));
  if (isDay(query.from)) add(`l.created_at >= (?::date::timestamp AT TIME ZONE 'Europe/Istanbul')`, query.from);
  if (isDay(query.to)) add(`l.created_at < ((?::date + 1)::timestamp AT TIME ZONE 'Europe/Istanbul')`, query.to);
  if (query.never_called === '1') where.push(`NOT EXISTS (SELECT 1 FROM interactions i WHERE i.lead_id = l.id AND i.kind = 'note')`);
  if (A.canDistribute(u) && query.consultant === 'none') where.push('l.assigned_user_id IS NULL');
  else if (A.canDistribute(u) && query.consultant) add('l.assigned_user_id = ?', Number(query.consultant) || 0);
  if (A.canDistribute(u) && query.branch) add('l.branch_id = ?', Number(query.branch) || 0);
  return { where: where.join(' AND '), params };
}

const PAGE_SIZE = 50;

router.get('/leads', async (req, res, next) => {
  try {
    const u = req.user;
    const { where, params } = buildLeadFilter(u, req.query);
    const page = Math.max(1, Number(req.query.page) || 1);
    const { rows: [{ total }] } = await db.query(`SELECT count(*)::int AS total FROM leads l WHERE ${where}`, params);
    const { rows: leads } = await db.query(
      `SELECT l.*, p.name AS program_name, u.full_name AS consultant_name, b.name AS branch_name,
              (SELECT max(occurred_at) FROM interactions i WHERE i.lead_id = l.id AND i.kind = 'note') AS last_interaction_at
         FROM leads l
         LEFT JOIN programs p ON p.id = l.program_id
         LEFT JOIN users u ON u.id = l.assigned_user_id
         LEFT JOIN branches b ON b.id = l.branch_id
        WHERE ${where}
        ORDER BY l.updated_at DESC, l.id DESC
        LIMIT ${PAGE_SIZE} OFFSET ${(page - 1) * PAGE_SIZE}`,
      params
    );
    let batches = [];
    if (A.canDistribute(u)) {
      ({ rows: batches } = await db.query(
        `SELECT id, name FROM import_batches WHERE organization_id = $1 AND status = 'done' ORDER BY created_at DESC LIMIT 50`,
        [u.organization_id]
      ));
    }
    const qs = (extra) => {
      const o = { ...req.query, ...extra };
      return Object.entries(o).filter(([, v]) => v !== '' && v !== undefined).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');
    };
    res.render('leads/index', {
      title: 'Adaylar',
      leads,
      total,
      page,
      pages: Math.max(1, Math.ceil(total / PAGE_SIZE)),
      qs,
      filters: req.query,
      batches,
      programs: await getPrograms(u.organization_id),
      consultants: A.canDistribute(u) ? await A.assignableUsers(u) : [],
      branches: isAdmin(u) ? await A.branches(u.organization_id) : A.isManager(u) && A.branchIds(u).length > 1 ? await A.ownBranches(u) : [],
    });
  } catch (e) {
    next(e);
  }
});

const FILTER_KEYS = ['q', 'status', 'source', 'grade', 'program', 'batch', 'never_called', 'consultant', 'branch', 'from', 'to'];
const asArray = (v) => (v === undefined || v === '' ? [] : Array.isArray(v) ? v : [v]);

// Dağıtım (yönetici ve şube müdürü). Üç yol:
//  mode=selected : işaretlenen adayları tek kişiye (veya havuza) ver
//  mode=equal    : filtredeki tüm adayları seçilen kişilere sırayla eşit dağıt
//  mode=counts   : filtredeki adaylardan her kişiye girilen sayı kadar ver (kalanlar değişmez)
router.post('/leads/assign', async (req, res, next) => {
  const u = req.user;
  try {
    if (!A.canDistribute(u)) return forbid(res, 'Dağıtım yalnızca yönetici ve şube müdürleri içindir.');
    const filters = {};
    for (const k of FILTER_KEYS) if (req.body[k]) filters[k] = req.body[k];
    const ret = String(req.body.return_to || '');
    const back = /^\/leads\/\d+$/.test(ret) ? ret : '/leads?' + new URLSearchParams(filters).toString();
    const fail = (msg) => { req.session.flash = msg; res.redirect(back); };
    const allowed = await A.assignableUsers(u);
    const byId = new Map(allowed.map((x) => [x.id, x]));
    const mode = req.body.mode;

    const where = [];
    let params = [];
    if (mode === 'selected') {
      A.scopeLeads(u, where, params);
      params.push(asArray(req.body.ids).map(Number).filter(Boolean));
      where.push(`l.id = ANY($${params.length})`);
    } else {
      const f = buildLeadFilter(u, filters);
      where.push(f.where);
      params = f.params;
    }

    let targetBranch = null;
    let plan; // (lead) => { to, branch } | null
    if (mode === 'selected') {
      const t = req.body.target;
      if (t === 'pool') {
        if (isAdmin(u) && req.body.target_branch) {
          const br = (await A.branches(u.organization_id)).find((b) => b.id === Number(req.body.target_branch));
          if (!br) return fail('Şube geçersiz.');
          targetBranch = br.id;
        }
        plan = (l) => ({ to: null, branch: targetBranch || l.branch_id });
      } else {
        const target = byId.get(Number(t));
        if (!target) return fail('Atanacak kişiyi seçin.');
        plan = (l) => ({ to: target.id, branch: A.targetBranch(target, l.branch_id) });
      }
    } else if (mode === 'equal') {
      const users = asArray(req.body.user_ids).map(Number).map((id) => byId.get(id)).filter(Boolean);
      if (!users.length) return fail('Dağıtım için en az bir kişi seçin.');
      let i = 0;
      plan = (l) => { const t = users[i++ % users.length]; return { to: t.id, branch: A.targetBranch(t, l.branch_id) }; };
    } else if (mode === 'counts') {
      const quota = [];
      for (const x of allowed) {
        const n = parseInt(req.body[`count_${x.id}`], 10);
        if (n > 0) quota.push({ user: x, n });
      }
      if (!quota.length) return fail('En az bir kişiye adet girin.');
      let qi = 0;
      plan = (l) => {
        while (qi < quota.length && quota[qi].n === 0) qi++;
        if (qi >= quota.length) return null;
        quota[qi].n--;
        return { to: quota[qi].user.id, branch: A.targetBranch(quota[qi].user, l.branch_id) };
      };
    } else return fail('Geçersiz işlem.');

    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      const { rows: leads } = await client.query(
        `SELECT l.id, l.status, l.assigned_user_id, l.branch_id FROM leads l WHERE ${where.join(' AND ')} ORDER BY l.id FOR UPDATE`,
        params
      );
      if (!leads.length) {
        await client.query('ROLLBACK');
        return fail('Seçili aday yok.');
      }
      const changes = [];
      let touched = 0;
      for (const l of leads) {
        const p = plan(l);
        if (!p) break;
        touched++;
        // Müdür şubesi dışına taşıyamaz (assignableUsers zaten şubeyle sınırlı; bu ek güvence).
        if (A.isManager(u) && !A.inBranches(u, p.branch)) continue;
        if (p.to !== l.assigned_user_id || p.branch !== l.branch_id) changes.push({ ...l, to: p.to, newBranch: p.branch });
      }
      if (changes.length) {
        await client.query(
          `UPDATE leads l SET assigned_user_id = t.uid, branch_id = t.bid, updated_at = now()
             FROM unnest($1::int[], $2::int[], $3::int[]) AS t(id, uid, bid) WHERE l.id = t.id`,
          [changes.map((c) => c.id), changes.map((c) => c.to), changes.map((c) => c.newBranch)]
        );
        await T.moveReminderTasks(client, changes.map((c) => c.id), changes.map((c) => c.to));
        const brNames = new Map((await A.branches(u.organization_id, { activeOnly: false })).map((b) => [b.id, b.name]));
        await client.query(
          `INSERT INTO interactions (organization_id, lead_id, user_id, status, note, kind)
           SELECT $1, t.id, $2, t.status, t.note, 'system' FROM unnest($3::int[], $4::text[], $5::text[]) AS t(id, status, note)`,
          [u.organization_id, u.id, changes.map((c) => c.id), changes.map((c) => c.status),
            changes.map((c) => (c.to ? `Danışman ataması: ${byId.get(c.to).full_name}` : `Şube havuzuna alındı: ${brNames.get(c.newBranch) || '-'}`))]
        );
      }
      await client.query('COMMIT');
      req.session.flash = `${touched} aday işlendi, ${changes.length} adayın sorumlusu değişti.`;
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
    res.redirect(back);
  } catch (e) {
    next(e);
  }
});

router.get('/leads/new', async (req, res, next) => {
  try {
    res.render('leads/new', {
      title: 'Yeni Aday',
      values: { status: 'new', phone: req.query.phone || '', branch_id: req.user.branch_id },
      errors: {},
      programs: await getPrograms(req.user.organization_id),
      branches: await formBranches(req.user),
    });
  } catch (e) {
    next(e);
  }
});

function validateLead(body, sourceOk = () => true) {
  const errors = {};
  const values = {
    full_name: String(body.full_name || '').trim(),
    parent_name: String(body.parent_name || '').trim(),
    grade: body.grade || '',
    yks_field: body.yks_field || '',
    enroll_type: body.enroll_type || '',
    lessons: String(body.lessons || '').trim(),
    phone: String(body.phone || '').trim(),
    student_phone: String(body.student_phone || '').trim(),
    exam_language: body.exam_language || '',
    email: String(body.email || '').trim(),
    program_id: body.program_id ? Number(body.program_id) : null,
    source: body.source,
    status: body.status,
    note: String(body.note || '').trim(),
    next_call_at: body.next_call_at || '',
    kvkk_informed: body.kvkk_informed === '1',
    kvkk_channel: body.kvkk_channel || '',
    marketing_consent: body.marketing_consent === '1',
  };
  if (values.kvkk_informed && !C.KVKK_CHANNELS.some((c) => c.key === values.kvkk_channel)) errors.kvkk_channel = 'Aydınlatmanın yapıldığı kanalı seçin.';
  if (!values.kvkk_informed) values.kvkk_channel = '';
  if (!values.full_name) errors.full_name = 'Ad soyad zorunludur.';
  const phone = normalizePhone(values.phone);
  if (!values.phone) errors.phone = 'Veli cep telefonu zorunludur.';
  else if (!phone) errors.phone = 'Geçerli bir veli telefonu girin (ör. 0532 123 45 67).';
  const studentPhone = values.student_phone ? normalizePhone(values.student_phone) : null;
  if (values.student_phone && !studentPhone) errors.student_phone = 'Geçerli bir öğrenci telefonu girin (ör. 0532 123 45 67).';
  values.student_phone_n = studentPhone;
  if (values.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(values.email)) errors.email = 'E-posta geçersiz.';
  if (values.grade && !C.GRADES.some((g) => g.key === values.grade)) errors.grade = 'Sınıf geçersiz.';
  if (!sourceOk(values.source)) errors.source = 'Başvuru kaynağı seçin.';
  if (body.status !== undefined && !C.isStatus(values.status)) errors.status = 'Durum seçin.';
  const next = parseLocalDateTime(values.next_call_at);
  if (next === undefined) errors.next_call_at = 'Tarih geçersiz.';
  return { errors, values, phone, nextCallAt: next || null };
}

// Programın kuruma ait olduğunu ve programa bağlı alanların tutarlı olduğunu kontrol eder.
// YKS dışı programlarda YKS alanı ve TYT/YKS kayıt türleri temizlenir/engellenir.
const extraParams = (v) => [v.parent_name || null, v.grade || null, v.yks_field || null, v.enroll_type || null, v.lessons || null,
  v.student_phone_n || null, v.exam_language || null];

async function checkProgramFields(orgId, values, errors) {
  let program = null;
  if (values.program_id) {
    const { rows } = await db.query('SELECT id, name FROM programs WHERE id = $1 AND organization_id = $2', [values.program_id, orgId]);
    program = rows[0];
    if (!program) errors.program_id = 'Program geçersiz.';
  }
  const yks = program && C.isYksProgram(program.name);
  if (!yks) values.yks_field = '';
  // Sınıfa uymayan sınav programı seçilemez (LGS: 8. sınıf; YKS: 11, 12, mezun)
  const gradeErr = program && C.programGradeError(program.name, values.grade);
  if (gradeErr) errors.program_id = gradeErr;
  // Yabancı dil sınavında hangi dile hazırlandığı sorulur
  if (program && C.isLanguageProgram(program.name)) {
    if (!C.EXAM_LANGUAGES.some((x) => x.key === values.exam_language)) errors.exam_language = 'Hazırlandığı dili seçin.';
  } else values.exam_language = '';
  if (values.yks_field && !C.YKS_FIELDS.some((f) => f.key === values.yks_field)) errors.yks_field = 'Alan geçersiz.';
  if (values.enroll_type) {
    const t = C.ENROLL_TYPES.find((e) => e.key === values.enroll_type);
    if (!t) errors.enroll_type = 'Kayıt türü geçersiz.';
    else if (t.yksOnly && !yks) errors.enroll_type = `"${t.label}" yalnızca YKS programında seçilebilir.`;
  }
  if (!C.needsLessons(values.enroll_type)) values.lessons = '';
}

router.post('/leads', async (req, res, next) => {
  const u = req.user;
  try {
    const { errors, values, phone, nextCallAt } = validateLead(req.body, (k) => SRC.isValid(req.sources, k));
    await checkProgramFields(u.organization_id, values, errors);
    // Kesin kayıt için kayıt bilgileri gerekir: aday önce "Yeni Kayıt" olarak açılır, sonra kayıt formuna gidilir.
    const wantsEnroll = values.status === 'enrolled';
    if (wantsEnroll) values.status = 'new';
    // Şube: yönetici tüm şubelerden, birden çok şubeye bağlı kişi kendi şubelerinden seçer; tek şubeli kişide otomatik.
    let branchId = u.branch_id;
    const allBranches = await formBranches(u);
    if (allBranches.length) {
      values.branch_id = Number(req.body.branch_id) || null;
      branchId = allBranches.some((b) => b.id === values.branch_id) ? values.branch_id : null;
      if (!branchId) errors.branch_id = 'Şube seçin.';
    }
    let duplicate = null;
    let siblingOf = null;
    values.sibling_reason = String(req.body.sibling_reason || '').trim();
    values.sibling = req.body.sibling === '1';
    if (phone && !errors.phone) {
      const dup = await findDuplicate(u.organization_id, phone);
      // Aynı velinin başka bir çocuğu "kardeş kaydı" olarak açılır; aynı öğrenci ikinci kez açılamaz.
      if (dup && sameStudentInFamily(dup, values.full_name)) {
        duplicate = duplicateMessage(dup, res.locals.fmtDate) + ' — Bu öğrenci bu veli numarasıyla zaten kayıtlı.';
        values.sibling = false;
      } else if (dup && values.sibling) siblingOf = dup.id;
      else if (dup) duplicate = duplicateMessage(dup, res.locals.fmtDate);
    }
    if (Object.keys(errors).length || duplicate) {
      return res.status(422).render('leads/new', {
        title: 'Yeni Aday',
        values,
        errors,
        duplicate,
        programs: await getPrograms(u.organization_id),
        branches: allBranches,
      });
    }

    const client = await db.pool.connect();
    let leadId;
    try {
      await client.query('BEGIN');
      const { rows } = await client.query(
        `INSERT INTO leads (organization_id, full_name, phone, email, program_id, source, status,
                            assigned_user_id, created_by_user_id, next_call_at,
                            parent_name, grade, yks_field, enroll_type, lessons, student_phone, exam_language,
                            branch_id, sibling_of, sibling_reason,
                            kvkk_informed_at, kvkk_channel, marketing_consent, marketing_consent_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,
                 CASE WHEN $20 THEN now() END, $21, $22, CASE WHEN $22 THEN now() END) RETURNING id`,
        [u.organization_id, values.full_name, phone, values.email || null, values.program_id, values.source,
          values.status, u.id, nextCallAt, ...extraParams(values), branchId, siblingOf, siblingOf ? values.sibling_reason || null : null,
          values.kvkk_informed, values.kvkk_channel || null, values.marketing_consent]
      );
      leadId = rows[0].id;
      if (siblingOf) {
        await client.query(
          `INSERT INTO interactions (organization_id, lead_id, user_id, status, note, kind) VALUES ($1,$2,$3,$4,$5,'system')`,
          [u.organization_id, leadId, u.id, values.status, `Kardeş kaydı (aynı veli telefonu, aday #${siblingOf}).` + (values.sibling_reason ? ` Not: ${values.sibling_reason}` : '')]);
      }
      await client.query(
        `INSERT INTO interactions (organization_id, lead_id, user_id, status, note, next_call_at)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [u.organization_id, leadId, u.id, values.status, values.note || null, nextCallAt]
      );
      if (values.status === 'enrolled') await postEnrollment(client, leadId);
      if (nextCallAt) await T.setReminderTask(client, { leadId, dueAt: nextCallAt, actorId: u.id, note: values.note });
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      // Aynı anda iki kişi aynı numarayı kaydederse veritabanı kısıtı yakalar.
      if (e.code === '23505') {
        const dup = await findDuplicate(u.organization_id, phone);
        return res.status(422).render('leads/new', {
          title: 'Yeni Aday', values, errors,
          duplicate: dup ? duplicateMessage(dup, res.locals.fmtDate) : 'Bu veli telefonu sistemde kayıtlıdır.',
          programs: await getPrograms(u.organization_id),
          branches: allBranches,
        });
      }
      throw e;
    } finally {
      client.release();
    }
    if (wantsEnroll) {
      req.session.enrollStash = { leadId, note: '' };
      req.session.flash = 'Aday kaydedildi. Kesin kayıt için kayıt bilgilerini girin.';
      return res.redirect(`/leads/${leadId}/enroll`);
    }
    req.session.flash = 'Aday kaydedildi.';
    res.redirect(`/leads/${leadId}`);
  } catch (e) {
    next(e);
  }
});

async function loadLead(req, res) {
  const { rows } = await db.query(
    `SELECT l.*, p.name AS program_name, a.full_name AS consultant_name, a.status AS consultant_status,
            c.full_name AS creator_name, b.name AS batch_name, br.name AS branch_name
       FROM leads l
       LEFT JOIN import_batches b ON b.id = l.import_batch_id
       LEFT JOIN branches br ON br.id = l.branch_id
       LEFT JOIN programs p ON p.id = l.program_id
       LEFT JOIN users a ON a.id = l.assigned_user_id
       JOIN users c ON c.id = l.created_by_user_id
      WHERE l.id = $1 AND l.organization_id = $2`,
    [Number(req.params.id) || 0, req.user.organization_id]
  );
  const lead = rows[0];
  if (!lead) {
    res.status(404).render('error', { title: 'Bulunamadı', message: 'Aday bulunamadı.' });
    return null;
  }
  if (!canAccess(req.user, lead)) {
    forbid(res, 'Bu aday başka bir danışmana veya şubeye ait. Yalnızca yetkili olduğunuz kayıtları görebilirsiniz.');
    return null;
  }
  return lead;
}

async function renderLead(req, res, lead, extra = {}) {
  const { rows: interactions } = await db.query(
    `SELECT i.*, u.full_name AS user_name
       FROM interactions i JOIN users u ON u.id = i.user_id
      WHERE i.lead_id = $1
      ORDER BY i.occurred_at DESC, i.id DESC`,
    [lead.id]
  );
  const u = req.user;
  // Aynı velinin diğer çocukları (kardeş kayıtları)
  const { rows: sibs } = await db.query(
    `SELECT id, full_name, assigned_user_id, branch_id, organization_id FROM leads
      WHERE organization_id = $1 AND phone = $2 AND id <> $3 AND anonymized_at IS NULL ORDER BY id`,
    [lead.organization_id, lead.phone, lead.id]);
  const siblings = sibs.map((k) => ({ id: k.id, full_name: k.full_name, visible: canAccess(u, k) }));
  res.status(extra.statusCode || 200).render('leads/show', {
    siblings,
    title: lead.full_name,
    assignees: A.canDistribute(u) ? await A.assignableUsers(u, A.isAdmin(u) ? null : lead.branch_id) : [],
    enrollment: await E.getEnrollment(lead.id),
    E,
    branches: A.isAdmin(u) ? await A.branches(u.organization_id) : [],
    accessLog: A.isAdmin(u) ? (await db.query(
      `SELECT a.at, a.action, u.full_name FROM access_logs a LEFT JOIN users u ON u.id = a.user_id
        WHERE a.lead_id = $1 ORDER BY a.at DESC LIMIT 15`, [lead.id])).rows : [],
    lead,
    interactions,
    errors: {},
    values: { status: lead.status, note: '', next_call_at: '' },
    ...extra,
  });
}

router.get('/leads/:id', async (req, res, next) => {
  try {
    const lead = await loadLead(req, res);
    if (!lead) return;
    await K.logAccess(req, lead.id, 'view'); // KVKK erişim kaydı
    await renderLead(req, res, lead);
  } catch (e) {
    next(e);
  }
});

// Görüşme ekle: geçmişe yeni satır eklenir, adayın güncel durumu güncellenir.
router.post('/leads/:id/interactions', async (req, res, next) => {
  try {
    const lead = await loadLead(req, res);
    if (!lead) return;
    const errors = {};
    const values = { status: req.body.status, note: String(req.body.note || '').trim(), next_call_at: req.body.next_call_at || '' };
    if (!C.isStatus(values.status)) errors.status = 'Durum seçin.';
    if (!values.note) errors.note = 'Görüşme notu girin.';
    const nextCallAt = parseLocalDateTime(values.next_call_at);
    if (nextCallAt === undefined) errors.next_call_at = 'Tarih geçersiz.';
    if (Object.keys(errors).length) return renderLead(req, res, lead, { errors, values, statusCode: 422 });
    if (values.status === 'enrolled' && !(await E.getEnrollment(lead.id))) {
      req.session.enrollStash = { leadId: lead.id, note: values.note };
      return res.redirect(`/leads/${lead.id}/enroll`);
    }

    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      const { rows: [ins] } = await client.query(
        `INSERT INTO interactions (organization_id, lead_id, user_id, status, note, next_call_at)
         VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
        [lead.organization_id, lead.id, req.user.id, values.status, values.note, nextCallAt || null]
      );
      await client.query(
        `UPDATE leads SET status = $1, next_call_at = $2, updated_at = now() WHERE id = $3`,
        [values.status, nextCallAt || null, lead.id]
      );
      if (values.status === 'enrolled') await postEnrollment(client, lead.id);
      // Görüşme yapıldı: vadesi gelmiş görevler tamamlanır, yeni hatırlatma tarihi yeni görev olur.
      await T.completeDueTasks(client, { leadId: lead.id, userId: req.user.id, interactionId: ins.id });
      await T.setReminderTask(client, { leadId: lead.id, dueAt: nextCallAt || null, actorId: req.user.id, note: values.note });
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
    req.session.flash = 'Görüşme eklendi.';
    res.redirect(`/leads/${lead.id}`);
  } catch (e) {
    next(e);
  }
});

router.get('/leads/:id/edit', async (req, res, next) => {
  try {
    const lead = await loadLead(req, res);
    if (!lead) return;
    res.render('leads/edit', {
      title: 'Adayı Düzenle',
      lead,
      values: {
        ...lead, phone: res.locals.formatPhone(lead.phone), email: lead.email || '', parent_name: lead.parent_name || '',
        grade: lead.grade || '', yks_field: lead.yks_field || '', enroll_type: lead.enroll_type || '', lessons: lead.lessons || '',
        student_phone: lead.student_phone ? res.locals.formatPhone(lead.student_phone) : '', exam_language: lead.exam_language || '',
        kvkk_informed: !!lead.kvkk_informed_at, kvkk_channel: lead.kvkk_channel || '',
      },
      errors: {},
      programs: await getPrograms(req.user.organization_id, lead.program_id),
    });
  } catch (e) {
    next(e);
  }
});

// Temel bilgileri düzenle. Durum burada değişmez; durum değişikliği görüşme olarak geçmişe işlenir.
router.post('/leads/:id/edit', async (req, res, next) => {
  try {
    const u = req.user;
    const lead = await loadLead(req, res);
    if (!lead) return;
    const { errors, values, phone } = validateLead({ ...req.body, status: undefined, next_call_at: '' }, (k) => SRC.isValid(req.sources, k, lead.source));
    await checkProgramFields(u.organization_id, values, errors);
    let duplicate = null;
    if (phone && !errors.phone) {
      const dup = await findDuplicate(u.organization_id, phone, lead.id);
      if (dup) duplicate = duplicateMessage(dup, res.locals.fmtDate);
    }
    if (Object.keys(errors).length || duplicate) {
      return res.status(422).render('leads/edit', {
        title: 'Adayı Düzenle',
        lead,
        values,
        errors,
        duplicate,
        programs: await getPrograms(u.organization_id, lead.program_id),
      });
    }
    await db.query(
      `UPDATE leads SET full_name=$1, phone=$2, email=$3, program_id=$4, source=$5,
              parent_name=$7, grade=$8, yks_field=$9, enroll_type=$10, lessons=$11, student_phone=$12, exam_language=$13, updated_at=now(),
              kvkk_informed_at = CASE WHEN $14 THEN COALESCE(kvkk_informed_at, now()) END, kvkk_channel = $15,
              marketing_consent_at = CASE WHEN marketing_consent IS DISTINCT FROM $16 THEN now() ELSE marketing_consent_at END,
              marketing_consent = $16
        WHERE id=$6`,
      [values.full_name, phone, values.email || null, values.program_id, values.source, lead.id, ...extraParams(values),
        values.kvkk_informed, values.kvkk_channel || null, values.marketing_consent]
    );
    if (lead.marketing_consent !== values.marketing_consent) {
      // İzin değişikliği ispat için geçmişe yazılır
      await db.query(
        `INSERT INTO interactions (organization_id, lead_id, user_id, status, note, kind) VALUES ($1,$2,$3,$4,$5,'system')`,
        [u.organization_id, lead.id, u.id, lead.status, values.marketing_consent ? 'Ticari ileti (SMS/e-posta) izni alındı.' : 'Ticari ileti izni geri alındı.']);
    }
    req.session.flash = 'Aday bilgileri güncellendi.';
    res.redirect(`/leads/${lead.id}`);
  } catch (e) {
    next(e);
  }
});

module.exports = router;
module.exports.toLocalInput = toLocalInput;
module.exports.loadLead = loadLead;
