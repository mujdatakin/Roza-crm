const express = require('express');
const db = require('../db');
const C = require('../constants');
const { normalizePhone } = require('../phone');
const { requireLogin, isAdmin } = require('../auth');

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
  return rows.map((p) => ({ ...p, is_yks: C.isYksProgram(p.name) }));
}

async function getConsultants(orgId) {
  const { rows } = await db.query(
    `SELECT id, full_name, role FROM users WHERE organization_id = $1 AND status = 'active' ORDER BY full_name`,
    [orgId]
  );
  return rows;
}

// Telefona göre kurum içinde mevcut kaydı bul (mükerrer kontrolü).
async function findDuplicate(orgId, phone, excludeLeadId) {
  const { rows } = await db.query(
    `SELECT l.id, l.full_name, l.status, l.assigned_user_id, u.full_name AS consultant_name,
            (SELECT max(occurred_at) FROM interactions i WHERE i.lead_id = l.id AND i.kind = 'note') AS last_interaction_at
       FROM leads l JOIN users u ON u.id = l.assigned_user_id
      WHERE l.organization_id = $1 AND l.phone = $2 AND l.id <> $3`,
    [orgId, phone, excludeLeadId || 0]
  );
  return rows[0] || null;
}

function duplicateMessage(dup, fmtDate) {
  return (
    `Uyarı: Bu telefon numarası sistemde kayıtlıdır. İlgili Danışman: ${dup.consultant_name} | ` +
    `Son Görüşme: ${dup.last_interaction_at ? fmtDate(dup.last_interaction_at) : '-'} | Durum: ${C.statusLabel(dup.status)}`
  );
}

function canAccess(user, lead) {
  return lead && lead.organization_id === user.organization_id && (isAdmin(user) || lead.assigned_user_id === user.id);
}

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
    });
  } catch (e) {
    next(e);
  }
});

// Liste filtresi (liste ve toplu dağıtım aynı filtreyi kullanır)
function buildLeadFilter(u, query) {
  const where = ['l.organization_id = $1'];
  const params = [u.organization_id];
  const add = (sql, v) => { params.push(v); where.push(sql.replace('?', `$${params.length}`)); };
  if (!isAdmin(u)) add('l.assigned_user_id = ?', u.id);
  const q = String(query.q || '').trim();
  if (q) {
    const digits = q.replace(/\D/g, '');
    params.push(`%${q}%`);
    let cond = `l.full_name ILIKE $${params.length} OR l.parent_name ILIKE $${params.length}`;
    if (digits.length >= 3) {
      params.push(`%${digits.replace(/^0/, '')}%`);
      cond += ` OR l.phone LIKE $${params.length}`;
    }
    where.push(`(${cond})`);
  }
  if (query.status && C.isStatus(query.status)) add('l.status = ?', query.status);
  if (query.source && C.isSource(query.source)) add('l.source = ?', query.source);
  if (query.grade) add('l.grade = ?', String(query.grade));
  if (query.program) add('l.program_id = ?', Number(query.program) || 0);
  if (query.batch) add('l.import_batch_id = ?', Number(query.batch) || 0);
  if (query.never_called === '1') where.push(`NOT EXISTS (SELECT 1 FROM interactions i WHERE i.lead_id = l.id AND i.kind = 'note')`);
  if (isAdmin(u) && query.consultant) add('l.assigned_user_id = ?', Number(query.consultant) || 0);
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
      `SELECT l.*, p.name AS program_name, u.full_name AS consultant_name,
              (SELECT max(occurred_at) FROM interactions i WHERE i.lead_id = l.id AND i.kind = 'note') AS last_interaction_at
         FROM leads l
         LEFT JOIN programs p ON p.id = l.program_id
         JOIN users u ON u.id = l.assigned_user_id
        WHERE ${where}
        ORDER BY l.updated_at DESC, l.id DESC
        LIMIT ${PAGE_SIZE} OFFSET ${(page - 1) * PAGE_SIZE}`,
      params
    );
    let batches = [];
    if (isAdmin(u)) {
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
      consultants: isAdmin(u) ? await getConsultants(u.organization_id) : [],
    });
  } catch (e) {
    next(e);
  }
});

