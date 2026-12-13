const { test, before, after } = require('node:test');
const assert = require('node:assert');
const request = require('supertest');
const bcrypt = require('bcryptjs');
require('./_guard');
const db = require('../src/db');
const { createApp } = require('../src/app');
const { seed } = require('../scripts/seed');
const K = require('../src/kvkk');

let app, org, merkez, ids = {};
const csrfOf = async (agent, url) => (await agent.get(url)).text.match(/name="_csrf" value="([^"]+)"/)[1];
async function login(email) {
  const agent = request.agent(app);
  const csrf = await csrfOf(agent, '/login');
  await agent.post('/login').type('form').send({ _csrf: csrf, login: email, password: 'sifre1234' }).expect(302);
  return agent;
}

before(async () => {
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  org = await seed({ orgName: 'Roza', orgSlug: 'roza', adminName: 'Admin', adminEmail: 'admin@t.test', adminPassword: 'sifre1234' });
  merkez = (await db.query('SELECT id FROM branches WHERE organization_id = $1 ORDER BY id', [org])).rows[0].id;
  const h = await bcrypt.hash('sifre1234', 4);
  ids.ayse = (await db.query(
    `INSERT INTO users (organization_id, full_name, email, password_hash, role, branch_id) VALUES ($1,'Ayşe','ayse@t.test',$2,'consultant',$3) RETURNING id`,
    [org, h, merkez])).rows[0].id;
  app = createApp();
});
after(() => db.pool.end());

test('kaynaklar: yönetici ekler, adını değiştirir, pasife alır; pasif kaynak yeni kayıtta seçilemez ama eski kayıtta kalır', async () => {
  const admin = await login('admin@t.test');
  let csrf = await csrfOf(admin, '/admin/sources');
  await admin.post('/admin/sources').type('form').send({ _csrf: csrf, name: 'Google Reklam' }).expect(302);
  const { rows: [g] } = await db.query(`SELECT id, key FROM sources WHERE name = 'Google Reklam'`);
  const ayse = await login('ayse@t.test');
  assert.match((await ayse.get('/leads/new')).text, /Google Reklam/);
  let c = await csrfOf(ayse, '/leads/new');
  const r = await ayse.post('/leads').type('form').send({ _csrf: c, full_name: 'Ali Kaynak', phone: '05330000001', source: g.key, status: 'new' });
  const leadId = Number(r.headers.location.split('/').pop());

  await admin.post(`/admin/sources/${g.id}`).type('form').send({ _csrf: csrf, name: 'Google Ads' }).expect(302);
  await admin.post(`/admin/sources/${g.id}/toggle`).type('form').send({ _csrf: csrf }).expect(302);
  assert.doesNotMatch((await ayse.get('/leads/new')).text, /Google Ads/);
  c = await csrfOf(ayse, '/leads/new');
  const bad = await ayse.post('/leads').type('form').send({ _csrf: c, full_name: 'Veli', phone: '05330000002', source: g.key, status: 'new' });
  assert.strictEqual(bad.status, 422);
  // Eski kayıtta görünür ve düzenlenebilir
  assert.match((await ayse.get(`/leads/${leadId}`)).text, /Google Ads/);
  c = await csrfOf(ayse, `/leads/${leadId}/edit`);
  await ayse.post(`/leads/${leadId}/edit`).type('form').send({ _csrf: c, full_name: 'Ali Kaynak', phone: '05330000001', source: g.key }).expect(302);
  // Kaynak silinmez: silme yolu yok
  assert.strictEqual((await db.query('SELECT count(*)::int AS n FROM sources WHERE id = $1', [g.id])).rows[0].n, 1);
});

