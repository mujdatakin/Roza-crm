// Başvuru kaynakları: kurum bazında tabloda; yönetici ekler, adını değiştirir, pasife alır (silinmez).
// leads.source alanı kaynağın anahtarını (key) tutar.
const db = require('./db');
const { SOURCES } = require('./constants');

// Varsayılan kaynakları her kuruma ekler (var olanlara dokunmaz)
async function ensureDefaults(orgId) {
  for (const [i, s] of SOURCES.entries()) {
    await db.query(
      `INSERT INTO sources (organization_id, key, name, sort) SELECT $1, $2::text, $3::text, $4
        WHERE NOT EXISTS (SELECT 1 FROM sources WHERE organization_id = $1 AND (key = $2 OR lower(name) = lower($3)))`,
      [orgId, s.key, s.label, (i + 1) * 10]);
  }
}

async function list(orgId) {
  const { rows } = await db.query(
    `SELECT id, key, name, active, sort FROM sources WHERE organization_id = $1 ORDER BY sort, id`, [orgId]);
  return rows;
}

// Yeni kayıtta sadece aktif kaynak seçilebilir; düzenlemede mevcut (pasif) kaynak korunabilir
const isValid = (sources, key, current) => sources.some((s) => s.key === key && (s.active || key === current));
const labelOf = (sources) => (key) => (sources.find((s) => s.key === key) || { name: key || '—' }).name;

module.exports = { ensureDefaults, list, isValid, labelOf };
