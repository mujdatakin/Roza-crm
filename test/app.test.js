const { test, before, after } = require('node:test');
const assert = require('node:assert');
const request = require('supertest');
const bcrypt = require('bcryptjs');
require('./_guard');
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
const branchOf = async (orgId, name = 'Merkez') =>
  (await db.query('SELECT id FROM branches WHERE organization_id = $1 AND name = $2', [orgId, name])).rows[0].id;
async function addUser(orgId, email, role = 'consultant', name = email, branch = 'Merkez') {
  const { rows } = await db.query(
    `INSERT INTO users (organization_id, full_name, email, password_hash, role, branch_id) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
    [orgId, name, email, await bcrypt.hash('sifre1234', 4), role, role === 'admin' ? null : await branchOf(orgId, branch)]
  );
  return rows[0].id;
}
// Kesin kayıt formunu doldur (varsayılan: 60.000 liste, 10.000 peşinat, 5 taksit)
async function enroll(agent, leadUrl, fields = {}) {
  const csrf = await csrfOf(agent, `${leadUrl}/enroll`);
  return agent.post(`${leadUrl}/enroll`).type('form').send({
    _csrf: csrf, term: '2026-2027', list_price: '60.000', discount_percent: '0', extra_discount: '', down_payment: '10.000',
    installment_count: '5', first_due_date: '2027-01-15', payment_method: 'note', ...fields,
  });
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
  assert.match(r2.text, /Bu veli telefonu sistemde kayıtlıdır\. Öğrenci: Ali Veli \| İlgili Danışman: Ayşe Danışman \(Merkez\) \| Son Görüşme: \d\d\.\d\d\.\d{4} \d\d:\d\d \| Durum: Yeni Kayıt/);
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
  assert.match(r.text, /Geçerli bir veli telefonu girin/);
});

test('görüşme geçmişi: eklenir, sıralanır, adayın durumu güncellenir', async () => {
  const a = await agentFor('ayse@a.test', 'sifre1234');
  const r = await createLead(a, { full_name: 'Zeynep Kaya', phone: '05439998877', note: 'Bilgi istedi' });
  const url = r.headers.location;
  let csrf = await csrfOf(a, url);
  await a.post(`${url}/interactions`).type('form').send({ _csrf: csrf, status: 'appointment', note: 'Cuma 14:00 randevu', next_call_at: '2026-12-18T14:00' }).expect(302);
  csrf = await csrfOf(a, url);
  const toEnroll = await a.post(`${url}/interactions`).type('form').send({ _csrf: csrf, status: 'enrolled', note: 'Kesin kayıt yaptı' });
  assert.strictEqual(toEnroll.headers.location, `${url}/enroll`); // kayıt bilgisi olmadan kesin kayıt olmaz
  assert.match((await a.get(`${url}/enroll`)).text, /Kesin kayıt yaptı<\/textarea>/); // not taşındı
  await enroll(a, url, { note: 'Kesin kayıt yaptı' }).then((r2) => assert.strictEqual(r2.status, 302));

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
  const noBranch = await admin.post('/admin/users').type('form').send({ _csrf: csrf, full_name: 'Can Yeni', email: 'can@a.test', password: 'sifre1234', role: 'consultant' });
  assert.strictEqual(noBranch.status, 422);
  csrf = await csrfOf(admin, '/admin/users');
  await admin.post('/admin/users').type('form').send({ _csrf: csrf, full_name: 'Can Yeni', email: 'can@a.test', password: 'sifre1234', role: 'consultant', branch_id: await branchOf(orgA) }).expect(302);
  const can = await agentFor('can@a.test', 'sifre1234');
  assert.strictEqual(can.loginStatus, 302);
  const leadRes = await createLead(can, { full_name: 'Can Aday', phone: '05051234567' });
  assert.strictEqual(leadRes.status, 302);

  const { rows } = await db.query(`SELECT id FROM users WHERE email = 'can@a.test'`);
  csrf = await csrfOf(admin, '/admin/users');
  // Üzerinde aday varken devir seçilmeden pasife alınamaz
  await admin.post(`/admin/users/${rows[0].id}/status`).type('form').send({ _csrf: csrf, status: 'passive' }).expect(302);
  assert.strictEqual((await db.query('SELECT status FROM users WHERE id = $1', [rows[0].id])).rows[0].status, 'active');
  assert.match((await admin.get('/admin/users')).text, /Devret: 1 aday/);
  csrf = await csrfOf(admin, '/admin/users');
  await admin.post(`/admin/users/${rows[0].id}/status`).type('form').send({ _csrf: csrf, status: 'passive', transfer_to: 'pool' }).expect(302);

  assert.strictEqual((await can.get('/leads')).status, 302); // açık oturum düştü
  assert.strictEqual((await agentFor('can@a.test', 'sifre1234')).loginStatus, 403);
  // Kullanıcı silinmedi; adayı havuza geçti ve devir geçmişe yazıldı
  assert.strictEqual((await db.query('SELECT status FROM users WHERE id = $1', [rows[0].id])).rows[0].status, 'passive');
  const { rows: [moved] } = await db.query(
    `SELECT l.assigned_user_id, (SELECT note FROM interactions i WHERE i.lead_id = l.id AND kind = 'system' ORDER BY id DESC LIMIT 1) AS note
       FROM leads l WHERE l.phone = '905051234567'`);
  assert.strictEqual(moved.assigned_user_id, null);
  assert.match(moved.note, /Devir: Can Yeni pasife alındı, aday şube havuzuna alındı/);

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
  const r = await createLead(b, { full_name: 'Başka Kurum Adayı', phone: '05321112233', branch_id: await branchOf(orgB) });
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
  await admin.post(`/leads/${rows[0].id}/edit`).type('form').send({ _csrf: csrf2, full_name: 'Zeynep Kaya', phone: '0543 999 88 77', source: 'referral' }).expect(302);
  const csrf3 = await csrfOf(admin, `/leads/${rows[0].id}`);
  const ar = await admin.post('/leads/assign').type('form').send({ _csrf: csrf3, mode: 'selected', ids: rows[0].id, target: m[0].id, return_to: `/leads/${rows[0].id}` });
  assert.strictEqual(ar.headers.location, `/leads/${rows[0].id}`);
  assert.match((await admin.get(`/leads/${rows[0].id}`)).text, /Danışman ataması: Mehmet Danışman/);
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

// ---- Şubeler ve şube müdürü ----
test('şube müdürü: kendi şubesini görür, havuzu ve serbest dağıtımı yönetir', async () => {
  // İkinci şube + müdürler + danışmanlar
  await db.query(`INSERT INTO branches (organization_id, name) VALUES ($1, 'Kadıköy')`, [orgA]);
  const merkez = await branchOf(orgA);
  const kadikoy = await branchOf(orgA, 'Kadıköy');
  await addUser(orgA, 'mudur@a.test', 'manager', 'Merkez Müdürü');
  await addUser(orgA, 'kmudur@a.test', 'manager', 'Kadıköy Müdürü', 'Kadıköy');
  const k1 = await addUser(orgA, 'k1@a.test', 'consultant', 'Kadıköy Danışman 1', 'Kadıköy');
  const k2 = await addUser(orgA, 'k2@a.test', 'consultant', 'Kadıköy Danışman 2', 'Kadıköy');
  const admin = await agentFor('admin@a.test', 'sifre1234');

  // Yönetici Kadıköy havuzuna 10 aday koyar (yeni aday formu + havuza alma)
  const ids = [];
  for (let i = 0; i < 10; i++) {
    const r = await createLead(admin, { full_name: `Havuz ${i}`, phone: `0533 000 00 ${String(i).padStart(2, '0')}`, branch_id: kadikoy });
    ids.push(Number(r.headers.location.split('/').pop()));
  }
  let csrf = await csrfOf(admin, '/leads');
  await admin.post('/leads/assign').type('form').send({ _csrf: csrf, mode: 'selected', ids, target: 'pool', target_branch: kadikoy }).expect(302);
  let { rows } = await db.query('SELECT count(*)::int AS n FROM leads WHERE id = ANY($1) AND assigned_user_id IS NULL AND branch_id = $2', [ids, kadikoy]);
  assert.strictEqual(rows[0].n, 10);

  // Kadıköy müdürü havuzu görür; Merkez müdürü görmez; danışman havuzu görmez
  const km = await agentFor('kmudur@a.test', 'sifre1234');
  const mm = await agentFor('mudur@a.test', 'sifre1234');
  const k1a = await agentFor('k1@a.test', 'sifre1234');
  assert.match((await km.get('/leads?consultant=none')).text, /<strong>10<\/strong> aday/);
  assert.doesNotMatch((await mm.get('/leads')).text, /Havuz 0/);
  assert.strictEqual((await mm.get(`/leads/${ids[0]}`)).status, 403);
  assert.strictEqual((await k1a.get(`/leads/${ids[0]}`)).status, 403);
  assert.match((await mm.get('/leads')).text, /Ali Veli/); // Merkez adayları görünür

  // Müdür adet girerek dağıtır: k1'e 3, k2'ye 5 (2 aday havuzda kalır)
  csrf = await csrfOf(km, '/leads');
  await km.post('/leads/assign').type('form')
    .send({ _csrf: csrf, mode: 'counts', consultant: 'none', [`count_${k1}`]: '3', [`count_${k2}`]: '5' }).expect(302);
  ({ rows } = await db.query(
    `SELECT count(*) FILTER (WHERE assigned_user_id = $2)::int AS a, count(*) FILTER (WHERE assigned_user_id = $3)::int AS b,
            count(*) FILTER (WHERE assigned_user_id IS NULL)::int AS pool FROM leads WHERE id = ANY($1)`, [ids, k1, k2]));
  assert.deepStrictEqual(rows[0], { a: 3, b: 5, pool: 2 });
  assert.match((await k1a.get('/leads')).text, /<strong>3<\/strong> aday/);

  // Müdür tek tek seçip atar
  const { rows: rest } = await db.query('SELECT id FROM leads WHERE id = ANY($1) AND assigned_user_id IS NULL', [ids]);
  csrf = await csrfOf(km, '/leads');
  await km.post('/leads/assign').type('form').send({ _csrf: csrf, mode: 'selected', ids: rest.map((r) => r.id), target: k1 }).expect(302);
  ({ rows } = await db.query('SELECT count(*)::int AS n FROM leads WHERE assigned_user_id = $1', [k1]));
  assert.strictEqual(rows[0].n, 5);

  // Müdür başka şubenin kişisine veya adayına atama yapamaz
  const { rows: [merkezUser] } = await db.query(`SELECT id FROM users WHERE email = 'ayse@a.test'`);
  csrf = await csrfOf(km, '/leads');
  await km.post('/leads/assign').type('form').send({ _csrf: csrf, mode: 'selected', ids: ids[0], target: merkezUser.id });
  ({ rows } = await db.query('SELECT assigned_user_id FROM leads WHERE id = $1', [ids[0]]));
  assert.notStrictEqual(rows[0].assigned_user_id, merkezUser.id);
  const { rows: [ali] } = await db.query(`SELECT id, assigned_user_id FROM leads WHERE full_name = 'Ali Veli'`);
  await km.post('/leads/assign').type('form').send({ _csrf: csrf, mode: 'selected', ids: ali.id, target: k1 });
  ({ rows } = await db.query('SELECT assigned_user_id, branch_id FROM leads WHERE id = $1', [ali.id]));
  assert.deepStrictEqual(rows[0], { assigned_user_id: ali.assigned_user_id, branch_id: merkez });

  // Danışman dağıtım yapamaz
  const c = await csrfOf(k1a, '/leads');
  assert.strictEqual((await k1a.post('/leads/assign').type('form').send({ _csrf: c, mode: 'selected', ids: ids[0], target: k2 })).status, 403);

  // Mükerrer uyarısı şube adını gösterir
  const dup = await mm.get('/api/phone-check?phone=05330000000').set('Accept', 'application/json');
  assert.match(dup.body.message, /\(Kadıköy\)/);
  assert.strictEqual(dup.body.leadId, null);

  // Müdür yönetim sayfalarına giremez, toplu yüklemeye girebilir
  assert.strictEqual((await km.get('/admin/users')).status, 403);
  assert.strictEqual((await km.get('/imports')).status, 200);
});

test('yönetici kişinin şubesini değiştirince adayları da taşınır', async () => {
  const admin = await agentFor('admin@a.test', 'sifre1234');
  const kadikoy = await branchOf(orgA, 'Kadıköy');
  const { rows: [m] } = await db.query(`SELECT id FROM users WHERE email = 'mehmet@a.test'`);
  const csrf = await csrfOf(admin, '/admin/users');
  await admin.post(`/admin/users/${m.id}/role`).type('form').send({ _csrf: csrf, role: 'consultant', branch_id: kadikoy }).expect(302);
  const { rows } = await db.query('SELECT DISTINCT branch_id FROM leads WHERE assigned_user_id = $1', [m.id]);
  assert.deepStrictEqual(rows, [{ branch_id: kadikoy }]);
});

// ---- Haber akışı ----
const { maskName } = require('../src/feed');

test('haber akışı: soyadı maskeleme', () => {
  assert.strictEqual(maskName('Ayşe Nur yılmaz'), 'Ayşe Nur Y.');
  assert.strictEqual(maskName('İpek ışık'), 'İpek I.');
  assert.strictEqual(maskName('Tek'), 'Tek');
});

test('haber akışı: kesin kayıt otomatik düşer, telefon ve soyadı görünmez, bir kez yazılır', async () => {
  const k1 = await agentFor('k1@a.test', 'sifre1234');
  const { rows: [lead] } = await db.query(`SELECT id FROM leads WHERE assigned_user_id = (SELECT id FROM users WHERE email = 'k1@a.test') ORDER BY id LIMIT 1`);
  await db.query(`UPDATE leads SET full_name = 'Elif Sena Korkmaz', program_id = (SELECT id FROM programs WHERE name = 'YKS' AND organization_id = $2), enroll_type = 'yks_full' WHERE id = $1`, [lead.id, orgA]);
  await enroll(k1, `/leads/${lead.id}`, { program_id: '', enroll_type: '' }).then((r2) => assert.strictEqual(r2.status, 302));
  // Kayıt bilgisi varken tekrar "kesin kayıt" görüşmesi normal görüşme olarak eklenir, akışa ikinci kez düşmez
  const csrf2 = await csrfOf(k1, `/leads/${lead.id}`);
  const again = await k1.post(`/leads/${lead.id}/interactions`).type('form').send({ _csrf: csrf2, status: 'enrolled', note: 'Sözleşme imzalandı' });
  assert.strictEqual(again.headers.location, `/leads/${lead.id}`);
  const { rows } = await db.query(`SELECT body, branch_id FROM posts WHERE lead_id = $1`, [lead.id]);
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].body, 'Kadıköy şubesi: Elif Sena K. YKS · YKS Programı (TYT + AYT) programına kesin kayıt oldu (Danışman: Kadıköy Danışman 1).');
  assert.strictEqual(rows[0].branch_id, null);
  // Başka şubenin danışmanı da görür; telefon/soyad yok
  const ayse = await agentFor('ayse@a.test', 'sifre1234');
  const feed = await ayse.get('/feed');
  assert.match(feed.text, /Elif Sena K\./);
  assert.doesNotMatch(feed.text, /Korkmaz/);
  // Sıralamada Kadıköy bu hafta 1
  assert.match(feed.text, /🥇<\/td>\s*<td>Kadıköy<\/td><td>2<\/td><td><strong>2<\/strong>/); // Zeynep (danışmanıyla Kadıköy'e taşındı) + Elif
  // Yeni aday formunda doğrudan kesin kayıt da düşer
  const r = await createLead(ayse, { full_name: 'Doğrudan Kayıt', phone: '05360000001', status: 'enrolled' });
  assert.match(r.headers.location, /\/enroll$/);
  const id = Number(r.headers.location.split('/')[2]);
  assert.strictEqual((await db.query('SELECT status FROM leads WHERE id = $1', [id])).rows[0].status, 'new');
  assert.strictEqual((await enroll(ayse, `/leads/${id}`)).status, 302);
  assert.strictEqual((await db.query('SELECT count(*)::int AS n FROM posts WHERE lead_id = $1', [id])).rows[0].n, 1);
});

test('haber akışı: duyurular, şube hedefi, sabitleme, okunmamış sayacı ve yetkiler', async () => {
  const admin = await agentFor('admin@a.test', 'sifre1234');
  const kadikoy = await branchOf(orgA, 'Kadıköy');
  const ayse = await agentFor('ayse@a.test', 'sifre1234');      // Merkez danışmanı
  const k2 = await agentFor('k2@a.test', 'sifre1234');          // Kadıköy danışmanı
  await ayse.get('/feed'); await k2.get('/feed');               // okundu say

  let csrf = await csrfOf(admin, '/feed');
  await admin.post('/feed').type('form').send({ _csrf: csrf, title: '2027 Fiyat Listesi', body: 'YKS: 60.000 TL\nLGS: 45.000 TL', tag: 'price', pinned: '1' }).expect(302);
  csrf = await csrfOf(admin, '/feed');
  await admin.post('/feed').type('form').send({ _csrf: csrf, body: 'Kadıköy için özel kampanya', tag: 'campaign', branch_id: kadikoy }).expect(302);

  // Okunmamış rozet
  assert.match((await ayse.get('/leads')).text, /Haber Akışı <span class="dot">1<\/span>/);
  assert.match((await k2.get('/leads')).text, /Haber Akışı <span class="dot">2<\/span>/);
  const af = await ayse.get('/feed');
  assert.match(af.text, /2027 Fiyat Listesi/);
  assert.doesNotMatch(af.text, /Kadıköy için özel kampanya/);
  assert.match(af.text, /📌 Sabit/);
  assert.doesNotMatch((await ayse.get('/leads')).text, /class="dot"/);  // görüldü

  // Sabit duyuru en üstte (kayıt duyurularından önce)
  const i1 = af.text.indexOf('2027 Fiyat Listesi'), i2 = af.text.indexOf('Kesin kayıt</span>');
  assert.ok(i1 > 0 && i1 < i2);

  // Danışman yazamaz; müdür sadece kendi şubesine yazar ve sabitleyemez
  csrf = await csrfOf(ayse, '/feed');
  assert.strictEqual((await ayse.post('/feed').type('form').send({ _csrf: csrf, body: 'x' })).status, 403); // duyuru yazamaz
  const km = await agentFor('kmudur@a.test', 'sifre1234');
  csrf = await csrfOf(km, '/feed');
  await km.post('/feed').type('form').send({ _csrf: csrf, body: 'Kadıköy toplantı Cuma 17:00', branch_id: '', pinned: '1' }).expect(302);
  const { rows: [mp] } = await db.query(`SELECT id, branch_id, pinned FROM posts WHERE body LIKE 'Kadıköy toplantı%'`);
  assert.deepStrictEqual({ b: mp.branch_id, p: mp.pinned }, { b: kadikoy, p: false });
  assert.doesNotMatch((await ayse.get('/feed')).text, /Kadıköy toplantı/);

  // Müdür yöneticinin duyurusunu kaldıramaz; kendi duyurusunu kaldırabilir
  const { rows: [ap] } = await db.query(`SELECT id FROM posts WHERE title = '2027 Fiyat Listesi'`);
  csrf = await csrfOf(km, '/feed');
  assert.strictEqual((await km.post(`/feed/${ap.id}/hide`).type('form').send({ _csrf: csrf })).status, 403);
  await km.post(`/feed/${mp.id}/hide`).type('form').send({ _csrf: csrf }).expect(302);
  assert.doesNotMatch((await k2.get('/feed')).text, /Kadıköy toplantı/);
  assert.ok((await db.query('SELECT deleted_at FROM posts WHERE id = $1', [mp.id])).rows[0].deleted_at);
});

test('haber akışı: girişte akış açılır; düz mesaj (başlıksız, etiketsiz) gönderilir ve rozet sayar', async () => {
  const page = await request(app).get('/login');
  const csrf0 = page.text.match(/name="_csrf" value="([^"]+)"/)[1];
  const agent = request.agent(app);
  const p2 = await agent.get('/login');
  const c = p2.text.match(/name="_csrf" value="([^"]+)"/)[1];
  const r = await agent.post('/login').type('form').send({ _csrf: c, login: 'admin@a.test', password: 'sifre1234' });
  assert.strictEqual(r.headers.location, '/feed');
  assert.ok(csrf0);

  const ayse = await agentFor('ayse@a.test', 'sifre1234');
  await ayse.get('/feed');
  const csrf = await csrfOf(agent, '/feed');
  await agent.post('/feed').type('form').send({ _csrf: csrf, kind: 'message', body: 'Tebrikler arkadaşlar! Bugün sizden kayıt bekliyorum', title: 'yok sayılır', tag: 'price', pinned: '1' }).expect(302);
  const { rows: [m] } = await db.query(`SELECT kind, title, tag, pinned, branch_id FROM posts WHERE body LIKE 'Tebrikler arkadaşlar!%'`);
  assert.deepStrictEqual(m, { kind: 'message', title: null, tag: null, pinned: false, branch_id: null });
  assert.match((await ayse.get('/leads')).text, /Haber Akışı <span class="dot">1<\/span>/);
  const f = await ayse.get('/feed?kind=message');
  assert.match(f.text, /Tebrikler arkadaşlar!/);
  assert.doesNotMatch(f.text, /2027 Fiyat Listesi/);
});

test('danışman akışa düz mesaj yazar; yönetici yetkisini kapatabilir', async () => {
  const k2 = await agentFor('k2@a.test', 'sifre1234');
  let csrf = await csrfOf(k2, '/feed');
  assert.match((await k2.get('/feed')).text, /form method="post" action="\/feed" class="quick"/);
  await k2.post('/feed').type('form').send({ _csrf: csrf, kind: 'message', body: 'Tebrikler Elif hocam!', branch_id: '' }).expect(302);
  csrf = await csrfOf(k2, '/feed');
  await k2.post('/feed').type('form').send({ _csrf: csrf, kind: 'message', body: 'Kadıköy ekibi çay molası', branch_id: 'own' }).expect(302);
  const { rows } = await db.query(`SELECT body, branch_id, kind FROM posts WHERE author_id = (SELECT id FROM users WHERE email = 'k2@a.test') ORDER BY id`);
  const kadikoy = await branchOf(orgA, 'Kadıköy');
  assert.deepStrictEqual(rows, [
    { body: 'Tebrikler Elif hocam!', branch_id: null, kind: 'message' },
    { body: 'Kadıköy ekibi çay molası', branch_id: kadikoy, kind: 'message' },
  ]);
  // Danışman duyuru (başlık/etiket) yazamaz
  csrf = await csrfOf(k2, '/feed');
  assert.strictEqual((await k2.post('/feed').type('form').send({ _csrf: csrf, title: 'x', body: 'y', tag: 'price' })).status, 403);
  // Kendi mesajını kaldırabilir, başkasınınkini kaldıramaz
  const { rows: [own] } = await db.query(`SELECT id FROM posts WHERE body = 'Kadıköy ekibi çay molası'`);
  const { rows: [other] } = await db.query(`SELECT id FROM posts WHERE body LIKE 'Tebrikler arkadaşlar!%'`);
  assert.strictEqual((await k2.post(`/feed/${other.id}/hide`).type('form').send({ _csrf: csrf })).status, 403);
  await k2.post(`/feed/${own.id}/hide`).type('form').send({ _csrf: csrf }).expect(302);

  // Yönetici yetkiyi kapatır
  const admin = await agentFor('admin@a.test', 'sifre1234');
  const { rows: [u] } = await db.query(`SELECT id FROM users WHERE email = 'k2@a.test'`);
  const ac = await csrfOf(admin, '/admin/users');
  await admin.post(`/admin/users/${u.id}/feed`).type('form').send({ _csrf: ac, can_post_feed: '0' }).expect(302);
  assert.doesNotMatch((await k2.get('/feed')).text, /class="quick"/);
  csrf = await csrfOf(k2, '/feed');
  assert.strictEqual((await k2.post('/feed').type('form').send({ _csrf: csrf, kind: 'message', body: 'z' })).status, 403);
});

test('aday formu: veli telefonu zorunlu, öğrenci telefonu isteğe bağlı', async () => {
  const a = await agentFor('ayse@a.test', 'sifre1234');
  const form = await a.get('/leads/new');
  assert.match(form.text, /Veli Cep Telefonu \*<input name="phone"[^>]*required/);
  assert.match(form.text, /Öğrenci Cep Telefonu<input name="student_phone"/);
  const none = await createLead(a, { full_name: 'Telsiz Öğrenci', phone: '', student_phone: '0532 700 00 01' });
  assert.strictEqual(none.status, 422);
  assert.match(none.text, /Veli cep telefonu zorunludur/);
  const bad = await createLead(a, { full_name: 'Telsiz Öğrenci', phone: '0532 700 00 02', student_phone: '123' });
  assert.strictEqual(bad.status, 422);
  assert.match(bad.text, /Geçerli bir öğrenci telefonu girin/);
  const ok = await createLead(a, { full_name: 'Telli Öğrenci', phone: '0532 700 00 02', student_phone: '0542 700 00 02' });
  assert.strictEqual(ok.status, 302);
  const { rows: [l] } = await db.query(`SELECT phone, student_phone FROM leads WHERE full_name = 'Telli Öğrenci'`);
  assert.deepStrictEqual(l, { phone: '905327000002', student_phone: '905427000002' });
  assert.strictEqual((await createLead(a, { full_name: 'Sadece Veli', phone: '0532 700 00 03' })).status, 302);
  // Öğrenci telefonuyla da aranabilir
  assert.match((await a.get('/leads?q=0542 700 00 02')).text, /Telli Öğrenci/);
  const show = await a.get(ok.headers.location);
  assert.match(show.text, /Veli telefonu<\/dt><dd><a href="tel:\+905327000002">/);
  assert.match(show.text, /Öğrenci telefonu<\/dt><dd><a href="tel:\+905427000002">/);
});

test('program türleri; LGS/YKS sınıfa göre; yabancı dilde hazırlanılan dil', async () => {
  const { rows: progs } = await db.query('SELECT id, name FROM programs WHERE organization_id = $1 AND active ORDER BY id', [orgA]);
  assert.deepStrictEqual(progs.map((p) => p.name).sort(), ['LGS', 'Okul Sınavlarına Hazırlık', 'Yabancı Dil Sınavı', 'YKS'].sort());
  const id = Object.fromEntries(progs.map((p) => [p.name, p.id]));
  const a = await agentFor('ayse@a.test', 'sifre1234');
  const form = (await a.get('/leads/new')).text;
  assert.match(form, /data-kind="lang"[^>]*>Yabancı Dil Sınavı/);
  assert.match(form, /name="exam_language"/);
  let n = 0;
  const tryLead = (grade, program, extra = {}) => createLead(a, { full_name: `Sınıf Deneme ${++n}`, phone: `0532 710 00 ${String(n).padStart(2, '0')}`, grade, program_id: id[program], ...extra });
  for (const g of ['1', '5', '7', '9', '10', '11', 'graduate']) {
    const r = await tryLead(g, 'LGS');
    assert.strictEqual(r.status, 422, `LGS ${g}`);
    assert.match(r.text, /LGS yalnızca 8\. sınıf/);
  }
  for (const g of ['1', '7', '8', '9', '10']) {
    const r = await tryLead(g, 'YKS');
    assert.strictEqual(r.status, 422, `YKS ${g}`);
    assert.match(r.text, /YKS yalnızca 11, 12\. sınıf ve mezun/);
  }
  assert.strictEqual((await tryLead('8', 'LGS')).status, 302);
  for (const g of ['11', '12', 'graduate']) assert.strictEqual((await tryLead(g, 'YKS')).status, 302, `YKS ${g}`);
  assert.strictEqual((await tryLead('6', 'Okul Sınavlarına Hazırlık')).status, 302);
  // Yabancı dil: dil seçimi zorunlu, kaydedilir, sayfada görünür
  const noLang = await tryLead('10', 'Yabancı Dil Sınavı');
  assert.strictEqual(noLang.status, 422);
  assert.match(noLang.text, /Hazırlandığı dili seçin/);
  const withLang = await tryLead('10', 'Yabancı Dil Sınavı', { exam_language: 'de' });
  assert.strictEqual(withLang.status, 302);
  assert.match((await a.get(withLang.headers.location)).text, /Yabancı Dil Sınavı · Almanca/);
  // Dil yalnızca yabancı dil programında saklanır
  await tryLead('6', 'Okul Sınavlarına Hazırlık', { exam_language: 'en' });
  const { rows: [x] } = await db.query(`SELECT exam_language FROM leads WHERE full_name = $1`, [`Sınıf Deneme ${n}`]);
  assert.strictEqual(x.exam_language, null);
});

test('eski program listesi bir kez yeni türlere çevrilir', async () => {
  const { rows: [o] } = await db.query(`INSERT INTO organizations (name, slug) VALUES ('Eski', 'eski') RETURNING id`);
  for (const p of ['YKS', 'LGS', 'Dil Kursu', 'Mesleki Eğitim']) await db.query('INSERT INTO programs (organization_id, name) VALUES ($1,$2)', [o.id, p]);
  await db.migrate();
  const list = async () => (await db.query('SELECT name, active FROM programs WHERE organization_id = $1', [o.id])).rows.sort((p, q) => p.name.localeCompare(q.name, 'en'));
  assert.deepStrictEqual(await list(), [
    { name: 'LGS', active: true }, { name: 'Mesleki Eğitim', active: false }, { name: 'Okul Sınavlarına Hazırlık', active: true },
    { name: 'Yabancı Dil Sınavı', active: true }, { name: 'YKS', active: true },
  ].sort((p, q) => p.name.localeCompare(q.name, 'en')));
  // Yönetici sonradan değiştirirse tekrar ezilmez
  await db.query(`UPDATE programs SET active = true WHERE organization_id = $1 AND name = 'Mesleki Eğitim'`, [o.id]);
  await db.migrate();
  assert.ok((await list()).find((p) => p.name === 'Mesleki Eğitim').active);
});
