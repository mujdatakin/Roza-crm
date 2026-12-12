const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const request = require('supertest');
const bcrypt = require('bcryptjs');
const db = require('../src/db');
const { createApp } = require('../src/app');
const { seed } = require('../scripts/seed');
const im = require('../src/importer');

let app, org, consultantIds;

async function login(email) {
  const agent = request.agent(app);
  const page = await agent.get('/login');
  const csrf = page.text.match(/name="_csrf" value="([^"]+)"/)[1];
  await agent.post('/login').type('form').send({ _csrf: csrf, login: email, password: 'sifre1234' }).expect(302);
  return agent;
}
const csrfOf = async (agent, url) => (await agent.get(url)).text.match(/name="_csrf" value="([^"]+)"/)[1];

async function upload(agent, buf, filename, name) {
  const csrf = await csrfOf(agent, '/admin/imports');
  const r = await agent.post(`/admin/imports?_csrf=${csrf}`).field('name', name || '').attach('file', buf, filename);
  return r;
}

before(async () => {
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  org = await seed({ orgName: 'Roza', orgSlug: 'roza', adminName: 'Admin', adminEmail: 'admin@a.test', adminPassword: 'sifre1234' });
  consultantIds = [];
  for (const n of ['Ayşe', 'Burak', 'Cem']) {
    const { rows } = await db.query(
      `INSERT INTO users (organization_id, full_name, email, password_hash, role) VALUES ($1,$2,$3,$4,'consultant') RETURNING id`,
      [org, n, `${n.toLowerCase().replace('ş', 's')}@a.test`, await bcrypt.hash('sifre1234', 4)]
    );
    consultantIds.push(rows[0].id);
  }
  app = createApp();
});
after(() => db.pool.end());

test('başlık tahmini ve sınıf/alan çözümleme', () => {
  assert.deepStrictEqual(im.guessMapping(['Adı', 'Soyadı', 'GSM', 'Veli Adı', 'Veli Tel', 'Sınıf', 'E-posta']),
    ['first_name', 'last_name', 'phone', 'parent_name', '', 'grade', 'email']);
  assert.deepStrictEqual(im.guessMapping(['Ad Soyad', 'Telefon']), ['full_name', 'phone']);
  assert.strictEqual(im.parseGrade('12. Sınıf'), '12');
  assert.strictEqual(im.parseGrade('MEZUN'), 'graduate');
  assert.strictEqual(im.parseYksField('Eşit Ağırlık'), 'ea');
  assert.deepStrictEqual(im.parseCsv('a;b\n"x;1";2\r\n'), [['a', 'b'], ['x;1', '2']]);
});

test('xlsx yükleme: önizleme, eşleştirme, dağıtım, hatalı satır', async () => {
  const admin = await login('admin@a.test');
  const r = await upload(admin, fs.readFileSync(path.join(__dirname, 'fixtures/bursluluk.xlsx')), 'bursluluk.xlsx', 'Bursluluk Aralık');
  assert.strictEqual(r.status, 302);
  const url = r.headers.location;
  const preview = await admin.get(url);
  assert.match(preview.text, /Selin/);
  assert.match(preview.text, /<strong>3<\/strong> satır/);

  const { rows: [lgs] } = await db.query(`SELECT id FROM programs WHERE name = 'LGS' AND organization_id = $1`, [org]);
  const csrf = await csrfOf(admin, url);
  const done = await admin.post(url).type('form').send({
    _csrf: csrf, name: 'Bursluluk Aralık', source: 'scholarship_exam', status: 'new', program_id: lgs.id,
    map_0: 'first_name', map_1: 'last_name', map_2: 'phone', map_3: 'parent_name', map_4: 'grade', map_5: '', map_6: '',
    user_ids: [consultantIds[0], consultantIds[1]],
  });
  assert.strictEqual(done.status, 302);
  const { rows } = await db.query(`SELECT full_name, phone, parent_name, grade, extra, assigned_user_id, source, program_id FROM leads ORDER BY id`);
  assert.strictEqual(rows.length, 2);
  assert.deepStrictEqual(rows[0], {
    full_name: 'Selin Aydın', phone: '905551110001', parent_name: 'Murat Aydın', grade: '8',
    extra: { Okulu: 'Cumhuriyet Ortaokulu', Puan: '455.25' }, assigned_user_id: consultantIds[0], source: 'scholarship_exam', program_id: lgs.id,
  });
  assert.strictEqual(rows[1].grade, 'graduate');
  assert.strictEqual(rows[1].assigned_user_id, consultantIds[1]);
  const report = await admin.get(url);
  assert.match(report.text, /Telefon boş/);
  const { rows: [b] } = await db.query('SELECT status, created_count, invalid_count, rows FROM import_batches');
  assert.deepStrictEqual(b, { status: 'done', created_count: 2, invalid_count: 1, rows: null });

  // Danışman yeni adayını görür; ek bilgiler sayfada
  const ayse = await login('ayse@a.test');
  const list = await ayse.get('/leads');
  assert.match(list.text, /Selin Aydın/);
  assert.doesNotMatch(list.text, /Kerem/);
  const { rows: [sel] } = await db.query(`SELECT id FROM leads WHERE phone = '905551110001'`);
  const page = await ayse.get(`/leads/${sel.id}`);
  assert.match(page.text, /Cumhuriyet Ortaokulu/);
  assert.match(page.text, /Toplu yükleme: Bursluluk Aralık/);
});

