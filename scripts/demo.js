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
  // Kurulumda açılan boş "Merkez" şubesi demoda gerekmez: içinde kimse/aday yoksa pasife alınır
  await db.query(
    `UPDATE branches b SET active = false WHERE b.organization_id = $1 AND b.name = 'Merkez'
        AND NOT EXISTS (SELECT 1 FROM leads l WHERE l.branch_id = b.id)
        AND NOT EXISTS (SELECT 1 FROM user_branches ub WHERE ub.branch_id = b.id)`, [orgId]);
  const h = await bcrypt.hash('demo12345', 10);
  const people = [
    ['mudur@roza.test', 'Selin Yılmaz', 'manager', ['Çukurçeşme', 'Beşyüzevler']],
    ['deniz@roza.test', 'Deniz Kaya', 'consultant', ['Çukurçeşme']],
    ['ebru@roza.test', 'Ebru Demir', 'consultant', ['Çukurçeşme', 'Beşyüzevler']],
    ['can@roza.test', 'Can Öztürk', 'consultant', ['Sultangazi']],
    ['elif@roza.test', 'Elif Aksoy', 'consultant', ['Bandırma Çözüm Kurs']],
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
  const prog = Object.fromEntries((await db.query('SELECT id, name FROM programs WHERE organization_id = $1', [orgId])).rows.map((p) => [p.name, p.id]));
  // [öğrenci, veli, veli tel, öğrenci tel, sınıf, program, dil, danışman, şube, durum]
  const leads = [
    ['Ali Vural', 'Hasan Vural', '05321110001', '05421110001', '12', 'YKS', null, 'deniz@roza.test', 'Çukurçeşme', 'new'],
    ['Zeynep Er', 'Ayten Er', '05321110002', null, '8', 'LGS', null, 'ebru@roza.test', 'Beşyüzevler', 'call_again'],
    ['Mert Şahin', 'Kemal Şahin', '05321110003', '05421110003', '10', 'Yabancı Dil Sınavı', 'en', 'ebru@roza.test', 'Çukurçeşme', 'appointment'],
    ['Elif Koç', 'Sevgi Koç', '05321110004', null, '6', 'Okul Sınavlarına Hazırlık', null, null, 'Beşyüzevler', 'new'],
    ['Can Arslan', 'Fatma Arslan', '05321110005', null, 'graduate', 'YKS', null, null, 'Bandırma Çözüm Kurs', 'new'],
  ];
  for (const [name, parent, phone, sphone, grade, p, lang, owner, b, status] of leads) {
    await db.query(
      `INSERT INTO leads (organization_id, full_name, parent_name, phone, student_phone, grade, program_id, exam_language,
                          source, status, assigned_user_id, created_by_user_id, branch_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'phone',$9,$10,$11,$12) ON CONFLICT DO NOTHING`,
      [orgId, name, parent, '90' + phone.slice(1), sphone ? '90' + sphone.slice(1) : null, grade, prog[p] || null, lang,
        status, owner ? uid[owner] : null, uid['mudur@roza.test'], br[b]]);
  }
  // Kardeş kaydı örneği: Ali Vural'ın kardeşi (aynı veli telefonu)
  await db.query(
    `INSERT INTO leads (organization_id, full_name, parent_name, phone, grade, program_id, source, status, assigned_user_id, created_by_user_id, branch_id, sibling_of)
     SELECT $1, 'Ayşe Vural', 'Hasan Vural', l.phone, '8', $2, 'phone', 'informed', l.assigned_user_id, l.assigned_user_id, l.branch_id, l.id
       FROM leads l WHERE l.organization_id = $1 AND l.phone = '905321110001' AND l.sibling_of IS NULL
        AND NOT EXISTS (SELECT 1 FROM leads x WHERE x.organization_id = $1 AND x.full_name = 'Ayşe Vural')`,
    [orgId, prog.LGS || null]);
  await history(orgId, uid, br);
}

