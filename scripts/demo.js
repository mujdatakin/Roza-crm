// Demo verisi (sadece geliştirme/deneme için). Şube adları ÖRNEKTİR, gerçek adlarla değiştirilmeli.
// Kullanım: npm run demo   (şifre: demo12345)
const bcrypt = require('bcryptjs');
const db = require('../src/db');
const { seed } = require('./seed');

const BRANCHES = [
  ['İstanbul', 'dershane', ['Kadıköy', 'Ataşehir', 'Üsküdar', 'Bakırköy', 'Beylikdüzü', 'Pendik', 'Maltepe']],
  ['İstanbul', 'okul', ['İstanbul Okulu']],
  ['Balıkesir', 'dershane', ['Balıkesir Merkez', 'Bandırma']],
  ['Balıkesir', 'okul', ['Balıkesir Okulu', 'Edremit Okulu']],
  ['İzmir', 'okul', ['İzmir Okulu']],
];

async function demo() {
  const orgId = await seed({ orgName: 'Roza Eğitim Grubu', orgSlug: 'roza', adminName: 'Genel Yönetici', adminEmail: 'admin@roza.test', adminPassword: 'demo12345' });
  const br = {};
  for (const [city, type, names] of BRANCHES) {
    for (const name of names) {
      const { rows } = await db.query(
        `INSERT INTO branches (organization_id, name, city, type) VALUES ($1,$2,$3,$4)
         ON CONFLICT (organization_id, name) DO UPDATE SET city = EXCLUDED.city, type = EXCLUDED.type RETURNING id`,
        [orgId, name, city, type]);
      br[name] = rows[0].id;
    }
  }
  await db.query(`UPDATE branches SET city = 'İstanbul', type = 'dershane' WHERE organization_id = $1 AND name = 'Merkez'`, [orgId]);
  const h = await bcrypt.hash('demo12345', 10);
  const people = [
    ['mudur@roza.test', 'Selin Yılmaz', 'manager', ['Kadıköy', 'Ataşehir']],
    ['deniz@roza.test', 'Deniz Kaya', 'consultant', ['Kadıköy']],
    ['ebru@roza.test', 'Ebru Demir', 'consultant', ['Kadıköy', 'Ataşehir']],
    ['bal@roza.test', 'Murat Çelik', 'manager', ['Balıkesir Merkez', 'Bandırma', 'Balıkesir Okulu', 'Edremit Okulu']],
  ];
  const uid = {};
  for (const [email, name, role, bs] of people) {
    const ids = bs.map((b) => br[b]);
    const { rows } = await db.query(
      `INSERT INTO users (organization_id, full_name, email, password_hash, role, branch_id) VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT ((lower(email))) DO UPDATE SET role = EXCLUDED.role, branch_id = EXCLUDED.branch_id RETURNING id`,
      [orgId, name, email, h, role, ids[0]]);
    uid[email] = rows[0].id;
    await db.query('DELETE FROM user_branches WHERE user_id = $1', [rows[0].id]);
    for (const id of ids) await db.query('INSERT INTO user_branches VALUES ($1,$2) ON CONFLICT DO NOTHING', [rows[0].id, id]);
  }
  const leads = [
    ['Ali Vural', '05321110001', 'deniz@roza.test', 'Kadıköy', 'new'],
    ['Zeynep Er', '05321110002', 'ebru@roza.test', 'Ataşehir', 'call_again'],
    ['Mert Şahin', '05321110003', 'ebru@roza.test', 'Kadıköy', 'appointment'],
    ['Elif Koç', '05321110004', null, 'Ataşehir', 'new'],
    ['Can Arslan', '05321110005', null, 'Bandırma', 'new'],
  ];
  for (const [name, phone, owner, b, status] of leads) {
    await db.query(
      `INSERT INTO leads (organization_id, full_name, phone, source, status, assigned_user_id, created_by_user_id, branch_id)
       VALUES ($1,$2,$3,'phone',$4,$5,$6,$7) ON CONFLICT DO NOTHING`,
      [orgId, name, '90' + phone.slice(1), status, owner ? uid[owner] : null, uid['mudur@roza.test'], br[b]]);
  }
}

demo().then(() => { console.log('Demo hazır. Şifre: demo12345'); return db.pool.end(); })
  .catch((e) => { console.error(e); process.exit(1); });
