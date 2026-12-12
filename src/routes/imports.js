// Toplu aday içe aktarma (Excel/CSV) ve danışmanlara dağıtım. Sadece yönetici.
const express = require('express');
const multer = require('multer');
const db = require('../db');
const C = require('../constants');
const im = require('../importer');
const { requireAdmin } = require('../auth');

const router = express.Router();
router.use(requireAdmin);
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 15 * 1024 * 1024, files: 1 } });

async function activeUsers(orgId) {
  const { rows } = await db.query(
    `SELECT u.id, u.full_name, u.role,
            (SELECT count(*) FROM leads l WHERE l.assigned_user_id = u.id)::int AS lead_count
       FROM users u WHERE u.organization_id = $1 AND u.status = 'active'
      ORDER BY u.role DESC, u.full_name`,
    [orgId]
  );
  return rows;
}

async function programs(orgId) {
  const { rows } = await db.query(`SELECT id, name, active FROM programs WHERE organization_id = $1 ORDER BY name`, [orgId]);
  return rows;
}

async function loadBatch(req, res) {
  const { rows } = await db.query(
    `SELECT b.*, u.full_name AS creator_name FROM import_batches b JOIN users u ON u.id = b.created_by
      WHERE b.id = $1 AND b.organization_id = $2`,
    [Number(req.params.id) || 0, req.user.organization_id]
  );
  if (!rows[0]) res.status(404).render('error', { title: 'Bulunamadı', message: 'Yükleme bulunamadı.' });
  return rows[0];
}

router.get('/', async (req, res, next) => {
  try {
    const { rows } = await db.query(
      `SELECT b.id, b.name, b.file_name, b.status, b.total_count, b.created_count, b.duplicate_count, b.invalid_count,
              b.created_at, u.full_name AS creator_name
         FROM import_batches b JOIN users u ON u.id = b.created_by
        WHERE b.organization_id = $1 ORDER BY b.created_at DESC LIMIT 100`,
      [req.user.organization_id]
    );
    res.render('imports/index', { title: 'Toplu Yükleme', batches: rows, error: null });
  } catch (e) {
    next(e);
  }
});

