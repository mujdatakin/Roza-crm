// Toplu aday içe aktarma (Excel/CSV). Genel yönetici her şubeye, şube müdürü kendi şubesine yükler.
// Adaylar ya şube havuzuna bırakılır (müdür sonra dağıtır) ya da seçilen kişilere hemen eşit dağıtılır.
const express = require('express');
const multer = require('multer');
const db = require('../db');
const C = require('../constants');
const A = require('../access');
const SRC = require('../sources');
const im = require('../importer');
const { requireDistributor } = require('../auth');

const router = express.Router();
router.use(requireDistributor);
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 15 * 1024 * 1024, files: 1 } });

async function programs(orgId) {
  const { rows } = await db.query(`SELECT id, name, active FROM programs WHERE organization_id = $1 ORDER BY name`, [orgId]);
  return rows;
}

async function listBatches(u) {
  const params = [u.organization_id];
  let cond = '';
  if (A.isManager(u)) { params.push(A.branchIds(u)); cond = ' AND (b.branch_id = ANY($2) OR (b.branch_id IS NULL AND b.created_by = ' + Number(u.id) + '))'; }
  const { rows } = await db.query(
    `SELECT b.id, b.name, b.file_name, b.status, b.total_count, b.created_count, b.duplicate_count, b.invalid_count,
            b.created_at, u.full_name AS creator_name, br.name AS branch_name
       FROM import_batches b JOIN users u ON u.id = b.created_by LEFT JOIN branches br ON br.id = b.branch_id
      WHERE b.organization_id = $1${cond} ORDER BY b.created_at DESC LIMIT 100`,
    params
  );
  return rows;
}

async function loadBatch(req, res) {
  const { rows } = await db.query(
    `SELECT b.*, u.full_name AS creator_name, br.name AS branch_name
       FROM import_batches b JOIN users u ON u.id = b.created_by LEFT JOIN branches br ON br.id = b.branch_id
      WHERE b.id = $1 AND b.organization_id = $2`,
    [Number(req.params.id) || 0, req.user.organization_id]
  );
  const b = rows[0];
  if (!b || (A.isManager(req.user) && !(A.inBranches(req.user, b.branch_id) || (!b.branch_id && b.created_by === req.user.id)))) {
    res.status(404).render('error', { title: 'Bulunamadı', message: 'Yükleme bulunamadı.' });
    return null;
  }
  return b;
}

router.get('/', async (req, res, next) => {
  try {
    res.render('imports/index', { title: 'Toplu Yükleme', batches: await listBatches(req.user), error: null });
  } catch (e) {
    next(e);
  }
});