// Toplu dağıtım: filtredeki tüm adayları seçilen kişilere sırayla eşit dağıtır. Sadece yönetici.
router.post('/leads/redistribute', async (req, res, next) => {
  const u = req.user;
  try {
    if (!isAdmin(u)) return res.status(403).render('error', { title: 'Yetkisiz', message: 'Bu işlem yalnızca yöneticiler içindir.' });
    const filters = {};
    for (const k of ['q', 'status', 'source', 'grade', 'program', 'batch', 'never_called', 'consultant']) if (req.body[k]) filters[k] = req.body[k];
    const back = '/leads?' + new URLSearchParams(filters).toString();
    const ids = [].concat(req.body.user_ids || []).map(Number);
    const consultants = (await getConsultants(u.organization_id)).filter((c) => ids.includes(c.id));
    if (!consultants.length) {
      req.session.flash = 'Dağıtım için en az bir danışman seçin.';
      return res.redirect(back);
    }
    const { where, params } = buildLeadFilter(u, filters);
    const client = await db.pool.connect();
    let moved = 0;
    try {
      await client.query('BEGIN');
      const { rows: leads } = await client.query(
        `SELECT l.id, l.status, l.assigned_user_id FROM leads l WHERE ${where} ORDER BY l.id FOR UPDATE`, params);
      const target = leads.map((_, i) => consultants[i % consultants.length].id);
      const changed = leads.map((l, i) => ({ ...l, to: target[i] })).filter((l) => l.to !== l.assigned_user_id);
      const name = new Map(consultants.map((c) => [c.id, c.full_name]));
      if (changed.length) {
        await client.query(
          `UPDATE leads l SET assigned_user_id = t.uid, updated_at = now()
             FROM unnest($1::int[], $2::int[]) AS t(id, uid) WHERE l.id = t.id`,
          [changed.map((c) => c.id), changed.map((c) => c.to)]
        );
        await client.query(
          `INSERT INTO interactions (organization_id, lead_id, user_id, status, note, kind)
           SELECT $1, t.id, $2, t.status, t.note, 'system' FROM unnest($3::int[], $4::text[], $5::text[]) AS t(id, status, note)`,
          [u.organization_id, u.id, changed.map((c) => c.id), changed.map((c) => c.status),
            changed.map((c) => `Danışman ataması: ${name.get(c.to)}`)]
        );
      }
      await client.query('COMMIT');
      moved = changed.length;
      req.session.flash = `${leads.length} aday ${consultants.length} kişiye dağıtıldı (${moved} adayın danışmanı değişti).`;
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
      values: { status: 'new', phone: req.query.phone || '' },
      errors: {},
      programs: await getPrograms(req.user.organization_id),
    });
  } catch (e) {
    next(e);
  }
});

function validateLead(body) {
  const errors = {};
  const values = {
    full_name: String(body.full_name || '').trim(),
    parent_name: String(body.parent_name || '').trim(),
    grade: body.grade || '',
    yks_field: body.yks_field || '',
    enroll_type: body.enroll_type || '',
    lessons: String(body.lessons || '').trim(),
    phone: String(body.phone || '').trim(),
    email: String(body.email || '').trim(),
    program_id: body.program_id ? Number(body.program_id) : null,
    source: body.source,
    status: body.status,
    note: String(body.note || '').trim(),
    next_call_at: body.next_call_at || '',
  };
  if (!values.full_name) errors.full_name = 'Ad soyad zorunludur.';
  const phone = normalizePhone(values.phone);
  if (!values.phone) errors.phone = 'Telefon zorunludur.';
  else if (!phone) errors.phone = 'Geçerli bir telefon girin (ör. 0532 123 45 67).';
  if (values.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(values.email)) errors.email = 'E-posta geçersiz.';
  if (values.grade && !C.GRADES.some((g) => g.key === values.grade)) errors.grade = 'Sınıf geçersiz.';
  if (!C.isSource(values.source)) errors.source = 'Başvuru kaynağı seçin.';
  if (body.status !== undefined && !C.isStatus(values.status)) errors.status = 'Durum seçin.';
  const next = parseLocalDateTime(values.next_call_at);
  if (next === undefined) errors.next_call_at = 'Tarih geçersiz.';
  return { errors, values, phone, nextCallAt: next || null };
}

// Programın kuruma ait olduğunu ve programa bağlı alanların tutarlı olduğunu kontrol eder.
// YKS dışı programlarda YKS alanı ve TYT/YKS kayıt türleri temizlenir/engellenir.
const extraParams = (v) => [v.parent_name || null, v.grade || null, v.yks_field || null, v.enroll_type || null, v.lessons || null];

