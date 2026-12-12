// Görev yardımcıları (transaction client ile de çalışır)

// Adaya hatırlatma tarihi girildiğinde: adayın bekleyen hatırlatma görevleri iptal edilir,
// sorumlu danışmana yeni görev açılır. Aday havuzdaysa (sorumlu yok) görev açılmaz.
async function setReminderTask(db, { leadId, dueAt, actorId, note }) {
  await db.query(
    `UPDATE tasks SET status = 'cancelled' WHERE lead_id = $1 AND status = 'pending' AND source = 'reminder'`,
    [leadId]
  );
  if (!dueAt) return null;
  const { rows } = await db.query(
    `INSERT INTO tasks (organization_id, branch_id, assigned_user_id, created_by_user_id, lead_id, lead_name, phone,
                        program_id, due_at, description, source)
     SELECT l.organization_id, l.branch_id, l.assigned_user_id, $2, l.id, l.full_name, l.phone, l.program_id, $3, $4, 'reminder'
       FROM leads l WHERE l.id = $1 AND l.assigned_user_id IS NOT NULL
     RETURNING id`,
    [leadId, actorId, dueAt, note || null]
  );
  return rows[0] ? rows[0].id : null;
}

// Adayla görüşme kaydedildiğinde: bu kişinin o adaya ait, vadesi bugün sonuna kadar olan bekleyen görevleri tamamlanır.
async function completeDueTasks(db, { leadId, userId, interactionId }) {
  await db.query(
    `UPDATE tasks SET status = 'done', completed_at = now(), interaction_id = $3
      WHERE lead_id = $1 AND assigned_user_id = $2 AND status = 'pending'
        AND due_at < (date_trunc('day', now() AT TIME ZONE 'Europe/Istanbul') + interval '1 day') AT TIME ZONE 'Europe/Istanbul'`,
    [leadId, userId, interactionId]
  );
}

// Aday başka birine atanınca bekleyen hatırlatma görevleri de yeni sorumluya geçer.
async function moveReminderTasks(db, leadIds, userIds) {
  if (!leadIds.length) return;
  await db.query(
    `UPDATE tasks t SET assigned_user_id = x.uid, branch_id = l.branch_id
       FROM unnest($1::int[], $2::int[]) AS x(lid, uid), leads l
      WHERE t.lead_id = x.lid AND l.id = x.lid AND x.uid IS NOT NULL AND t.status = 'pending' AND t.source = 'reminder'`,
    [leadIds, userIds]
  );
}

module.exports = { setReminderTask, completeDueTasks, moveReminderTasks };
