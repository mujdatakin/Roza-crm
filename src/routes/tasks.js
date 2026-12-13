// Görevler: danışmanın Geciken / Bugün / Yaklaşan aramaları; yönetici ve müdür görev atar.
const express = require('express');
const db = require('../db');
const C = require('../constants');
const A = require('../access');
const T = require('../tasks');
const { postEnrollment } = require('../feed');
const { normalizePhone } = require('../phone');
const { requireLogin, forbid } = require('../auth');

const router = express.Router();
router.use('/tasks', requireLogin);

const END_OF_TODAY = `((date_trunc('day', now() AT TIME ZONE 'Europe/Istanbul') + interval '1 day') AT TIME ZONE 'Europe/Istanbul')`;

function parseLocal(v) {
  const m = String(v || '').match(/^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})$/);
  if (!m) return null;
  const d = new Date(`${m[1]}T${m[2]}:00+03:00`);
  return isNaN(d) ? null : d;
}

// Menü rozeti: geciken + bugünkü bekleyen görev sayısı
async function badge(u) {
  const { rows } = await db.query(
    `SELECT count(*) FILTER (WHERE due_at < now())::int AS overdue,
            count(*) FILTER (WHERE due_at < ${END_OF_TODAY})::int AS due
       FROM tasks WHERE assigned_user_id = $1 AND status = 'pending'`,
    [u.id]
  );
  return rows[0];
}

// Kapsam: kendi görevlerim veya (yönetici/müdür) ekibin görevleri
function scope(u, view, params) {
  params.push(u.organization_id);
  const where = [`t.organization_id = $${params.length}`, `t.status = 'pending'`];
  if (view === 'team' && A.canDistribute(u)) {
    if (A.isManager(u)) {
      params.push(A.branchIds(u));
      where.push(`t.branch_id = ANY($${params.length})`);
    }
  } else {
    params.push(u.id);
    where.push(`t.assigned_user_id = $${params.length}`);
  }
  return where;
}

async function loadTasks(u, view, userFilter) {
  const params = [];
  const where = scope(u, view, params);
  if (view === 'team' && userFilter) {
    params.push(Number(userFilter) || 0);
    where.push(`t.assigned_user_id = $${params.length}`);
  }
  const { rows } = await db.query(
    `SELECT t.*, p.name AS program_name, a.full_name AS assignee_name, c.full_name AS creator_name, l.status AS lead_status,
            CASE WHEN t.due_at < now() THEN 'overdue' WHEN t.due_at < ${END_OF_TODAY} THEN 'today' ELSE 'upcoming' END AS bucket
       FROM tasks t
       LEFT JOIN programs p ON p.id = t.program_id
       JOIN users a ON a.id = t.assigned_user_id
       JOIN users c ON c.id = t.created_by_user_id
       LEFT JOIN leads l ON l.id = t.lead_id
      WHERE ${where.join(' AND ')}
      ORDER BY t.due_at
      LIMIT 500`,
    params
  );
  return rows;
}

async function renderPage(req, res, extra = {}) {
  const u = req.user;
  const view = req.query.view === 'team' && A.canDistribute(u) ? 'team' : 'mine';
  const tasks = await loadTasks(u, view, req.query.user);
  const { rows: [doneToday] } = await db.query(
    `SELECT count(*)::int AS n FROM tasks WHERE assigned_user_id = $1 AND status = 'done'
        AND completed_at >= ${END_OF_TODAY} - interval '1 day'`,
    [u.id]
  );
  res.status(extra.status || 200).render('tasks/index', {
    title: 'Görevler',
    view,
    filters: req.query,
    groups: {
      overdue: tasks.filter((t) => t.bucket === 'overdue'),
      today: tasks.filter((t) => t.bucket === 'today'),
      upcoming: tasks.filter((t) => t.bucket === 'upcoming'),
    },
    doneToday: doneToday.n,
    assignees: A.canDistribute(u) ? await A.assignableUsers(u) : [],
    programs: (await db.query(`SELECT id, name FROM programs WHERE organization_id = $1 AND active ORDER BY name`, [u.organization_id])).rows,
    values: extra.values || {},
    error: extra.error || null,
    openTask: extra.openTask || null,
  });
}

