// Rol ve şube bazlı erişim kuralları tek yerde.
//  admin      : kurumun tüm şubeleri
//  manager    : bağlı olduğu şubelerin tüm adayları (havuz dahil), bu şubelerde dağıtım
//  consultant : sadece kendisine atanmış adaylar
// Kullanıcı birden fazla şubeye bağlı olabilir (user_branches); users.branch_id ana şubedir.
const db = require('./db');

const ROLES = [
  { key: 'admin', label: 'Genel Yönetici' },
  { key: 'manager', label: 'Şube Müdürü' },
  { key: 'consultant', label: 'Danışman' },
];
const roleLabel = (k) => (ROLES.find((r) => r.key === k) || { label: k }).label;
const BRANCH_TYPES = [
  { key: 'dershane', label: 'Dershane' },
  { key: 'okul', label: 'Okul' },
];
const branchTypeLabel = (k) => (BRANCH_TYPES.find((t) => t.key === k) || { label: '' }).label;

const isAdmin = (u) => !!u && u.role === 'admin';
const isManager = (u) => !!u && u.role === 'manager';
const canDistribute = (u) => isAdmin(u) || isManager(u);
// Akışa düz mesaj: yönetici, müdür ve yetkisi kapatılmamış danışmanlar
const canPostMessage = (u) => canDistribute(u) || (!!u && u.role === 'consultant' && u.can_post_feed !== false);

const branchIds = (u) => (u && u.branch_ids && u.branch_ids.length ? u.branch_ids : u && u.branch_id ? [u.branch_id] : []);
const inBranches = (u, bid) => branchIds(u).includes(bid);
// Aday bir kişiye atanınca şubesi: kişi adayın şubesine bağlıysa aynı kalır, değilse kişinin ana şubesine geçer.
const targetBranch = (user, current) => (!user || !user.branch_id || inBranches(user, current) ? current : user.branch_id);

// Kullanıcının bağlı olduğu şubeleri yükleyen SQL parçası (u = users alias)
const USER_BRANCH_IDS = `COALESCE((SELECT array_agg(x.b ORDER BY x.b) FROM (
    SELECT ub.branch_id AS b FROM user_branches ub WHERE ub.user_id = u.id UNION SELECT u.branch_id) x WHERE x.b IS NOT NULL), '{}')`;
const USER_BRANCH_NAMES = `(SELECT string_agg(bb.name, ', ' ORDER BY bb.name COLLATE "tr-TR-x-icu") FROM branches bb
    WHERE bb.id = u.branch_id OR bb.id IN (SELECT ub.branch_id FROM user_branches ub WHERE ub.user_id = u.id))`;

function canSeeLead(u, lead) {
  if (!u || !lead || lead.organization_id !== u.organization_id) return false;
  if (isAdmin(u)) return true;
  if (isManager(u)) return inBranches(u, lead.branch_id);
  return lead.assigned_user_id === u.id;
}

// Listeleme kapsamı: where dizisine ve params'a ekler.
function scopeLeads(u, where, params) {
  params.push(u.organization_id);
  where.push(`l.organization_id = $${params.length}`);
  if (isManager(u)) {
    params.push(branchIds(u));
    where.push(`l.branch_id = ANY($${params.length})`);
  } else if (!isAdmin(u)) {
    params.push(u.id);
    where.push(`l.assigned_user_id = $${params.length}`);
  }
}

// Kullanıcının aday atayabileceği aktif kişiler. branchId verilirse o şubeye bağlı olanlarla sınırlanır.
async function assignableUsers(u, branchId) {
  const params = [u.organization_id];
  const conds = [];
  const memberOf = (p) => `(u.branch_id = ANY(${p}) OR EXISTS (SELECT 1 FROM user_branches ub WHERE ub.user_id = u.id AND ub.branch_id = ANY(${p})))`;
  if (!canDistribute(u)) {
    params.push(u.id);
    conds.push(`u.id = $${params.length}`);
  } else {
    if (isManager(u)) {
      params.push(branchIds(u));
      conds.push(memberOf(`$${params.length}`));
    }
    if (branchId) {
      params.push([branchId]);
      conds.push(isManager(u) ? memberOf(`$${params.length}`) : `(${memberOf(`$${params.length}`)} OR u.role = 'admin')`);
    }
  }
  const { rows } = await db.query(
    `SELECT u.id, u.full_name, u.role, u.branch_id, ${USER_BRANCH_IDS} AS branch_ids, ${USER_BRANCH_NAMES} AS branch_name,
            (SELECT count(*) FROM leads l WHERE l.assigned_user_id = u.id)::int AS lead_count
       FROM users u LEFT JOIN branches br ON br.id = u.branch_id
      WHERE u.organization_id = $1 AND u.status = 'active'${conds.map((c) => ' AND ' + c).join('')}
      ORDER BY br.name NULLS FIRST, (u.role = 'manager') DESC, u.full_name`,
    params
  );
  return rows;
}

async function branches(orgId, { activeOnly = true, ids = null } = {}) {
  const params = [orgId];
  let cond = activeOnly ? ' AND active' : '';
  if (ids) {
    params.push(ids);
    cond += ' AND id = ANY($2)';
  }
  const { rows } = await db.query(
    `SELECT id, name, active, city, type FROM branches WHERE organization_id = $1${cond} ORDER BY city COLLATE "tr-TR-x-icu" NULLS LAST, type, name COLLATE "tr-TR-x-icu"`,
    params
  );
  return rows;
}

// Kullanıcının kendi şubeleri (müdür/danışman seçimleri için)
const ownBranches = (u) => branches(u.organization_id, { ids: branchIds(u) });

module.exports = {
  ROLES, roleLabel, BRANCH_TYPES, branchTypeLabel, isAdmin, isManager, canDistribute, canPostMessage,
  branchIds, inBranches, targetBranch, USER_BRANCH_IDS, USER_BRANCH_NAMES,
  canSeeLead, scopeLeads, assignableUsers, branches, ownBranches,
};
