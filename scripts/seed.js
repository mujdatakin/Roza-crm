// İlk kurulum: kurum + ilk yönetici + varsayılan programlar.
// Kullanım: ORG_NAME="Roza Eğitim Grubu" ORG_SLUG=roza ADMIN_EMAIL=... ADMIN_PASSWORD=... ADMIN_NAME=... node scripts/seed.js
const bcrypt = require('bcryptjs');
const db = require('../src/db');
const { DEFAULT_PROGRAMS } = require('../src/constants');

async function seed({ orgName, orgSlug, adminName, adminEmail, adminPassword }) {
  await db.migrate();
  const { rows } = await db.query(
    `INSERT INTO organizations (name, slug) VALUES ($1,$2)
     ON CONFLICT (slug) DO UPDATE SET name = EXCLUDED.name RETURNING id`,
    [orgName, orgSlug]
  );
  const orgId = rows[0].id;
  for (const p of DEFAULT_PROGRAMS) {
    await db.query(`INSERT INTO programs (organization_id, name) VALUES ($1,$2) ON CONFLICT DO NOTHING`, [orgId, p]);
  }
  await db.query(
    `INSERT INTO branches (organization_id, name) SELECT $1, 'Merkez'
      WHERE NOT EXISTS (SELECT 1 FROM branches WHERE organization_id = $1)`, [orgId]);
  await require('../src/sources').ensureDefaults(orgId);
  const exists = await db.query('SELECT id FROM users WHERE lower(email) = lower($1)', [adminEmail]);
  if (!exists.rowCount) {
    await db.query(
      `INSERT INTO users (organization_id, full_name, email, password_hash, role) VALUES ($1,$2,$3,$4,'admin')`,
      [orgId, adminName, adminEmail, await bcrypt.hash(adminPassword, 10)]
    );
  }
  return orgId;
}

if (require.main === module) {
  const e = process.env;
  if (!e.ADMIN_EMAIL || !e.ADMIN_PASSWORD) {
    console.error('ADMIN_EMAIL ve ADMIN_PASSWORD gerekli.');
    process.exit(1);
  }
  seed({
    orgName: e.ORG_NAME || 'Roza Eğitim Grubu',
    orgSlug: e.ORG_SLUG || 'roza',
    adminName: e.ADMIN_NAME || 'Yönetici',
    adminEmail: e.ADMIN_EMAIL,
    adminPassword: e.ADMIN_PASSWORD,
  })
    .then((id) => { console.log('Hazır. Kurum id:', id); return db.pool.end(); })
    .catch((err) => { console.error(err); process.exit(1); });
}

module.exports = { seed };
