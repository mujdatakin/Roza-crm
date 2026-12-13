// Demo verisi (sadece geliştirme/deneme için). Şube adları Roza'nın gerçek 13 birimi; kullanıcılar ve adaylar örnektir.
// Kullanım: npm run demo   (şifre: demo12345)
const bcrypt = require('bcryptjs');
const db = require('../src/db');
const { seed } = require('./seed');

const BRANCHES = [
  ['İstanbul', 'dershane', ['Çukurçeşme', 'Beşyüzevler', 'Sultangazi', 'Gaziosmanpaşa', 'Loca', 'Göktürk', 'Bayrampaşa']],
  ['İstanbul', 'okul', ['Açı Anadolu Lisesi']],
  ['Balıkesir', 'dershane', ['Bandırma Çözüm Kurs', 'Paşakonak Çözüm Kurs']],
  ['Balıkesir', 'okul', ['Gönen Doğa Koleji', 'Bandırma Doğa Koleji']],
  ['İzmir', 'okul', ['Aliağa Fen Bilimleri Koleji']],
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
    ['mudur@roza.test', 'Selin Yılmaz', 'manager', ['Çukurçeşme', 'Beşyüzevler']],
    ['deniz@roza.test', 'Deniz Kaya', 'consultant', ['Çukurçeşme']],
    ['ebru@roza.test', 'Ebru Demir', 'consultant', ['Çukurçeşme', 'Beşyüzevler']],
    ['bal@roza.test', 'Murat Çelik', 'manager', ['Bandırma Çözüm Kurs', 'Paşakonak Çözüm Kurs', 'Gönen Doğa Koleji', 'Bandırma Doğa Koleji']],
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
    ['Ali Vural', '05321110001', 'deniz@roza.test', 'Çukurçeşme', 'new'],
    ['Zeynep Er', '05321110002', 'ebru@roza.test', 'Beşyüzevler', 'call_again'],
    ['Mert Şahin', '05321110003', 'ebru@roza.test', 'Çukurçeşme', 'appointment'],
    ['Elif Koç', '05321110004', null, 'Beşyüzevler', 'new'],
    ['Can Arslan', '05321110005', null, 'Bandırma Çözüm Kurs', 'new'],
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