router.post('/', (req, res, next) => {
  upload.single('file')(req, res, async (err) => {
    const u = req.user;
    const fail = async (msg) =>
      res.status(422).render('imports/index', { title: 'Toplu Yükleme', batches: await listBatches(u), error: msg });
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
        `INSERT INTO import_batches (organization_id, name, file_name, headers, rows, total_count, created_by, branch_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
        [u.organization_id, name, fileName, JSON.stringify(parsed.headers), JSON.stringify(parsed.rows), parsed.rows.length, u.id,
          A.isManager(u) && A.branchIds(u).length === 1 ? u.branch_id : null]
      );
      res.redirect(`/imports/${rows[0].id}`);
    } catch (e) {
      next(e);
    }
  });
});

async function renderPreview(req, res, batch, { mapping, values, error, status = 200 }) {
  const u = req.user;
  res.status(status).render('imports/preview', {
    title: batch.name,
    batch,
    mapping,
    targets: im.TARGETS,
    sample: batch.rows.slice(0, 8),
    users: await A.assignableUsers(u),
    programs: await programs(u.organization_id),
    branches: A.isAdmin(u) ? await A.branches(u.organization_id) : A.branchIds(u).length > 1 ? await A.ownBranches(u) : [],
    values,
    error,
  });
}

router.get('/:id', async (req, res, next) => {
  try {
    const batch = await loadBatch(req, res);
    if (!batch) return;
    if (batch.status === 'done') return res.render('imports/report', { title: batch.name, batch });
    await renderPreview(req, res, batch, {
      mapping: im.guessMapping(batch.headers),
      values: { source: 'scholarship_exam', status: 'new', user_ids: [], dist: 'pool', target_branch: '' },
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
    res.redirect('/imports');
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
    if (batch.status === 'done') return res.redirect(`/imports/${batch.id}`);

    const mapping = batch.headers.map((_, i) => {
      const t = req.body[`map_${i}`] || '';
      return im.TARGETS.some((x) => x.key === t) ? t : '';
    });
    const allPrograms = await programs(u.organization_id);
    const allBranches = A.isAdmin(u) ? await A.branches(u.organization_id) : [];
    const myBranches = A.isManager(u) ? await A.ownBranches(u) : [];
    const users = await A.assignableUsers(u);
    const values = {
      name: String(req.body.name || '').trim() || batch.name,
      source: SRC.isValid(req.sources, req.body.source) ? req.body.source : null,
      status: C.isStatus(req.body.status) && req.body.status !== 'enrolled' ? req.body.status : null, // kesin kayıt toplu yapılamaz
      program_id: Number(req.body.program_id) || null,
      dist: req.body.dist === 'equal' ? 'equal' : 'pool',
      target_branch: req.body.target_branch || '',
      user_ids: asArray(req.body.user_ids).map(Number).filter((id) => users.some((x) => x.id === id)),
    };
    // Hedef şube: müdürde kendi şubesi; yöneticide seçilen şube veya dosyadaki "Şube" sütunu
    let branchId = null;
    const byColumn = A.isAdmin(u) && values.target_branch === 'column';
    if (A.isManager(u)) {
      // Tek şubeli müdür kendi şubesine; çok şubeli müdür kendi şubelerinden birini seçer
      if (myBranches.length === 1) branchId = myBranches[0].id;
      else branchId = (myBranches.find((b) => String(b.id) === values.target_branch) || {}).id || null;
    } else if (!byColumn) {
      const br = allBranches.find((b) => String(b.id) === values.target_branch);
      branchId = br ? br.id : null;
    }

    let error = null;
    const dupTargets = mapping.filter((t, i) => t && mapping.indexOf(t) !== i);
    if (dupTargets.length) error = 'Aynı alan birden fazla sütuna eşleştirilmiş.';
    else if (!mapping.includes('phone')) error = 'Veli telefonu sütununu seçin.';
    else if (!mapping.includes('full_name') && !mapping.includes('first_name')) error = 'Ad soyad (veya ad) sütununu seçin.';
    else if (!branchId && !byColumn) error = 'Adayların yükleneceği şubeyi seçin.';
    else if (byColumn && !mapping.includes('branch')) error = 'Şube sütununu eşleştirin.';
    else if (!values.source) error = 'Başvuru kaynağını seçin.';
    else if (!values.status) error = 'Başlangıç durumunu seçin.';
    else if (values.program_id && !allPrograms.some((p) => p.id === values.program_id)) error = 'Program geçersiz.';
    else if (values.dist === 'equal' && !values.user_ids.length) error = 'Eşit dağıtım için en az bir kişi seçin (ya da havuza bırakın).';
    if (error) return renderPreview(req, res, batch, { mapping, values, error, status: 422 });

    const { valid, invalid } = im.buildCandidates({
      headers: batch.headers, rows: batch.rows, mapping, programs: allPrograms, defaultProgramId: values.program_id,
      branches: allBranches, defaultBranchId: branchId,
    });

    // Dosya içindeki tekrarlar: aynı veli telefonu + aynı öğrenci adı. Aynı veli, farklı öğrenci = kardeş.
    const nameKey = (s) => String(s || '').toLocaleLowerCase('tr-TR').replace(/\s+/g, ' ').trim();
    const seen = new Map();
    const duplicates = [];
    const unique = [];
    for (const c of valid) {
      const key = `${c.phone}|${nameKey(c.full_name)}`;
      if (seen.has(key)) duplicates.push({ row: c.row, name: c.full_name, phone: c.phone, reason: `Dosyada tekrar (satır ${seen.get(key)})` });
      else { seen.set(key, c.row); unique.push(c); }
    }

    const client = await db.pool.connect();
    let created = [];
    try {
      await client.query('BEGIN');
      // Kurumdaki mevcut kayıtlar (tüm şubeler; ailenin asıl kaydı ve kardeşleri)
      const { rows: existing } = await client.query(
        `SELECT l.id, l.phone, l.full_name, l.sibling_of, l.status, l.branch_id, u.full_name AS consultant_name, br.name AS branch_name
           FROM leads l LEFT JOIN users u ON u.id = l.assigned_user_id LEFT JOIN branches br ON br.id = l.branch_id
          WHERE l.organization_id = $1 AND l.phone = ANY($2)
          ORDER BY l.sibling_of NULLS FIRST, l.id`,
        [u.organization_id, unique.map((c) => c.phone)]
      );
      const existingByKey = new Map();
      const familyByPhone = new Map(); // veli telefonu -> ailenin asıl kaydı
      for (const e of existing) {
        existingByKey.set(`${e.phone}|${nameKey(e.full_name)}`, existingByKey.get(`${e.phone}|${nameKey(e.full_name)}`) || e);
        if (!familyByPhone.has(e.phone)) familyByPhone.set(e.phone, e);
      }
      const fresh = [];
      const touched = [];
      for (const c of unique) {
        const e = existingByKey.get(`${c.phone}|${nameKey(c.full_name)}`);
        if (e) {
          const visible = A.isAdmin(u) || A.inBranches(u, e.branch_id);
          duplicates.push({
            row: c.row, name: c.full_name, phone: c.phone, lead_id: visible ? e.id : null,
            reason: `Sistemde kayıtlı · ${e.branch_name || '-'} · ${e.consultant_name || 'havuzda'} · ${C.statusLabel(e.status)}`,
          });
          touched.push({ lead_id: e.id, status: e.status, row: c.row });
        } else fresh.push(c);
      }

      // Yeni aileler (sistemde olmayan veli telefonları) ve kardeşler (sistemdeki veya dosyadaki bir ailenin başka çocuğu).
      // Dağıtım aile bazında: dosyadaki kardeşler ilk çocukla aynı kişiye gider.
      const primaries = [];
      const siblings = [];
      const firstOfFamily = new Map();
      for (const c of fresh) {
        if (familyByPhone.has(c.phone) || firstOfFamily.has(c.phone)) siblings.push(c);
        else { firstOfFamily.set(c.phone, c); primaries.push(c); }
      }
      const chosen = values.user_ids.map((id) => users.find((x) => x.id === id));
      const assignees = values.dist === 'equal' ? im.distribute(primaries.length, chosen) : primaries.map(() => null);
      const assigneeOf = new Map(primaries.map((c, i) => [c, assignees[i]]));
      // Sistemdeki ailelerin kardeşleri de sırayla dağıtılır
      const extSibs = siblings.filter((c) => !firstOfFamily.has(c.phone));
      const extAsg = values.dist === 'equal' ? im.distribute(extSibs.length, chosen) : extSibs.map(() => null);
      extSibs.forEach((c, i) => assigneeOf.set(c, extAsg[i]));
      siblings.filter((c) => firstOfFamily.has(c.phone)).forEach((c) => assigneeOf.set(c, assigneeOf.get(firstOfFamily.get(c.phone))));

      const insertLeads = async (list, siblingOf) => {
        const CHUNK = 1000;
        let out = [];
        for (let i = 0; i < list.length; i += CHUNK) {
          const part = list.slice(i, i + CHUNK);
          const asg = part.map((c) => assigneeOf.get(c) || null);
          const { rows: ins } = await client.query(
            `INSERT INTO leads (organization_id, full_name, phone, email, program_id, source, status, assigned_user_id,
                                created_by_user_id, parent_name, grade, yks_field, extra, import_batch_id, branch_id, student_phone, sibling_of)
             SELECT $1, t.full_name, t.phone, t.email, t.program_id, $2, $3, t.assigned, $4, t.parent_name, t.grade, t.yks_field, t.extra, $5, t.branch_id,
                    t.student_phone, t.sibling_of
               FROM unnest($6::text[], $7::text[], $8::text[], $9::int[], $10::int[], $11::text[], $12::text[], $13::text[], $14::jsonb[], $15::int[],
                           $16::text[], $17::int[])
                    AS t(full_name, phone, email, program_id, assigned, parent_name, grade, yks_field, extra, branch_id, student_phone, sibling_of)
             ON CONFLICT (organization_id, phone) WHERE sibling_of IS NULL DO NOTHING
             RETURNING id, phone, full_name, assigned_user_id, branch_id, sibling_of`,
            [u.organization_id, values.source, values.status, u.id, batch.id,
              part.map((c) => c.full_name), part.map((c) => c.phone), part.map((c) => c.email), part.map((c) => c.program_id),
              asg.map((a) => (a ? a.id : null)), part.map((c) => c.parent_name), part.map((c) => c.grade), part.map((c) => c.yks_field),
              part.map((c) => (c.extra ? JSON.stringify(c.extra) : null)),
              part.map((c, j) => (asg[j] ? A.targetBranch(asg[j], c.branch_id) : c.branch_id)),
              part.map((c) => c.student_phone || null), part.map((c) => (siblingOf ? siblingOf(c) : null))]
          );
          out = out.concat(ins);
        }
        return out;
      };
      created = await insertLeads(primaries, null);
      // Kardeşleri ailenin asıl kaydına bağla
      if (siblings.length) {
        const { rows: heads } = await client.query(
          `SELECT DISTINCT ON (phone) id, phone FROM leads WHERE organization_id = $1 AND phone = ANY($2)
            ORDER BY phone, sibling_of NULLS FIRST, id`,
          [u.organization_id, siblings.map((c) => c.phone)]);
        const headByPhone = new Map(heads.map((h) => [h.phone, h.id]));
        const sibCreated = await insertLeads(siblings, (c) => headByPhone.get(c.phone));
        created = created.concat(sibCreated);
      }
      const createdKeys = new Set(created.map((r) => `${r.phone}|${nameKey(r.full_name)}`));
      const noteByKey = new Map(fresh.map((c) => [`${c.phone}|${nameKey(c.full_name)}`, c.note]));
      if (created.length) {
        await client.query(
          `INSERT INTO interactions (organization_id, lead_id, user_id, status, note, kind)
           SELECT $1, t.lead_id, $2, $3, t.note, 'system' FROM unnest($4::int[], $5::text[]) AS t(lead_id, note)`,
          [u.organization_id, u.id, values.status, created.map((r) => r.id),
            created.map((r) => `Toplu yükleme: ${values.name}` + (r.sibling_of ? ` (kardeş kaydı, aday #${r.sibling_of})` : '') +
              (noteByKey.get(`${r.phone}|${nameKey(r.full_name)}`) ? ` — ${noteByKey.get(`${r.phone}|${nameKey(r.full_name)}`)}` : ''))]
        );
      }
      if (touched.length) {
        await client.query(
          `INSERT INTO interactions (organization_id, lead_id, user_id, status, note, kind)
           SELECT $1, t.lead_id, $2, t.status, t.note, 'system' FROM unnest($3::int[], $4::text[], $5::text[]) AS t(lead_id, status, note)`,
          [u.organization_id, u.id, touched.map((t) => t.lead_id), touched.map((t) => t.status),
            touched.map((t) => `Bu aday "${values.name}" listesinde de yer aldı (satır ${t.row}).`)]
        );
      }
      fresh.filter((c) => !createdKeys.has(`${c.phone}|${nameKey(c.full_name)}`)).forEach((c) =>
        duplicates.push({ row: c.row, name: c.full_name, phone: c.phone, reason: 'Sistemde kayıtlı' }));

      // Özet: kişi başı ve şube başı
      const brNames = new Map((await A.branches(u.organization_id, { activeOnly: false })).map((b) => [b.id, b.name]));
      const perUser = chosen.map((x) => ({ id: x.id, name: x.full_name, count: created.filter((r) => r.assigned_user_id === x.id).length }));
      const poolCounts = {};
      created.filter((r) => !r.assigned_user_id).forEach((r) => { poolCounts[r.branch_id] = (poolCounts[r.branch_id] || 0) + 1; });
      const pools = Object.entries(poolCounts).map(([bid, count]) => ({ branch_id: Number(bid), name: brNames.get(Number(bid)), count }));
      duplicates.sort((a, b) => a.row - b.row);
      await client.query(
        `UPDATE import_batches SET status='done', name=$2, rows=NULL, processed_at=now(), branch_id=$7,
                created_count=$3, duplicate_count=$4, invalid_count=$5, report=$6
          WHERE id=$1`,
        [batch.id, values.name, created.length, duplicates.length, invalid.length,
          JSON.stringify({ invalid, duplicates, perUser, pools, source: values.source, status: values.status, mapping, headers: batch.headers }),
          branchId]
      );
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
    req.session.flash = values.dist === 'equal' ? `${created.length} aday yüklendi ve dağıtıldı.` : `${created.length} aday şube havuzuna yüklendi.`;
    res.redirect(`/imports/${batch.id}`);
  } catch (e) {
    next(e);
  }
});

module.exports = router;
