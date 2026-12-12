// Rol ve şube bazlı erişim kuralları tek yerde.
//  admin      : kurumun tüm şubeleri
//  manager    : kendi şubesinin tüm adayları (havuz dahil), şubesinde dağıtım
//  consultant : sadece kendisine atanmış adaylar
const db = require('./db');

const ROLES = [
  { key: 'admin', label: 'Genel Yönetici' },
  { key: 'manager', label: 'Şube Müdürü' },
  { key: 'consultant', label: 'Danışman' },
];
const roleLabel = (k) => (ROLES.find((r) => r.key === k) || { label: k }).label;

const isAdmin = (u) => !!u && u.role === 'admin';
const isManager = (u) => !!u && u.role === 'manager';
const canDistribute = (u) => isAdmin(u) || isManager(u);
// Akışa düz mesaj: yönetici, müdür ve yetkisi kapatılmamış danışmanlar
const canPostMessage = (u) => canDistribute(u) || (!!u && u.role === 'consultant' && u.can_post_feed !== false);

function canSeeLead(u, lead) {
  if (!u || !lead || lead.organization_id !== u.organization_id) return false;
  if (isAdmin(u)) return true;
  if (isManager(u)) return lead.branch_id === u.branch_id;
  return lead.assigned_user_id === u.id;
}

// Listeleme kapsamı: where dizisine ve params'a ekler.
function scopeLeads(u, where, params) {
  params.push(u.organization_id);
  where.push(`l.organization_id = $${params.length}`);
  if (isManager(u)) {
    params.push(u.branch_id);
    where.push(`l.branch_id = $${params.length}`);
  } else if (!isAdmin(u)) {
    params.push(u.id);
    where.push(`l.assigned_user_id = $${params.length}`);
  }
}

// Kullanıcının aday atayabileceği aktif kişiler. branchId verilirse o şubeyle sınırlanır.
async function assignableUsers(u, branchId) {
  const params = [u.organization_id];
  let cond = '';
  const b = isManager(u) ? u.branch_id : branchId;
  if (!canDistribute(u)) {
    params.push(u.id);
    cond = ` AND u.id = $2`;
  } else if (b) {
    params.push(b);
    cond = isManager(u) ? ` AND u.branch_id = $2` : ` AND (u.branch_id = $2 OR u.role = 'admin')`;
  }
  const { rows } = await db.query(
    `SELECT u.id, u.full_name, u.role, u.branch_id, br.name AS branch_name,
            (SELECT count(*) FROM leads l WHERE l.assigned_user_id = u.id)::int AS lead_count
       FROM users u LEFT JOIN branches br ON br.id = u.branch_id
      WHERE u.organization_id = $1 AND u.status = 'active'${cond}
      ORDER BY br.name NULLS FIRST, (u.role = 'manager') DESC, u.full_name`,
    params
  );
  return rows;
}

async function branches(orgId, { activeOnly = true } = {}) {
  const { rows } = await db.query(
    `SELECT id, name, active FROM branches WHERE organization_id = $1 ${activeOnly ? 'AND active' : ''} ORDER BY name`,
    [orgId]
  );
  return rows;
}

module.exports = { ROLES, roleLabel, isAdmin, isManager, canDistribute, canPostMessage, canSeeLead, scopeLeads, assignableUsers, branches };
