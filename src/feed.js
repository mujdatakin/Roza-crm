// Haber akışı yardımcıları
const C = require('./constants');

const TAGS = [
  { key: 'general', label: 'Genel' },
  { key: 'price', label: 'Fiyat' },
  { key: 'campaign', label: 'Kampanya' },
];
const tagLabel = (k) => (TAGS.find((t) => t.key === k) || { label: k || '' }).label;

// "Ayşe Nur Yılmaz" -> "Ayşe Nur Y." (KVKK: soyadın yalnızca baş harfi)
function maskName(full) {
  const parts = String(full || '').trim().split(/\s+/).filter(Boolean);
  if (parts.length < 2) return parts[0] || '';
  const last = parts.pop();
  return `${parts.join(' ')} ${last.charAt(0).toLocaleUpperCase('tr-TR')}.`;
}

// Aday kesin kayda döndüğünde akışa otomatik satır ekler (aday başına bir kez).
// db: pool veya transaction client
async function postEnrollment(db, leadId) {
  const { rows } = await db.query(
    `SELECT l.id, l.organization_id, l.branch_id, l.full_name, l.enroll_type, l.yks_field,
            p.name AS program_name, b.name AS branch_name, u.full_name AS consultant_name
       FROM leads l
       LEFT JOIN programs p ON p.id = l.program_id
       LEFT JOIN branches b ON b.id = l.branch_id
       LEFT JOIN users u ON u.id = l.assigned_user_id
      WHERE l.id = $1`,
    [leadId]
  );
  const l = rows[0];
  if (!l) return;
  let program = l.program_name || '';
  if (l.enroll_type) program += `${program ? ' · ' : ''}${C.enrollTypeLabel(l.enroll_type)}`;
  const body =
    `${l.branch_name ? l.branch_name + ' şubesi: ' : ''}${maskName(l.full_name)} ` +
    `${program ? program + ' programına ' : ''}kesin kayıt oldu` +
    `${l.consultant_name ? ` (Danışman: ${l.consultant_name})` : ''}.`;
  await db.query(
    `INSERT INTO posts (organization_id, branch_id, kind, body, lead_id)
     VALUES ($1, NULL, 'enrollment', $2, $3)
     ON CONFLICT (lead_id) WHERE kind = 'enrollment' DO NOTHING`,
    [l.organization_id, body, l.id]
  );
}

module.exports = { TAGS, tagLabel, maskName, postEnrollment };