router.post('/', (req, res, next) => {
  upload.single('file')(req, res, async (err) => {
    const fail = async (msg) => {
      const { rows } = await db.query(
        `SELECT b.*, u.full_name AS creator_name FROM import_batches b JOIN users u ON u.id = b.created_by
          WHERE b.organization_id = $1 ORDER BY b.created_at DESC LIMIT 100`, [req.user.organization_id]);
      res.status(422).render('imports/index', { title: 'Toplu Yükleme', batches: rows, error: msg });
    };
    try {
      if (err) return fail(err.code === 'LIMIT_FILE_SIZE' ? 'Dosya 15 MB\'tan büyük olamaz.' : 'Dosya yüklenemedi.');
      if (!req.file) return fail('Bir dosya seçin.');
      const fileName = Buffer.from(req.file.originalname, 'latin1').toString('utf8');
      let parsed;
      try {
        parsed = await im.parseFile(req.file.buffer, fileName);
      } catch (e) {
        return fail(e instanceof im.ImportError ? e.message : 'Dosya okunamadı. Geçerli bir .xlsx veya .csv dosyası seçin.');
      }
      const name = String(req.body.name || '').trim() || fileName.replace(/\.[^.]+$/, '');
      const { rows } = await db.query(
        `INSERT INTO import_batches (organization_id, name, file_name, headers, rows, total_count, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
        [req.user.organization_id, name, fileName, JSON.stringify(parsed.headers), JSON.stringify(parsed.rows), parsed.rows.length, req.user.id]
      );
      res.redirect(`/admin/imports/${rows[0].id}`);
    } catch (e) {
      next(e);
    }
  });
});

router.get('/:id', async (req, res, next) => {
  try {
    const batch = await loadBatch(req, res);
    if (!batch) return;
    if (batch.status === 'done') {
      return res.render('imports/report', { title: batch.name, batch });
    }
    res.render('imports/preview', {
      title: batch.name,
      batch,
      mapping: im.guessMapping(batch.headers),
      targets: im.TARGETS,
      sample: batch.rows.slice(0, 8),
      users: await activeUsers(req.user.organization_id),
      programs: await programs(req.user.organization_id),
      values: { source: 'scholarship_exam', status: 'new', user_ids: [] },
      error: null,
    });
  } catch (e) {
    next(e);
  }
});

router.post('/:id/delete', async (req, res, next) => {
  try {
    const batch = await loadBatch(req, res);
    if (!batch) return;
    if (batch.status === 'draft') await db.query('DELETE FROM import_batches WHERE id = $1', [batch.id]);
    res.redirect('/admin/imports');
  } catch (e) {
    next(e);
  }
});

const asArray = (v) => (v === undefined ? [] : Array.isArray(v) ? v : [v]);

router.post('/:id', async (req, res, next) => {
  const u = req.user;
  try {
    const batch = await loadBatch(req, res);
    if (!batch) return;
    if (batch.status === 'done') return res.redirect(`/admin/imports/${batch.id}`);

    const mapping = batch.headers.map((_, i) => {
      const t = req.body[`map_${i}`] || '';
      return im.TARGETS.some((x) => x.key === t) ? t : '';
    });
    const allPrograms = await programs(u.organization_id);
    const users = await activeUsers(u.organization_id);
    const values = {
      name: String(req.body.name || '').trim() || batch.name,
      source: C.isSource(req.body.source) ? req.body.source : null,
      status: C.isStatus(req.body.status) ? req.body.status : null,
      program_id: Number(req.body.program_id) || null,
      user_ids: asArray(req.body.user_ids).map(Number).filter((id) => users.some((x) => x.id === id)),
    };
    let error = null;
    const dupTargets = mapping.filter((t, i) => t && mapping.indexOf(t) !== i);
    if (dupTargets.length) error = 'Aynı alan birden fazla sütuna eşleştirilmiş.';
    else if (!mapping.includes('phone')) error = 'Telefon sütununu seçin.';
    else if (!mapping.includes('full_name') && !mapping.includes('first_name')) error = 'Ad soyad (veya ad) sütununu seçin.';
    else if (!values.source) error = 'Başvuru kaynağını seçin.';
    else if (!values.status) error = 'Başlangıç durumunu seçin.';
    else if (values.program_id && !allPrograms.some((p) => p.id === values.program_id)) error = 'Program geçersiz.';
    else if (!values.user_ids.length) error = 'Adayların dağıtılacağı en az bir danışman seçin.';
    if (error) {
      return res.status(422).render('imports/preview', {
        title: batch.name, batch, mapping, targets: im.TARGETS, sample: batch.rows.slice(0, 8),
        users, programs: allPrograms, values, error,
      });
    }

    const { valid, invalid } = im.buildCandidates({
      headers: batch.headers, rows: batch.rows, mapping, programs: allPrograms, defaultProgramId: values.program_id,
    });

    // Dosya içindeki tekrarlar
    const seen = new Map();
    const duplicates = [];
    const unique = [];
    for (const c of valid) {
      if (seen.has(c.phone)) duplicates.push({ row: c.row, name: c.full_name, phone: c.phone, reason: `Dosyada tekrar (satır ${seen.get(c.phone)})` });
      else { seen.set(c.phone, c.row); unique.push(c); }
    }

    const client = await db.pool.connect();
    let created = [];
    try {
      await client.query('BEGIN');
      // Bu kurumdaki mevcut kayıtlar
      const { rows: existing } = await client.query(
        `SELECT l.id, l.phone, l.status, u.full_name AS consultant_name
           FROM leads l JOIN users u ON u.id = l.assigned_user_id
          WHERE l.organization_id = $1 AND l.phone = ANY($2)`,
        [u.organization_id, unique.map((c) => c.phone)]
      );
      const existingByPhone = new Map(existing.map((e) => [e.phone, e]));
      const fresh = [];
      const touched = [];
      for (const c of unique) {
        const e = existingByPhone.get(c.phone);
        if (e) {
          duplicates.push({ row: c.row, name: c.full_name, phone: c.phone, lead_id: e.id, reason: `Sistemde kayıtlı · ${e.consultant_name} · ${C.statusLabel(e.status)}` });
          touched.push({ lead_id: e.id, status: e.status, row: c.row });
        } else fresh.push(c);
      }

      const assignees = im.distribute(fresh.length, values.user_ids);
      const CHUNK = 1000;
      for (let i = 0; i < fresh.length; i += CHUNK) {
        const part = fresh.slice(i, i + CHUNK);
        const asg = assignees.slice(i, i + CHUNK);
        const { rows: ins } = await client.query(
          `INSERT INTO leads (organization_id, full_name, phone, email, program_id, source, status,
                              assigned_user_id, created_by_user_id, parent_name, grade, yks_field, extra, import_batch_id)
           SELECT $1, t.full_name, t.phone, t.email, t.program_id, $2, $3, t.assigned, $4, t.parent_name, t.grade, t.yks_field, t.extra, $5
             FROM unnest($6::text[], $7::text[], $8::text[], $9::int[], $10::int[], $11::text[], $12::text[], $13::text[], $14::jsonb[])
                  AS t(full_name, phone, email, program_id, assigned, parent_name, grade, yks_field, extra)
           ON CONFLICT (organization_id, phone) DO NOTHING
           RETURNING id, phone, assigned_user_id`,
          [u.organization_id, values.source, values.status, u.id, batch.id,
            part.map((c) => c.full_name), part.map((c) => c.phone), part.map((c) => c.email), part.map((c) => c.program_id),
            asg, part.map((c) => c.parent_name), part.map((c) => c.grade), part.map((c) => c.yks_field),
            part.map((c) => (c.extra ? JSON.stringify(c.extra) : null))]
        );
        created = created.concat(ins);
      }
      // Zaman çizelgesine kaynak kaydı
      const noteByPhone = new Map(fresh.map((c) => [c.phone, c.note]));
      if (created.length) {
        await client.query(
          `INSERT INTO interactions (organization_id, lead_id, user_id, status, note, kind)
           SELECT $1, t.lead_id, $2, $3, t.note, 'system' FROM unnest($4::int[], $5::text[]) AS t(lead_id, note)`,
          [u.organization_id, u.id, values.status, created.map((r) => r.id),
            created.map((r) => `Toplu yükleme: ${values.name}` + (noteByPhone.get(r.phone) ? ` — ${noteByPhone.get(r.phone)}` : ''))]
        );
      }
      // Zaten kayıtlı adayların geçmişine not düş (danışmanı ve durumu değişmez)
      if (touched.length) {
        await client.query(
          `INSERT INTO interactions (organization_id, lead_id, user_id, status, note, kind)
           SELECT $1, t.lead_id, $2, t.status, t.note, 'system' FROM unnest($3::int[], $4::text[], $5::text[]) AS t(lead_id, status, note)`,
          [u.organization_id, u.id, touched.map((t) => t.lead_id), touched.map((t) => t.status),
            touched.map((t) => `Bu aday "${values.name}" listesinde de yer aldı (satır ${t.row}).`)]
        );
      }
      // Eşzamanlı başka kayıtla çakışan (ON CONFLICT ile atlanan) satırlar
      const createdPhones = new Set(created.map((r) => r.phone));
      fresh.filter((c) => !createdPhones.has(c.phone)).forEach((c) =>
        duplicates.push({ row: c.row, name: c.full_name, phone: c.phone, reason: 'Sistemde kayıtlı' }));

      const perUser = values.user_ids.map((id) => ({
        id,
        name: users.find((x) => x.id === id).full_name,
        count: created.filter((r) => r.assigned_user_id === id).length,
      }));
      duplicates.sort((a, b) => a.row - b.row);
      await client.query(
        `UPDATE import_batches SET status='done', name=$2, rows=NULL, processed_at=now(),
                created_count=$3, duplicate_count=$4, invalid_count=$5, report=$6
          WHERE id=$1`,
        [batch.id, values.name, created.length, duplicates.length, invalid.length,
          JSON.stringify({ invalid, duplicates, perUser, source: values.source, status: values.status, mapping, headers: batch.headers })]
      );
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
    req.session.flash = `${created.length} aday yüklendi ve dağıtıldı.`;
    res.redirect(`/admin/imports/${batch.id}`);
  } catch (e) {
    next(e);
  }
});

module.exports = router;
