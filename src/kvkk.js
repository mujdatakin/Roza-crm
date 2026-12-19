// KVKK yardımcıları: erişim kaydı, ilgili kişi verisinin dışa aktarımı, anonimleştirme, saklama süresi.
const db = require('./db');

const RETENTION_YEARS = Number(process.env.RETENTION_YEARS) || 2;

async function logAccess(req, leadId, action) {
  await db.query(
    'INSERT INTO access_logs (organization_id, user_id, lead_id, action, ip) VALUES ($1,$2,$3,$4,$5)',
    [req.user.organization_id, req.user.id, leadId, action, req.ip || null]);
}

// İlgili kişi başvurusu için adayın tüm verisi (JSON)
async function exportLead(leadId) {
  const one = async (sql) => (await db.query(sql, [leadId])).rows;
  const [lead] = await one(
    `SELECT l.id, l.full_name, l.parent_name, l.phone AS parent_phone, l.student_phone, l.email, l.grade, l.exam_language, l.yks_field, l.enroll_type, l.lessons, l.source, l.status,
            l.extra, l.created_at, l.kvkk_informed_at, l.kvkk_channel, l.marketing_consent, l.marketing_consent_at,
            p.name AS program, b.name AS branch, u.full_name AS consultant
       FROM leads l LEFT JOIN programs p ON p.id = l.program_id LEFT JOIN branches b ON b.id = l.branch_id
       LEFT JOIN users u ON u.id = l.assigned_user_id WHERE l.id = $1`);
  return {
    generated_at: new Date().toISOString(),
    lead,
    interactions: await one(
      `SELECT i.occurred_at, i.status, i.note, i.kind, u.full_name AS user_name FROM interactions i JOIN users u ON u.id = i.user_id
        WHERE i.lead_id = $1 ORDER BY i.occurred_at`),
    enrollment: (await one(
      `SELECT e.term, e.list_price, e.discount_percent, e.discount_amount, e.net_amount, e.down_payment, e.installment_count,
              e.payment_method, e.contract_no, e.created_at FROM enrollments e WHERE e.lead_id = $1`))[0] || null,
    installments: await one(
      `SELECT i.no, i.due_date, i.amount, i.status, i.paid_at FROM installments i JOIN enrollments e ON e.id = i.enrollment_id
        WHERE e.lead_id = $1 ORDER BY i.no`),
  };
}

// Kişisel verileri geri dönülmez biçimde siler; istatistik için durum, kaynak, program, şube ve tutarlar kalır.
async function anonymizeLead(client, leadId) {
  await client.query(
    `UPDATE leads SET full_name = 'Anonim aday #' || id, parent_name = NULL, phone = 'anon-' || id, student_phone = NULL, email = NULL,
            lessons = NULL, extra = NULL, sibling_reason = NULL, next_call_at = NULL,
            marketing_consent = false, anonymized_at = now(), updated_at = now()
      WHERE id = $1`, [leadId]);
  await client.query(`UPDATE interactions SET note = '[anonimleştirildi]' WHERE lead_id = $1 AND note IS NOT NULL`, [leadId]);
  await client.query(
    `UPDATE tasks SET lead_name = NULL, phone = NULL, description = NULL,
            status = CASE WHEN status = 'pending' THEN 'cancelled' ELSE status END WHERE lead_id = $1`, [leadId]);
  await client.query(`UPDATE posts SET deleted_at = COALESCE(deleted_at, now()) WHERE lead_id = $1`, [leadId]);
  await client.query(`UPDATE enrollments SET contract_no = NULL, notes = NULL WHERE lead_id = $1`, [leadId]);
}

// Saklama süresi: kesin kayıt olmayan ve RETENTION_YEARS yıldır hareket görmeyen adaylar anonimleştirilir.
// (Kesin kayıtlar sözleşme ve muhasebe yükümlülükleri nedeniyle bu kapsamda değildir.)
async function anonymizeExpired(years = RETENTION_YEARS) {
  const { rows } = await db.query(
    `SELECT l.id FROM leads l
      WHERE l.anonymized_at IS NULL AND l.status <> 'enrolled'
        AND NOT EXISTS (SELECT 1 FROM enrollments e WHERE e.lead_id = l.id)
        AND GREATEST(l.updated_at, COALESCE((SELECT max(i.occurred_at) FROM interactions i WHERE i.lead_id = l.id), l.created_at))
            < now() - make_interval(years => $1)`, [years]);
  for (const r of rows) {
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      await anonymizeLead(client, r.id);
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  }
  return rows.length;
}

module.exports = { RETENTION_YEARS, logAccess, exportLead, anonymizeLead, anonymizeExpired };