test('KVKK: aydınlatma kanalı zorunlu, izin değişikliği geçmişe yazılır, erişim kaydı tutulur', async () => {
  const ayse = await login('ayse@t.test');
  let c = await csrfOf(ayse, '/leads/new');
  const base = { _csrf: c, full_name: 'Zehra Kvkk', phone: '05330000010', source: 'phone', status: 'new', kvkk_informed: '1' };
  assert.strictEqual((await ayse.post('/leads').type('form').send(base)).status, 422);
  const r = await ayse.post('/leads').type('form').send({ ...base, kvkk_channel: 'face', marketing_consent: '1' });
  const leadId = Number(r.headers.location.split('/').pop());
  const { rows: [l] } = await db.query('SELECT kvkk_informed_at, kvkk_channel, marketing_consent, marketing_consent_at FROM leads WHERE id = $1', [leadId]);
  assert.ok(l.kvkk_informed_at && l.marketing_consent_at);
  assert.strictEqual(l.kvkk_channel, 'face');
  const page = await ayse.get(`/leads/${leadId}`);
  assert.match(page.text, /Aydınlatma: .* Yüz yüze/);
  assert.match(page.text, /özel nitelikli kişisel veri yazmayın/);
  // İzin geri alınır
  c = await csrfOf(ayse, `/leads/${leadId}/edit`);
  await ayse.post(`/leads/${leadId}/edit`).type('form').send({ _csrf: c, full_name: 'Zehra Kvkk', phone: '05330000010', source: 'phone', kvkk_informed: '1', kvkk_channel: 'face' }).expect(302);
  const { rows: notes } = await db.query(`SELECT note FROM interactions WHERE lead_id = $1 AND kind = 'system'`, [leadId]);
  assert.ok(notes.some((n) => /Ticari ileti izni geri alındı/.test(n.note)));
  const { rows: logs } = await db.query(`SELECT action FROM access_logs WHERE lead_id = $1 AND user_id = $2`, [leadId, ids.ayse]);
  assert.ok(logs.length >= 1 && logs.every((x) => x.action === 'view'));
  // Danışman dışa aktaramaz
  assert.strictEqual((await ayse.get(`/leads/${leadId}/kvkk-export`)).status, 403);
});

test('KVKK: yönetici dışa aktarır ve anonimleştirir; saklama süresi dolan adaylar anonimleşir', async () => {
  const { rows: [{ id: leadId }] } = await db.query(`SELECT id FROM leads WHERE full_name = 'Zehra Kvkk'`);
  const admin = await login('admin@t.test');
  const ex = await admin.get(`/leads/${leadId}/kvkk-export`);
  assert.strictEqual(ex.status, 200);
  const data = JSON.parse(ex.text);
  assert.strictEqual(data.lead.full_name, 'Zehra Kvkk');
  assert.ok(data.interactions.length >= 1);
  const csrf = await csrfOf(admin, `/leads/${leadId}`);
  await admin.post(`/leads/${leadId}/anonymize`).type('form').send({ _csrf: csrf }).expect(302); // onaysız olmaz
  assert.strictEqual((await db.query('SELECT anonymized_at FROM leads WHERE id = $1', [leadId])).rows[0].anonymized_at, null);
  await admin.post(`/leads/${leadId}/anonymize`).type('form').send({ _csrf: csrf, confirm: '1' }).expect(302);
  const { rows: [l] } = await db.query('SELECT full_name, phone, parent_name, anonymized_at, status FROM leads WHERE id = $1', [leadId]);
  assert.strictEqual(l.full_name, `Anonim aday #${leadId}`);
  assert.strictEqual(l.phone, `anon-${leadId}`);
  assert.ok(l.anonymized_at);
  const { rows: ints } = await db.query(`SELECT note FROM interactions WHERE lead_id = $1 AND kind = 'note'`, [leadId]);
  assert.ok(ints.every((i) => i.note === null || i.note === '[anonimleştirildi]'));
  // Aynı numara artık yeniden kaydedilebilir
  const ayse = await login('ayse@t.test');
  const c = await csrfOf(ayse, '/leads/new');
  await ayse.post('/leads').type('form').send({ _csrf: c, full_name: 'Yeni Zehra', phone: '05330000010', source: 'phone', status: 'new' }).expect(302);
  const page = await admin.get(`/leads/${leadId}`);
  assert.match(page.text, /Anonimleştirildi/);
  assert.match(page.text, /Anonimleştirme/);

  // Saklama süresi: 3 yıl önceki hareketsiz aday anonimleşir, kesin kayıt olan anonimleşmez
  const old = (await db.query(
    `INSERT INTO leads (organization_id, full_name, phone, source, status, assigned_user_id, created_by_user_id, branch_id, created_at, updated_at)
     VALUES ($1,'Eski Aday','905330000099','phone','negative',$2,$2,$3, now() - interval '3 years', now() - interval '3 years') RETURNING id`,
    [org, ids.ayse, merkez])).rows[0].id;
  const kept = (await db.query(
    `INSERT INTO leads (organization_id, full_name, phone, source, status, assigned_user_id, created_by_user_id, branch_id, created_at, updated_at)
     VALUES ($1,'Eski Öğrenci','905330000098','phone','enrolled',$2,$2,$3, now() - interval '3 years', now() - interval '3 years') RETURNING id`,
    [org, ids.ayse, merkez])).rows[0].id;
  assert.strictEqual(await K.anonymizeExpired(2), 1);
  const { rows } = await db.query('SELECT id, anonymized_at IS NOT NULL AS anon FROM leads WHERE id = ANY($1) ORDER BY id', [[old, kept]]);
  assert.deepStrictEqual(rows, [{ id: old, anon: true }, { id: kept, anon: false }]);
});
