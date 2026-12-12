const { test, before, after } = require('node:test');
const assert = require('node:assert');
const request = require('supertest');
const bcrypt = require('bcryptjs');
const db = require('../src/db');
const { createApp } = require('../src/app');
const { seed } = require('../scripts/seed');
const { normalizePhone } = require('../src/phone');

let app, orgA, orgB;

async function agentFor(login, password) {
  const agent = request.agent(app);
  const page = await agent.get('/login');
  const csrf = page.text.match(/name="_csrf" value="([^"]+)"/)[1];
  const res = await agent.post('/login').type('form').send({ _csrf: csrf, login, password });
  agent.loginStatus = res.status;
  return agent;
}
async function csrfOf(agent, url = '/leads/new') {
  const page = await agent.get(url);
  return page.text.match(/name="_csrf" value="([^"]+)"/)[1];
}
async function addUser(orgId, email, role = 'consultant', name = email) {
  const { rows } = await db.query(
    `INSERT INTO users (organization_id, full_name, email, password_hash, role) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
    [orgId, name, email, await bcrypt.hash('sifre1234', 4), role]
  );
  return rows[0].id;
}
async function createLead(agent, fields) {
  const csrf = await csrfOf(agent);
  return agent.post('/leads').type('form').send({ _csrf: csrf, source: 'phone', status: 'new', ...fields });
}

before(async () => {
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  orgA = await seed({ orgName: 'Roza', orgSlug: 'roza', adminName: 'Admin A', adminEmail: 'admin@a.test', adminPassword: 'sifre1234' });
  orgB = await seed({ orgName: 'Diğer', orgSlug: 'diger', adminName: 'Admin B', adminEmail: 'admin@b.test', adminPassword: 'sifre1234' });
  await addUser(orgA, 'ayse@a.test', 'consultant', 'Ayşe Danışman');
  await addUser(orgA, 'mehmet@a.test', 'consultant', 'Mehmet Danışman');
  app = createApp();
});
after(() => db.pool.end());

test('telefon normalizasyonu', () => {
  for (const v of ['0532 123 45 67', '+90 532 123 4567', '5321234567', '00905321234567', '(0532) 123-45-67']) {
    assert.strictEqual(normalizePhone(v), '905321234567', v);
  }
  assert.strictEqual(normalizePhone('123'), null);
  assert.strictEqual(normalizePhone(''), null);
});

test('yanlış şifre ile giriş yapılamaz, doğru şifre ile yapılır', async () => {
  assert.strictEqual((await agentFor('admin@a.test', 'yanlis')).loginStatus, 401);
  const a = await agentFor('admin@a.test', 'sifre1234');
  assert.strictEqual(a.loginStatus, 302);
  assert.match((await a.get('/leads')).text, /Tüm Adaylar/);
});

test('giriş yapmadan sayfalar açılmaz', async () => {
  const r = await request(app).get('/leads');
  assert.strictEqual(r.status, 302);
  assert.strictEqual(r.headers.location, '/login');
});

test('CSRF anahtarı olmadan form gönderilemez', async () => {
  const a = await agentFor('ayse@a.test', 'sifre1234');
  const r = await a.post('/leads').type('form').send({ full_name: 'X', phone: '05320000000', source: 'phone', status: 'new' });
  assert.strictEqual(r.status, 403);
});

test('aday kaydı, mükerrer telefon engeli ve uyarı metni', async () => {
  const ayse = await agentFor('ayse@a.test', 'sifre1234');
  const r1 = await createLead(ayse, { full_name: 'Ali Veli', phone: '0532 111 22 33', note: 'İlk arama', program_id: '' });
  assert.strictEqual(r1.status, 302);
  const leadUrl = r1.headers.location;

  // Aynı numara farklı yazımla, başka danışman tarafından
  const mehmet = await agentFor('mehmet@a.test', 'sifre1234');
  const r2 = await createLead(mehmet, { full_name: 'Ali V.', phone: '+90 (532) 111 2233' });
  assert.strictEqual(r2.status, 422);
  assert.match(r2.text, /Bu telefon numarası sistemde kayıtlıdır\. İlgili Danışman: Ayşe Danışman \| Son Görüşme: \d\d\.\d\d\.\d{4} \d\d:\d\d \| Durum: Yeni Kayıt/);
  const { rows } = await db.query(`SELECT count(*)::int AS n FROM leads WHERE phone = '905321112233'`);
  assert.strictEqual(rows[0].n, 1);

  // Anlık kontrol API'si
  const chk = await mehmet.get('/api/phone-check?phone=05321112233').set('Accept', 'application/json');
  assert.strictEqual(chk.body.exists, true);
  assert.strictEqual(chk.body.leadId, null); // başkasının kaydına link verilmez
  const chkOwn = await ayse.get('/api/phone-check?phone=05321112233').set('Accept', 'application/json');
  assert.ok(chkOwn.body.leadId);

  // Danışman başkasının kaydını göremez, yönetici görür
  assert.strictEqual((await mehmet.get(leadUrl)).status, 403);
  const admin = await agentFor('admin@a.test', 'sifre1234');
  assert.strictEqual((await admin.get(leadUrl)).status, 200);
});

test('zorunlu alanlar ve geçersiz telefon', async () => {
  const a = await agentFor('ayse@a.test', 'sifre1234');
  const r = await createLead(a, { full_name: '', phone: '12' });
  assert.strictEqual(r.status, 422);
  assert.match(r.text, /Ad soyad zorunludur/);
  assert.match(r.text, /Geçerli bir telefon girin/);
});

test('görüşme geçmişi: eklenir, sıralanır, adayın durumu güncellenir', async () => {
  const a = await agentFor('ayse@a.test', 'sifre1234');
  const r = await createLead(a, { full_name: 'Zeynep Kaya', phone: '05439998877', note: 'Bilgi istedi' });
  const url = r.headers.location;
  let csrf = await csrfOf(a, url);
  await a.post(`${url}/interactions`).type('form').send({ _csrf: csrf, status: 'appointment', note: 'Cuma 14:00 randevu', next_call_at: '2026-12-18T14:00' }).expect(302);
  csrf = await csrfOf(a, url);
  await a.post(`${url}/interactions`).type('form').send({ _csrf: csrf, status: 'enrolled', note: 'Kesin kayıt yaptı' }).expect(302);

  const page = await a.get(url);
  const i1 = page.text.indexOf('Kesin kayıt yaptı');
  const i2 = page.text.indexOf('Cuma 14:00 randevu');
  const i3 = page.text.indexOf('Bilgi istedi');
  assert.ok(i1 > 0 && i1 < i2 && i2 < i3, 'en yeni en üstte olmalı');
  assert.match(page.text, /Görüşme Geçmişi <span class="muted small">\(3\)/);
  assert.match(page.text, /18\.12\.2026 14:00/); // Türkiye saatiyle saklandı/gösterildi
  const id = url.split('/').pop();
  const { rows } = await db.query('SELECT status FROM leads WHERE id = $1', [id]);
  assert.strictEqual(rows[0].status, 'enrolled');

  csrf = await csrfOf(a, url);
  const bad = await a.post(`${url}/interactions`).type('form').send({ _csrf: csrf, status: 'enrolled', note: '' });
  assert.strictEqual(bad.status, 422);
});

test('danışman yönetim sayfalarına giremez', async () => {
  const a = await agentFor('ayse@a.test', 'sifre1234');
  assert.strictEqual((await a.get('/admin/users')).status, 403);
  assert.strictEqual((await a.get('/admin/programs')).status, 403);
});

test('yönetici kullanıcı ekler, pasife alır; pasif kullanıcı giriş yapamaz ve oturumu düşer', async () => {
  const admin = await agentFor('admin@a.test', 'sifre1234');
  let csrf = await csrfOf(admin, '/admin/users');
  await admin.post('/admin/users').type('form').send({ _csrf: csrf, full_name: 'Can Yeni', email: 'can@a.test', password: 'sifre1234', role: 'consultant' }).expect(302);
  const can = await agentFor('can@a.test', 'sifre1234');
  assert.strictEqual(can.loginStatus, 302);
  const leadRes = await createLead(can, { full_name: 'Can Aday', phone: '05051234567' });
  assert.strictEqual(leadRes.status, 302);

  const { rows } = await db.query(`SELECT id FROM users WHERE email = 'can@a.test'`);
  csrf = await csrfOf(admin, '/admin/users');
  await admin.post(`/admin/users/${rows[0].id}/status`).type('form').send({ _csrf: csrf, status: 'passive' }).expect(302);

  assert.strictEqual((await can.get('/leads')).status, 302); // açık oturum düştü
  assert.strictEqual((await agentFor('can@a.test', 'sifre1234')).loginStatus, 403);
  // Kullanıcı ve kayıtları silinmedi
  const left = await db.query(`SELECT u.status, count(l.id)::int AS n FROM users u LEFT JOIN leads l ON l.assigned_user_id = u.id WHERE u.id = $1 GROUP BY u.status`, [rows[0].id]);
  assert.deepStrictEqual(left.rows[0], { status: 'passive', n: 1 });

  // Şifre sıfırlama
  csrf = await csrfOf(admin, '/admin/users');
  await admin.post(`/admin/users/${rows[0].id}/status`).type('form').send({ _csrf: csrf, status: 'active' }).expect(302);
  csrf = await csrfOf(admin, '/admin/users');
  await admin.post(`/admin/users/${rows[0].id}/password`).type('form').send({ _csrf: csrf, password: 'yenisifre99' }).expect(302);
  assert.strictEqual((await agentFor('can@a.test', 'sifre1234')).loginStatus, 401);
  assert.strictEqual((await agentFor('can@a.test', 'yenisifre99')).loginStatus, 302);
});

test('yönetici kendini pasife alamaz', async () => {
  const admin = await agentFor('admin@a.test', 'sifre1234');
  const { rows } = await db.query(`SELECT id FROM users WHERE email = 'admin@a.test'`);
  const csrf = await csrfOf(admin, '/admin/users');
  await admin.post(`/admin/users/${rows[0].id}/status`).type('form').send({ _csrf: csrf, status: 'passive' });
  const r = await db.query('SELECT status FROM users WHERE id = $1', [rows[0].id]);
  assert.strictEqual(r.rows[0].status, 'active');
});

test('kurumlar birbirinin verisini görmez; aynı telefon farklı kurumda kaydedilebilir', async () => {
  const b = await agentFor('admin@b.test', 'sifre1234');
  const r = await createLead(b, { full_name: 'Başka Kurum Adayı', phone: '05321112233' });
  assert.strictEqual(r.status, 302);
  const list = await b.get('/leads');
  assert.doesNotMatch(list.text, /Ali Veli/);
  const { rows } = await db.query(`SELECT id FROM leads WHERE organization_id = $1 LIMIT 1`, [orgA]);
  assert.strictEqual((await b.get(`/leads/${rows[0].id}`)).status, 404);
  const users = await b.get('/admin/users');
  assert.doesNotMatch(users.text, /Ayşe Danışman/);
  assert.ok(orgB);
});

test('program yönetimi: pasif program yeni formda görünmez', async () => {
  const admin = await agentFor('admin@a.test', 'sifre1234');
  let csrf = await csrfOf(admin, '/admin/programs');
  await admin.post('/admin/programs').type('form').send({ _csrf: csrf, name: 'KPSS' }).expect(302);
  assert.match((await admin.get('/leads/new')).text, />KPSS</);
  const { rows } = await db.query(`SELECT id FROM programs WHERE name = 'KPSS' AND organization_id = $1`, [orgA]);
  csrf = await csrfOf(admin, '/admin/programs');
  await admin.post(`/admin/programs/${rows[0].id}/toggle`).type('form').send({ _csrf: csrf }).expect(302);
  assert.doesNotMatch((await admin.get('/leads/new')).text, />KPSS</);
});

test('düzenlemede telefon başka adayınkiyle çakışamaz; yönetici danışman değiştirebilir', async () => {
  const admin = await agentFor('admin@a.test', 'sifre1234');
  const { rows } = await db.query(`SELECT id, phone FROM leads WHERE full_name = 'Zeynep Kaya'`);
  const csrf = await csrfOf(admin, `/leads/${rows[0].id}/edit`);
  const r = await admin.post(`/leads/${rows[0].id}/edit`).type('form').send({ _csrf: csrf, full_name: 'Zeynep Kaya', phone: '0532 111 22 33', source: 'phone' });
  assert.strictEqual(r.status, 422);
  assert.match(r.text, /sistemde kayıtlıdır/);
  const { rows: m } = await db.query(`SELECT id FROM users WHERE email = 'mehmet@a.test'`);
  const csrf2 = await csrfOf(admin, `/leads/${rows[0].id}/edit`);
  await admin.post(`/leads/${rows[0].id}/edit`).type('form').send({ _csrf: csrf2, full_name: 'Zeynep Kaya', phone: '0543 999 88 77', source: 'referral', assigned_user_id: m[0].id }).expect(302);
  const after = await db.query('SELECT assigned_user_id, source FROM leads WHERE id = $1', [rows[0].id]);
  assert.deepStrictEqual(after.rows[0], { assigned_user_id: m[0].id, source: 'referral' });
});

test('öğrenci/veli bilgileri: YKS alanı ve program türü kaydedilir', async () => {
  const a = await agentFor('ayse@a.test', 'sifre1234');
  const { rows: p } = await db.query(`SELECT id, name FROM programs WHERE organization_id = $1 AND name IN ('YKS','LGS')`, [orgA]);
  const yks = p.find((x) => x.name === 'YKS').id;
  const lgs = p.find((x) => x.name === 'LGS').id;

  const r = await createLead(a, {
    full_name: 'Deniz Ak', parent_name: 'Hülya Ak', phone: '05350001122', grade: 'graduate',
    program_id: yks, yks_field: 'say', enroll_type: 'tyt_only', lessons: 'boşaltılmalı',
  });
  assert.strictEqual(r.status, 302);
  const page = await a.get(r.headers.location);
  for (const t of ['Hülya Ak', 'Mezun', 'Sayısal (SAY)', 'Sadece TYT']) assert.match(page.text, new RegExp(t.replace(/[()]/g, '\\$&')));
  const { rows } = await db.query(`SELECT parent_name, grade, yks_field, enroll_type, lessons FROM leads WHERE phone = '905350001122'`);
  assert.deepStrictEqual(rows[0], { parent_name: 'Hülya Ak', grade: 'graduate', yks_field: 'say', enroll_type: 'tyt_only', lessons: null });

  // YKS dışı programda "Sadece TYT" seçilemez
  const bad = await createLead(a, { full_name: 'Ece', phone: '05350001133', program_id: lgs, enroll_type: 'tyt_only' });
  assert.strictEqual(bad.status, 422);
  assert.match(bad.text, /yalnızca YKS programında/);

  // LGS + birebir: YKS alanı yok sayılır, dersler saklanır
  const ok = await createLead(a, { full_name: 'Efe', phone: '05350001144', grade: '8', program_id: lgs, yks_field: 'ea', enroll_type: 'private_lesson', lessons: 'Matematik' });
  assert.strictEqual(ok.status, 302);
  const { rows: r2 } = await db.query(`SELECT yks_field, lessons, grade FROM leads WHERE phone = '905350001144'`);
  assert.deepStrictEqual(r2[0], { yks_field: null, lessons: 'Matematik', grade: '8' });

  // Listede sınıf filtresi ve veli adıyla arama
  const list = await a.get('/leads?grade=graduate');
  assert.match(list.text, /Deniz Ak/);
  assert.doesNotMatch(list.text, /Efe</);
  assert.match((await a.get('/leads?q=Hülya')).text, /Deniz Ak/);
});