async function checkProgramFields(orgId, values, errors) {
  let program = null;
  if (values.program_id) {
    const { rows } = await db.query('SELECT id, name FROM programs WHERE id = $1 AND organization_id = $2', [values.program_id, orgId]);
    program = rows[0];
    if (!program) errors.program_id = 'Program geçersiz.';
  }
  const yks = program && C.isYksProgram(program.name);
  if (!yks) values.yks_field = '';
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
    const { errors, values, phone, nextCallAt } = validateLead(req.body);
    await checkProgramFields(u.organization_id, values, errors);
    let duplicate = null;
    if (phone && !errors.phone) {
      const dup = await findDuplicate(u.organization_id, phone);
      if (dup) duplicate = duplicateMessage(dup, res.locals.fmtDate);
    }
    if (Object.keys(errors).length || duplicate) {
      return res.status(422).render('leads/new', {
        title: 'Yeni Aday',
        values,
        errors,
        duplicate,
        programs: await getPrograms(u.organization_id),
      });
    }

    const client = await db.pool.connect();
    let leadId;
    try {
      await client.query('BEGIN');
      const { rows } = await client.query(
        `INSERT INTO leads (organization_id, full_name, phone, email, program_id, source, status,
                            assigned_user_id, created_by_user_id, next_call_at,
                            parent_name, grade, yks_field, enroll_type, lessons)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8,$9,$10,$11,$12,$13,$14) RETURNING id`,
        [u.organization_id, values.full_name, phone, values.email || null, values.program_id, values.source,
          values.status, u.id, nextCallAt, ...extraParams(values)]
      );
      leadId = rows[0].id;
      await client.query(
        `INSERT INTO interactions (organization_id, lead_id, user_id, status, note, next_call_at)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [u.organization_id, leadId, u.id, values.status, values.note || null, nextCallAt]
      );
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      // Aynı anda iki kişi aynı numarayı kaydederse veritabanı kısıtı yakalar.
      if (e.code === '23505') {
        const dup = await findDuplicate(u.organization_id, phone);
        return res.status(422).render('leads/new', {
          title: 'Yeni Aday', values, errors,
          duplicate: dup ? duplicateMessage(dup, res.locals.fmtDate) : 'Bu telefon numarası sistemde kayıtlıdır.',
          programs: await getPrograms(u.organization_id),
        });
      }
      throw e;
    } finally {
      client.release();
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
            c.full_name AS creator_name, b.name AS batch_name
       FROM leads l
       LEFT JOIN import_batches b ON b.id = l.import_batch_id
       LEFT JOIN programs p ON p.id = l.program_id
       JOIN users a ON a.id = l.assigned_user_id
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
    res.status(403).render('error', { title: 'Yetkisiz', message: 'Bu aday başka bir danışmana ait. Yalnızca kendi kayıtlarınızı görebilirsiniz.' });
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
  res.status(extra.statusCode || 200).render('leads/show', {
    title: lead.full_name,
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
    if (lead) await renderLead(req, res, lead);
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

    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO interactions (organization_id, lead_id, user_id, status, note, next_call_at)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [lead.organization_id, lead.id, req.user.id, values.status, values.note, nextCallAt || null]
      );
      await client.query(
        `UPDATE leads SET status = $1, next_call_at = $2, updated_at = now() WHERE id = $3`,
        [values.status, nextCallAt || null, lead.id]
      );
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
      },
      errors: {},
      programs: await getPrograms(req.user.organization_id, lead.program_id),
      consultants: isAdmin(req.user) ? await getConsultants(req.user.organization_id) : [],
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
    const { errors, values, phone } = validateLead({ ...req.body, status: undefined, next_call_at: '' });
    await checkProgramFields(u.organization_id, values, errors);
    let assignedTo = lead.assigned_user_id;
    if (isAdmin(u) && req.body.assigned_user_id) {
      const { rows } = await db.query(
        `SELECT id FROM users WHERE id = $1 AND organization_id = $2 AND status = 'active'`,
        [Number(req.body.assigned_user_id) || 0, u.organization_id]
      );
      if (rows[0]) assignedTo = rows[0].id;
      else errors.assigned_user_id = 'Danışman geçersiz.';
    }
    let duplicate = null;
    if (phone && !errors.phone) {
      const dup = await findDuplicate(u.organization_id, phone, lead.id);
      if (dup) duplicate = duplicateMessage(dup, res.locals.fmtDate);
    }
    if (Object.keys(errors).length || duplicate) {
      return res.status(422).render('leads/edit', {
        title: 'Adayı Düzenle',
        lead,
        values: { ...values, assigned_user_id: assignedTo },
        errors,
        duplicate,
        programs: await getPrograms(u.organization_id, lead.program_id),
        consultants: isAdmin(u) ? await getConsultants(u.organization_id) : [],
      });
    }
    await db.query(
      `UPDATE leads SET full_name=$1, phone=$2, email=$3, program_id=$4, source=$5, assigned_user_id=$6,
              parent_name=$8, grade=$9, yks_field=$10, enroll_type=$11, lessons=$12, updated_at=now()
        WHERE id=$7`,
      [values.full_name, phone, values.email || null, values.program_id, values.source, assignedTo, lead.id, ...extraParams(values)]
    );
    req.session.flash = 'Aday bilgileri güncellendi.';
    res.redirect(`/leads/${lead.id}`);
  } catch (e) {
    next(e);
  }
});

module.exports = router;
module.exports.toLocalInput = toLocalInput;