// Panelin boş görünmemesi için son 45 güne yayılmış örnek adaylar, görüşmeler ve kesin kayıtlar (sabit tohumlu)
async function history(orgId, uid, br) {
  const { rows: [{ n }] } = await db.query(`SELECT count(*)::int AS n FROM leads WHERE organization_id = $1 AND full_name LIKE 'Örnek Aday %'`, [orgId]);
  if (n) return;
  let seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const pick = (a) => a[Math.floor(rnd() * a.length)];
  const progs = (await db.query('SELECT id, name FROM programs WHERE organization_id = $1', [orgId])).rows;
  const weights = { YKS: 6, LGS: 4, 'Yabancı Dil Sınavı': 2, 'Okul Sınavlarına Hazırlık': 3 };
  const progPool = progs.filter((p) => weights[p.name]).flatMap((p) => Array(weights[p.name]).fill(p));
  // Programa uygun sınıf (LGS: 8; YKS: 11, 12, mezun; diğerleri 5-12)
  const gradeFor = (name) => (name === 'LGS' ? '8' : name === 'YKS' ? pick(['11', '12', 'graduate']) : pick(['5', '6', '7', '9', '10', '11']));
  const langs = ['en', 'en', 'en', 'de', 'fr'];
  const owners = [['deniz@roza.test', 'Çukurçeşme'], ['ebru@roza.test', 'Beşyüzevler'], ['ebru@roza.test', 'Çukurçeşme'], ['can@roza.test', 'Sultangazi'], ['elif@roza.test', 'Bandırma Çözüm Kurs']];
  const notes = ['Bilgi verildi, düşünecek', 'Veli ile görüşüldü', 'Fiyat soruldu', 'Randevu verildi', 'Tekrar aranacak'];
  for (let i = 1; i <= 120; i++) {
    const [email, b] = pick(owners);
    const daysAgo = Math.floor(rnd() * 45);
    const created = new Date(Date.now() - daysAgo * 86400000 - Math.floor(rnd() * 8) * 3600000);
    const r = rnd();
    const status = r < 0.18 ? 'enrolled' : r < 0.35 ? 'negative' : pick(['informed', 'call_again', 'appointment', 'new']);
    const p = pick(progPool);
    const { rows: [l] } = await db.query(
      `INSERT INTO leads (organization_id, full_name, phone, source, status, program_id, assigned_user_id, created_by_user_id, branch_id, created_at, updated_at,
                          parent_name, grade, exam_language, student_phone)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$7,$8,$9,$9,$10,$11,$12,$13) RETURNING id`,
      [orgId, `Örnek Aday ${i}`, '90539' + String(1000000 + i).slice(1), pick(['phone', 'walk_in', 'instagram_web', 'scholarship_exam']),
        status, p.id, uid[email], br[b], created, `Örnek Veli ${i}`, gradeFor(p.name),
        p.name === 'Yabancı Dil Sınavı' ? pick(langs) : null, rnd() < 0.5 ? '90549' + String(1000000 + i).slice(1) : null]);
    const calls = 1 + Math.floor(rnd() * 3);
    let t = created.getTime();
    for (let c = 0; c < calls; c++) {
      t = t + Math.floor(rnd() * 4) * 86400000 + 3600000;
      if (t > Date.now()) break;
      await db.query(`INSERT INTO interactions (organization_id, lead_id, user_id, status, note, occurred_at) VALUES ($1,$2,$3,$4,$5,$6)`,
        [orgId, l.id, uid[email], c === calls - 1 ? status : 'informed', pick(notes), new Date(t)]);
    }
    if (status === 'enrolled') {
      const price = pick([45000, 52000, 60000, 38000]);
      await db.query(
        `INSERT INTO enrollments (organization_id, branch_id, lead_id, program_id, term, list_price, net_amount, payment_method, consultant_id, created_by, created_at)
         SELECT $1, $2, $3, program_id, '2026-2027', $4, $4, 'Kart', $5, $5, $6 FROM leads WHERE id = $3`,
        [orgId, br[b], l.id, price, uid[email], new Date(t)]);
    }
  }
}

demo().then(() => { console.log('Demo hazır. Şifre: demo12345'); return db.pool.end(); })
  .catch((e) => { console.error(e); process.exit(1); });
