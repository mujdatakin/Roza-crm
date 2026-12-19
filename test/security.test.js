const { test, before, after } = require('node:test');
const assert = require('node:assert');
const request = require('supertest');
const bcrypt = require('bcryptjs');
require('./_guard');
const db = require('../src/db');
const { createApp } = require('../src/app');
const { seed } = require('../scripts/seed');
const S = require('../src/security');

let app, org, merkez, kadikoy, ids = {};
const csrfOf = async (agent, url) => (await agent.get(url)).text.match(/name="_csrf" value="([^"]+)"/)[1];
async function tryLogin(email, password, agent = request.agent(app)) {
  const csrf = await csrfOf(agent, '/login');
  const r = await agent.post('/login').type('form').send({ _csrf: csrf, login: email, password });
  agent.res = r;
  return agent;
}

before(async () => {
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  org = await seed({ orgName: 'Roza', orgSlug: 'roza', adminName: 'Admin', adminEmail: 'admin@t.test', adminPassword: 'sifre1234' });
  merkez = (await db.query('SELECT id FROM branches WHERE organization_id = $1 ORDER BY id', [org])).rows[0].id;
  kadikoy = (await db.query(`INSERT INTO branches (organization_id, name) VALUES ($1, 'Kadıköy') RETURNING id`, [org])).rows[0].id;
  const h = await bcrypt.hash('sifre1234', 4);
  for (const [k, name, role, br] of [['ayse', 'Ayşe', 'consultant', merkez], ['burak', 'Burak', 'consultant', merkez], ['mudur', 'Kadıköy Müdürü', 'manager', kadikoy], ['kerem', 'Kerem', 'consultant', kadikoy]]) {
    ids[k] = (await db.query(
      `INSERT INTO users (organization_id, full_name, email, password_hash, role, branch_id) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
      [org, name, `${k}@t.test`, h, role, br])).rows[0].id;
  }
  app = createApp();
});
after(() => db.pool.end());

test('5 hatalı denemede hesap kilitlenir; yönetici kilidi açar', async () => {
  for (let i = 0; i < 5; i++) assert.strictEqual((await tryLogin('burak@t.test', 'yanlis')).res.status, 401);
  const locked = await tryLogin('burak@t.test', 'sifre1234');
  assert.strictEqual(locked.res.status, 429);
  assert.match(locked.res.text, /15 dakika kilitlendi/);
  const admin = await tryLogin('admin@t.test', 'sifre1234');
  assert.match((await admin.get('/admin/users')).text, /Kilitli/);
  const csrf = await csrfOf(admin, '/admin/users');
  await admin.post(`/admin/users/${ids.burak}/security-reset`).type('form').send({ _csrf: csrf }).expect(302);
  assert.strictEqual((await tryLogin('burak@t.test', 'sifre1234')).res.status, 302);
});

test('şifremi unuttum: tek kullanımlık, süreli bağlantı', async () => {
  const agent = request.agent(app);
  let csrf = await csrfOf(agent, '/forgot');
  // Kayıtsız e-posta için de aynı yanıt
  const r0 = await agent.post('/forgot').type('form').send({ _csrf: csrf, email: 'yok@t.test' });
  assert.match(r0.text, /kayıtlıysa şifre yenileme bağlantısı gönderildi/);
  const before = S.sentMail.length;
  csrf = await csrfOf(agent, '/forgot');
  await agent.post('/forgot').type('form').send({ _csrf: csrf, email: 'Ayse@t.test' }).expect(200);
  assert.strictEqual(S.sentMail.length, before + 1);
  const mail = S.sentMail[S.sentMail.length - 1];
  assert.strictEqual(mail.to, 'ayse@t.test');
  const path = mail.text.match(/(\/reset\/[A-Za-z0-9_-]+)/)[1];
  csrf = await csrfOf(agent, path);
  const short = await agent.post(path).type('form').send({ _csrf: csrf, password: 'kisa', password2: 'kisa' });
  assert.strictEqual(short.status, 422);
  await agent.post(path).type('form').send({ _csrf: csrf, password: 'yeniSifre99', password2: 'yeniSifre99' }).expect(302);
  assert.strictEqual((await tryLogin('ayse@t.test', 'yeniSifre99')).res.status, 302);
  // İkinci kullanım geçersiz
  assert.strictEqual((await agent.get(path)).status, 410);
  // Süresi dolan bağlantı
  csrf = await csrfOf(agent, '/forgot');
  await agent.post('/forgot').type('form').send({ _csrf: csrf, email: 'ayse@t.test' });
  const p2 = S.sentMail[S.sentMail.length - 1].text.match(/(\/reset\/[A-Za-z0-9_-]+)/)[1];
  await db.query(`UPDATE password_resets SET expires_at = now() - interval '1 minute' WHERE used_at IS NULL`);
  assert.strictEqual((await agent.get(p2)).status, 410);
});

test('iki adımlı doğrulama: kurulum, girişte kod, aynı kod tekrar kullanılamaz', async () => {
  const kerem = await tryLogin('kerem@t.test', 'sifre1234');
  const page = await kerem.get('/account/2fa');
  assert.match(page.text, /data:image\/png;base64/);
  const secret = page.text.match(/<code>([A-Z2-7 ]+)<\/code>/)[1].replace(/ /g, '');
  let csrf = await csrfOf(kerem, '/account/2fa');
  await kerem.post('/account/2fa').type('form').send({ _csrf: csrf, code: '000000' }).expect(302);
  assert.strictEqual((await db.query('SELECT totp_enabled FROM users WHERE id = $1', [ids.kerem])).rows[0].totp_enabled, false);
  // Kurulumda kullanılan adımın bir önceki adımında kod üret (kurulum kodu tekrar kullanılamasın diye farklı adım)
  await kerem.post('/account/2fa').type('form').send({ _csrf: csrf, code: S.totpCode(secret, Date.now() - 30000) }).expect(302);
  assert.strictEqual((await db.query('SELECT totp_enabled FROM users WHERE id = $1', [ids.kerem])).rows[0].totp_enabled, true);

  const a = await tryLogin('kerem@t.test', 'sifre1234');
  assert.strictEqual(a.res.headers.location, '/login/2fa');
  assert.strictEqual((await a.get('/leads')).status, 302); // kod girilmeden oturum yok
  csrf = await csrfOf(a, '/login/2fa');
  assert.strictEqual((await a.post('/login/2fa').type('form').send({ _csrf: csrf, code: '123456' })).status, 401);
  const code = S.totpCode(secret);
  await a.post('/login/2fa').type('form').send({ _csrf: csrf, code }).expect(302);
  assert.strictEqual((await a.get('/leads')).status, 200);
  // Aynı kod ikinci girişte geçmez
  const b = await tryLogin('kerem@t.test', 'sifre1234');
  csrf = await csrfOf(b, '/login/2fa');
  assert.strictEqual((await b.post('/login/2fa').type('form').send({ _csrf: csrf, code })).status, 401);
});

test('canlıda genel yönetici iki adımlı doğrulamayı kurmadan ilerleyemez', async () => {
  process.env.REQUIRE_ADMIN_2FA = '1';
  try {
    const admin = await tryLogin('admin@t.test', 'sifre1234');
    const r = await admin.get('/leads');
    assert.strictEqual(r.headers.location, '/account/2fa');
    assert.match((await admin.get('/account/2fa')).text, /zorunludur/);
  } finally {
    delete process.env.REQUIRE_ADMIN_2FA;
  }
});

test('pasife alırken adaylar seçilen kişiye devredilir, görevleri de geçer', async () => {
  const ayse = await tryLogin('ayse@t.test', 'yeniSifre99');
  const csrf0 = await csrfOf(ayse, '/leads/new');
  const r = await ayse.post('/leads').type('form').send({ _csrf: csrf0, full_name: 'Devir Aday', phone: '05329990001', source: 'phone', status: 'call_again', next_call_at: '2030-01-01T10:00' });
  const leadId = Number(r.headers.location.split('/').pop());
  const admin = await tryLogin('admin@t.test', 'sifre1234');
  const csrf = await csrfOf(admin, '/admin/users');
  await admin.post(`/admin/users/${ids.ayse}/status`).type('form').send({ _csrf: csrf, status: 'passive', transfer_to: ids.burak }).expect(302);
  const { rows: [l] } = await db.query('SELECT assigned_user_id FROM leads WHERE id = $1', [leadId]);
  assert.strictEqual(l.assigned_user_id, ids.burak);
  const { rows: t } = await db.query(`SELECT assigned_user_id FROM tasks WHERE lead_id = $1 AND status = 'pending'`, [leadId]);
  assert.deepStrictEqual(t, [{ assigned_user_id: ids.burak }]);
  const { rows: [n] } = await db.query(`SELECT note FROM interactions WHERE lead_id = $1 AND kind = 'system' ORDER BY id DESC LIMIT 1`, [leadId]);
  assert.match(n.note, /Ayşe pasife alındı, aday Burak danışmanına devredildi/);
});

test('mükerrer (veli telefonu): sahibine bildir görevi düşer; aynı velinin başka çocuğu kardeş kaydı olarak açılır', async () => {
  const kerem = await tryLogin('kerem@t.test', 'sifre1234');
  // kerem'de 2FA açık; doğrudan oturum için kodu atla: kilidi ve 2FA'yı sıfırla
  await db.query('UPDATE users SET totp_enabled = false WHERE id = $1', [ids.kerem]);
  const k = await tryLogin('kerem@t.test', 'sifre1234');
  const chk = await k.get('/api/phone-check?phone=05329990001').set('Accept', 'application/json');
  assert.strictEqual(chk.body.exists, true);
  assert.strictEqual(chk.body.leadId, null); // başkasının kaydını açamaz
  assert.ok(chk.body.notifyId);
  assert.strictEqual(chk.body.canSibling, true);
  assert.match(chk.body.message, /Öğrenci: Devir Aday/);
  const csrf = await csrfOf(k, '/leads/new');
  const n1 = await k.post(`/leads/${chk.body.notifyId}/notify-owner`).set('Accept', 'application/json').set('x-csrf-token', csrf);
  assert.match(n1.body.message, /sorumlusuna bildirildi/);
  const n2 = await k.post(`/leads/${chk.body.notifyId}/notify-owner`).set('Accept', 'application/json').set('x-csrf-token', csrf);
  assert.match(n2.body.message, /bugün zaten/);
  const { rows: tasks } = await db.query(`SELECT assigned_user_id, description FROM tasks WHERE lead_id = $1 AND description LIKE 'Kerem bildirdi%'`, [chk.body.notifyId]);
  assert.strictEqual(tasks.length, 1);
  assert.strictEqual(tasks[0].assigned_user_id, ids.burak);
  void kerem;

  // Kardeş işareti olmadan aynı veli numarasıyla kayıt açılamaz
  const d = await k.post('/leads').type('form').send({ _csrf: csrf, full_name: 'Kardeş', phone: '05329990001', source: 'phone', status: 'new' });
  assert.strictEqual(d.status, 422);
  // Aynı öğrenci kardeş olarak da açılamaz
  const same = await k.post('/leads').type('form').send({ _csrf: csrf, full_name: 'devir  aday', phone: '05329990001', source: 'phone', status: 'new', sibling: '1' });
  assert.strictEqual(same.status, 422);
  assert.match(same.text, /zaten kayıtlı/);
  // Danışman aynı velinin başka çocuğunu kardeş kaydı olarak açar (kayıt kendisine düşer)
  const kd = await k.post('/leads').type('form').send({ _csrf: csrf, full_name: 'Kerem Kardeş', phone: '05329990001', source: 'phone', status: 'new', sibling: '1' });
  assert.strictEqual(kd.status, 302);
  const { rows: [kk] } = await db.query(`SELECT assigned_user_id, sibling_of FROM leads WHERE full_name = 'Kerem Kardeş'`);
  assert.strictEqual(kk.assigned_user_id, ids.kerem);
  assert.strictEqual(kk.sibling_of, chk.body.notifyId);
  // Yönetici notla kardeş kaydı açar
  const admin = await tryLogin('admin@t.test', 'sifre1234');
  const ac = await csrfOf(admin, '/leads/new');
  const base = { _csrf: ac, full_name: 'Deniz Kardeş', phone: '0532 999 00 01', source: 'phone', status: 'new', branch_id: merkez };
  assert.strictEqual((await admin.post('/leads').type('form').send(base)).status, 422);
  const ok = await admin.post('/leads').type('form').send({ ...base, sibling: '1', sibling_reason: 'Aynı velinin ikinci çocuğu' });
  assert.strictEqual(ok.status, 302);
  const sibId = Number(ok.headers.location.split('/').pop());
  const show = await admin.get(`/leads/${sibId}`);
  assert.match(show.text, /Kardeş kaydı/);
  assert.match(show.text, /Aynı velinin ikinci çocuğu/);
  assert.match(show.text, /Kardeşleri<\/dt><dd>.*Devir Aday.*Kerem Kardeş/s);
  // Kardeş kaydı düzenlenirken kendi ailesi mükerrer sayılmaz
  const ec = await csrfOf(admin, `/leads/${sibId}`);
  await admin.post(`/leads/${sibId}/edit`).type('form').send({ _csrf: ec, full_name: 'Deniz Kardeş', phone: '05329990001', source: 'phone' }).expect(302);
});