router.get('/tasks', async (req, res, next) => {
  try {
    await renderPage(req, res);
  } catch (e) {
    next(e);
  }
});

// Yeni görev (yönetici / şube müdürü)
router.post('/tasks', async (req, res, next) => {
  const u = req.user;
  try {
    if (!A.canDistribute(u)) return forbid(res, 'Görev atamayı yalnızca yönetici ve şube müdürleri yapabilir.');
    const values = {
      assigned_user_id: Number(req.body.assigned_user_id) || null,
      lead_name: String(req.body.lead_name || '').trim(),
      phone: String(req.body.phone || '').trim(),
      program_id: Number(req.body.program_id) || null,
      due_at: req.body.due_at || '',
      description: String(req.body.description || '').trim(),
    };
    const fail = (error) => { req.query.view = 'team'; return renderPage(req, res, { status: 422, values, error }); };
    const assignee = (await A.assignableUsers(u)).find((x) => x.id === values.assigned_user_id);
    if (!assignee) return fail('Görevin atanacağı danışmanı seçin.');
    const phone = normalizePhone(values.phone);
    if (!phone) return fail('Geçerli bir telefon girin.');
    const due = parseLocal(values.due_at);
    if (!due) return fail('Aranacak tarih ve saati girin.');

    const { rows: [lead] } = await db.query(
      `SELECT l.*, u.full_name AS owner_name FROM leads l LEFT JOIN users u ON u.id = l.assigned_user_id
        WHERE l.organization_id = $1 AND l.phone = $2 AND l.sibling_of IS NULL`,
      [u.organization_id, phone]
    );
    if (!lead && !values.lead_name) return fail('Aday sistemde kayıtlı değil; ad soyad girin.');
    if (lead) {
      if (A.isManager(u) && !A.inBranches(u, lead.branch_id)) return fail('Bu numara başka bir şubede kayıtlı.');
      if (lead.assigned_user_id && lead.assigned_user_id !== assignee.id) {
        return fail(`Bu aday ${lead.owner_name} danışmanında kayıtlı. Görevi ${lead.owner_name} kişisine atayın ya da önce adayı devredin.`);
      }
    }
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      if (lead && !lead.assigned_user_id) {
        // Havuzdaki aday görev verilen kişiye atanır
        await client.query(`UPDATE leads SET assigned_user_id = $1, branch_id = $2, updated_at = now() WHERE id = $3`,
          [assignee.id, A.targetBranch(assignee, lead.branch_id), lead.id]);
        await client.query(
          `INSERT INTO interactions (organization_id, lead_id, user_id, status, note, kind) VALUES ($1,$2,$3,$4,$5,'system')`,
          [u.organization_id, lead.id, u.id, lead.status, `Danışman ataması: ${assignee.full_name} (görev ile)`]
        );
      }
      await client.query(
        `INSERT INTO tasks (organization_id, branch_id, assigned_user_id, created_by_user_id, lead_id, lead_name, phone, program_id, due_at, description)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [u.organization_id, lead ? A.targetBranch(assignee, lead.branch_id) : assignee.branch_id, assignee.id, u.id, lead ? lead.id : null,
          lead ? lead.full_name : values.lead_name, phone, values.program_id || (lead && lead.program_id) || null, due, values.description || null]
      );
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
    req.session.flash = `Görev ${assignee.full_name} kişisine atandı.`;
    res.redirect('/tasks?view=team');
  } catch (e) {
    next(e);
  }
});

async function loadTask(req, res) {
  const { rows: [t] } = await db.query(
    `SELECT * FROM tasks WHERE id = $1 AND organization_id = $2`, [Number(req.params.id) || 0, req.user.organization_id]);
  const u = req.user;
  const ok = t && (t.assigned_user_id === u.id || A.isAdmin(u) || (A.isManager(u) && A.inBranches(u, t.branch_id)));
  if (!ok) {
    res.status(404).render('error', { title: 'Bulunamadı', message: 'Görev bulunamadı.' });
    return null;
  }
  if (t.status !== 'pending') {
    req.session.flash = 'Bu görev zaten kapanmış.';
    res.redirect('/tasks');
    return null;
  }
  return t;
}

// Görevi tamamla: görüşme notu adayın geçmişine işlenir. Aday kayıtlı değilse kaydı açılır.
router.post('/tasks/:id/complete', async (req, res, next) => {
  const u = req.user;
  try {
    const task = await loadTask(req, res);
    if (!task) return;
    const status = req.body.status;
    const note = String(req.body.note || '').trim();
    const nextCall = req.body.next_call_at ? parseLocal(req.body.next_call_at) : null;
    if (!C.isStatus(status) || !note || (req.body.next_call_at && !nextCall)) {
      return renderPage(req, res, { status: 422, error: 'Görevi tamamlamak için durum ve görüşme notu girin.', openTask: task.id });
    }
    const client = await db.pool.connect();
    let leadId = task.lead_id;
    try {
      await client.query('BEGIN');
      if (!leadId) {
        const { rows: [ex] } = await client.query(
          `SELECT id, assigned_user_id, branch_id FROM leads WHERE organization_id = $1 AND phone = $2 AND sibling_of IS NULL`, [u.organization_id, task.phone]);
        if (ex) {
          if (ex.assigned_user_id && ex.assigned_user_id !== task.assigned_user_id) {
            await client.query('ROLLBACK');
            return renderPage(req, res, { status: 422, error: 'Bu numara bu arada başka bir danışmana kaydedilmiş. Yöneticinizle görüşün.', openTask: task.id });
          }
          leadId = ex.id;
          await client.query(`UPDATE leads SET assigned_user_id = $1 WHERE id = $2`, [task.assigned_user_id, ex.id]);
        } else {
          const { rows: [nl] } = await client.query(
            `INSERT INTO leads (organization_id, full_name, phone, program_id, source, status, assigned_user_id, created_by_user_id, branch_id)
             VALUES ($1,$2,$3,$4,'other',$5,$6,$7,$8) RETURNING id`,
            [u.organization_id, task.lead_name, task.phone, task.program_id, status === 'enrolled' ? 'new' : status, task.assigned_user_id, u.id, task.branch_id]
          );
          leadId = nl.id;
        }
        await client.query('UPDATE tasks SET lead_id = $1 WHERE id = $2', [leadId, task.id]);
      }
      // Kesin kayıt seçildiyse ve kayıt bilgisi yoksa: kayıt formuna geç (görev orada tamamlanır)
      if (status === 'enrolled' && !(await client.query('SELECT 1 FROM enrollments WHERE lead_id = $1', [leadId])).rowCount) {
        await client.query('COMMIT');
        req.session.enrollStash = { leadId, note, taskId: task.id };
        return res.redirect(`/leads/${leadId}/enroll`);
      }
      const { rows: [ins] } = await client.query(
        `INSERT INTO interactions (organization_id, lead_id, user_id, status, note, next_call_at)
         VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
        [u.organization_id, leadId, u.id, status, task.description ? `${note}\n(Görev: ${task.description})` : note, nextCall]
      );
      await client.query(`UPDATE leads SET status = $1, next_call_at = $2, updated_at = now() WHERE id = $3`, [status, nextCall, leadId]);
      await client.query(`UPDATE tasks SET status = 'done', completed_at = now(), interaction_id = $1 WHERE id = $2`, [ins.id, task.id]);
      await T.completeDueTasks(client, { leadId, userId: u.id, interactionId: ins.id });
      await T.setReminderTask(client, { leadId, dueAt: nextCall, actorId: u.id, note });
      if (status === 'enrolled') await postEnrollment(client, leadId);
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
    req.session.flash = 'Görev tamamlandı ve görüşme geçmişine işlendi.';
    res.redirect(req.body.view === 'team' ? '/tasks?view=team' : '/tasks');
  } catch (e) {
    next(e);
  }
});

// İptal: yönetici / müdür (kapsamındaki görevler)
router.post('/tasks/:id/cancel', async (req, res, next) => {
  try {
    if (!A.canDistribute(req.user)) return forbid(res, 'Görevi yalnızca yönetici veya şube müdürü iptal edebilir.');
    const task = await loadTask(req, res);
    if (!task) return;
    await db.query(`UPDATE tasks SET status = 'cancelled' WHERE id = $1`, [task.id]);
    req.session.flash = 'Görev iptal edildi.';
    res.redirect('/tasks?view=team');
  } catch (e) {
    next(e);
  }
});

module.exports = router;
module.exports.badge = badge;