test('danışman toplu yükleme yapamaz', async () => {
  const ayse = await login('ayse@a.test');
  assert.strictEqual((await ayse.get('/admin/imports')).status, 403);
});

test('5.000 satırlık CSV: mükerrerler ayıklanır, eşit dağıtılır', async () => {
  const admin = await login('admin@a.test');
  const lines = ['Ad Soyad;Telefon;Sınıf;Alan'];
  for (let i = 0; i < 5000; i++) lines.push(`Öğrenci ${i};0544 ${String(i).padStart(7, '0').replace(/(\d{3})(\d{2})(\d{2})/, '$1 $2 $3')};${(i % 4) + 9}. Sınıf;SAY`);
  lines.push('Tekrar Eden;0544 000 00 01;10;'); // dosya içi tekrar
  lines.push('Zaten Var;0555 111 00 01;8;');   // önceki yüklemede var
  lines.push('Bozuk;123;8;');
  const buf = Buffer.from(lines.join('\r\n'), 'utf8');
  const r = await upload(admin, buf, 'buyuk.csv', 'Büyük Liste');
  const url = r.headers.location;
  const csrf = await csrfOf(admin, url);
  const { rows: [yks] } = await db.query(`SELECT id FROM programs WHERE name = 'YKS' AND organization_id = $1`, [org]);
  const t0 = Date.now();
  await admin.post(url).type('form').send({
    _csrf: csrf, source: 'scholarship_exam', status: 'new', program_id: yks.id,
    map_0: 'full_name', map_1: 'phone', map_2: 'grade', map_3: 'yks_field', user_ids: consultantIds,
  }).expect(302);
  const ms = Date.now() - t0;
  assert.ok(ms < 15000, `çok yavaş: ${ms} ms`);
  const { rows: [b] } = await db.query(`SELECT created_count, duplicate_count, invalid_count FROM import_batches WHERE name = 'Büyük Liste'`);
  assert.deepStrictEqual(b, { created_count: 5000, duplicate_count: 2, invalid_count: 1 });
  const { rows: dist } = await db.query(
    `SELECT assigned_user_id, count(*)::int AS n FROM leads l JOIN import_batches b ON b.id = l.import_batch_id
      WHERE b.name = 'Büyük Liste' GROUP BY 1 ORDER BY 1`);
  assert.deepStrictEqual(dist.map((d) => d.n), [1667, 1667, 1666]);
  const { rows: [y] } = await db.query(`SELECT count(*)::int AS n FROM leads WHERE yks_field = 'say'`);
  assert.strictEqual(y.n, 5000);
  // Önceden kayıtlı adayın geçmişine not düşüldü, danışmanı değişmedi
  const { rows: [old] } = await db.query(
    `SELECT l.assigned_user_id, (SELECT count(*)::int FROM interactions i WHERE i.lead_id = l.id AND i.note LIKE '%Büyük Liste%') AS notes
       FROM leads l WHERE phone = '905551110001'`);
  assert.deepStrictEqual(old, { assigned_user_id: consultantIds[0], notes: 1 });
  // Liste sayfalanır
  const list = await admin.get('/leads');
  assert.match(list.text, /<strong>5002<\/strong> aday/);
  assert.match(list.text, /Sayfa 1 \/ 101/);
});

test('toplu yeniden dağıtım: filtredeki adaylar seçilen kişilere eşit dağıtılır', async () => {
  const admin = await login('admin@a.test');
  const { rows: [b] } = await db.query(`SELECT id FROM import_batches WHERE name = 'Büyük Liste'`);
  const csrf = await csrfOf(admin, '/leads');
  await admin.post('/leads/redistribute').type('form')
    .send({ _csrf: csrf, batch: b.id, grade: '9', user_ids: [consultantIds[2]] }).expect(302);
  const { rows } = await db.query(
    `SELECT count(*) FILTER (WHERE assigned_user_id = $2)::int AS cem, count(*)::int AS total FROM leads WHERE import_batch_id = $1 AND grade = '9'`,
    [b.id, consultantIds[2]]);
  assert.strictEqual(rows[0].cem, rows[0].total);
  assert.strictEqual(rows[0].total, 1250);
  // Danışman bu işlemi yapamaz
  const ayse = await login('ayse@a.test');
  const c2 = await csrfOf(ayse, '/leads');
  assert.strictEqual((await ayse.post('/leads/redistribute').type('form').send({ _csrf: c2, user_ids: [consultantIds[0]] })).status, 403);
});

test('geçersiz dosya reddedilir', async () => {
  const admin = await login('admin@a.test');
  const r = await upload(admin, Buffer.from('merhaba'), 'x.pdf');
  assert.strictEqual(r.status, 422);
  assert.match(r.text, /Desteklenen dosya türleri/);
  const r2 = await upload(admin, Buffer.from('bozuk zip'), 'x.xlsx');
  assert.strictEqual(r2.status, 422);
});

test('Windows-1254 (Türkçe Excel) CSV doğru okunur', async () => {
  const text = 'Ad Soyad;Telefon\nŞükrü Çağlar;05321230000\n';
  const buf = Buffer.from([...text].map((ch) => ({ Ş: 0xde, ü: 0xfc, Ç: 0xc7, ğ: 0xf0 }[ch] ?? ch.charCodeAt(0))));
  const f = await im.parseFile(buf, 'a.csv');
  assert.strictEqual(f.rows[0][0], 'Şükrü Çağlar');
});
