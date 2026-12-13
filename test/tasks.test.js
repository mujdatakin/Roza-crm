const { test, before, after } = require('node:test');
const assert = require('node:assert');
const request = require('supertest');
const bcrypt = require('bcryptjs');
require('./_guard');
const db = require('../src/db');
const { createApp } = require('../src/app');
const { seed } = require('../scripts/seed');

let app, org, merkez, kadikoy, ids = {};
async function login(email) {
  const agent = request.agent(app);
  const page = await agent.get('/login');
  const csrf = page.text.match(/name="_csrf" value="([^"]+)"/)[1];
  await agent.post('/login').type('form').send({ _csrf: csrf, login: email, password: 'sifre1234' }).expect(302);
  return agent;
}
const csrfOf = async (agent, url) => (await agent.get(url)).text.match(/name="_csrf" value="([^"]+)"/)[1];
// Türkiye saatiyle "YYYY-MM-DDTHH:MM", şimdiden dakika kadar ileri/geri
const localIn = (minutes) => new Date(Date.now() + minutes * 60000 + 3 * 3600000).toISOString().slice(0, 16);

before(async () => {
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  org = await seed({ orgName: 'Roza', orgSlug: 'roza', adminName: 'Admin', adminEmail: 'admin@t.test', adminPassword: 'sifre1234' });
  merkez = (await db.query('SELECT id FROM branches WHERE organization_id = $1', [org])).rows[0].id;
  kadikoy = (await db.query(`INSERT INTO branches (organization_id, name) VALUES ($1, 'Kadıköy') RETURNING id`, [org])).rows[0].id;
  const h = await bcrypt.hash('sifre1234', 4);
  for (const [k, name, role, br] of [['ayse', 'Ayşe', 'consultant', merkez], ['burak', 'Burak', 'consultant', merkez], ['mudur', 'Merkez Müdürü', 'manager', merkez], ['kerem', 'Kerem', 'consultant', kadikoy]]) {
    ids[k] = (await db.query(
      `INSERT INTO users (organization_id, full_name, email, password_hash, role, branch_id) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
      [org, name, `${k}@t.test`, h, role, br])).rows[0].id;
  }
  app = createApp();
});
after(() => db.pool.end());

test('hatırlatma tarihi görev olur; görüşme eklenince tamamlanır, yeni tarih yeni görev açar', async () => {
  const ayse = await login('ayse@t.test');
  let csrf = await csrfOf(ayse, '/leads/new');
  const r = await ayse.post('/leads').type('form').send({ _csrf: csrf, full_name: 'Deniz Kara', phone: '05320000001', source: 'phone', status: 'call_again', note: 'Akşam ara', next_call_at: localIn(-30) });
  const leadId = Number(r.headers.location.split('/').pop());
  let { rows } = await db.query(`SELECT assigned_user_id, source, status FROM tasks WHERE lead_id = $1`, [leadId]);
  assert.deepStrictEqual(rows, [{ assigned_user_id: ids.ayse, source: 'reminder', status: 'pending' }]);

  // Geciken olarak görünür, menü rozeti kırmızı
  const page = await ayse.get('/tasks');
  assert.match(page.text, /<div class="bad"><strong>1<\/strong><span>Geciken/);
  assert.match(page.text, /Görevlerim <span class="dot ">1<\/span>/);

  // Aday sayfasından görüşme: görev tamamlanır, yeni tarih yeni görev
  csrf = await csrfOf(ayse, `/leads/${leadId}`);
  await ayse.post(`/leads/${leadId}/interactions`).type('form').send({ _csrf: csrf, status: 'appointment', note: 'Cumartesi gelecek', next_call_at: localIn(60 * 24 * 3) }).expect(302);
  ({ rows } = await db.query(`SELECT status, interaction_id IS NOT NULL AS linked FROM tasks WHERE lead_id = $1 ORDER BY id`, [leadId]));
  assert.deepStrictEqual(rows, [{ status: 'done', linked: true }, { status: 'pending', linked: false }]);
  assert.match((await ayse.get('/tasks')).text, /<strong>1<\/strong><span>Yaklaşan/);

  // Tarih değişirse eski hatırlatma iptal olur (tek bekleyen kalır)
  csrf = await csrfOf(ayse, `/leads/${leadId}`);
  await ayse.post(`/leads/${leadId}/interactions`).type('form').send({ _csrf: csrf, status: 'appointment', note: 'Randevu ertelendi', next_call_at: localIn(60 * 24 * 5) }).expect(302);
  ({ rows } = await db.query(`SELECT count(*)::int AS n FROM tasks WHERE lead_id = $1 AND status = 'pending'`, [leadId]));
  assert.strictEqual(rows[0].n, 1);

  // Aday başkasına devredilince bekleyen hatırlatma da geçer
  const mudur = await login('mudur@t.test');
  csrf = await csrfOf(mudur, '/leads');
  await mudur.post('/leads/assign').type('form').send({ _csrf: csrf, mode: 'selected', ids: leadId, target: ids.burak }).expect(302);
  ({ rows } = await db.query(`SELECT assigned_user_id FROM tasks WHERE lead_id = $1 AND status = 'pending'`, [leadId]));
  assert.deepStrictEqual(rows, [{ assigned_user_id: ids.burak }]);
});

test('müdür kayıtlı olmayan aday için görev atar; danışman tamamlayınca aday açılır ve geçmişe işlenir', async () => {
  const mudur = await login('mudur@t.test');
  let csrf = await csrfOf(mudur, '/tasks?view=team');
  await mudur.post('/tasks').type('form').send({
    _csrf: csrf, assigned_user_id: ids.ayse, phone: '0541 111 22 33', lead_name: 'Mert Ak', due_at: localIn(60), description: 'Burs sonucunu bildir',
  }).expect(302);
  const ayse = await login('ayse@t.test');
  const page = await ayse.get('/tasks');
  assert.match(page.text, /Mert Ak<\/strong> <span class="badge">Kayıtlı değil/);
  assert.match(page.text, /Burs sonucunu bildir/);
  const { rows: [t] } = await db.query(`SELECT id FROM tasks WHERE phone = '905411112233'`);
  csrf = await csrfOf(ayse, '/tasks');
  // not zorunlu
  assert.strictEqual((await ayse.post(`/tasks/${t.id}/complete`).type('form').send({ _csrf: csrf, status: 'informed', note: '' })).status, 422);
  const toEnroll = await ayse.post(`/tasks/${t.id}/complete`).type('form').send({ _csrf: csrf, status: 'enrolled', note: 'Kayıt oldu\n(Görev: Burs sonucunu bildir)' });
  assert.match(toEnroll.headers.location, /^\/leads\/\d+\/enroll$/);
  assert.strictEqual((await db.query(`SELECT status FROM tasks WHERE id = $1`, [t.id])).rows[0].status, 'pending');
  const ec = await csrfOf(ayse, toEnroll.headers.location);
  await ayse.post(toEnroll.headers.location).type('form').send({ _csrf: ec, note: 'Kayıt oldu\n(Görev: Burs sonucunu bildir)', term: '2026-2027',
    list_price: '45000', discount_percent: '50', down_payment: '4500', installment_count: '6', first_due_date: '2027-01-10', payment_method: 'card' }).expect(302);
  const { rows: [lead] } = await db.query(`SELECT id, full_name, assigned_user_id, branch_id, status FROM leads WHERE phone = '905411112233'`);
  assert.deepStrictEqual({ ...lead, id: undefined }, { id: undefined, full_name: 'Mert Ak', assigned_user_id: ids.ayse, branch_id: merkez, status: 'enrolled' });
  const show = await ayse.get(`/leads/${lead.id}`);
  assert.match(show.text, /Kayıt oldu\n\(Görev: Burs sonucunu bildir\)\nKesin kayıt:/);
  assert.match(show.text, /22\.500,00 ₺/); // %50 burslu net
  assert.strictEqual((await db.query(`SELECT status FROM tasks WHERE id = $1`, [t.id])).rows[0].status, 'done');
  // Kesin kayıt akışa düştü
  assert.strictEqual((await db.query(`SELECT count(*)::int AS n FROM posts WHERE lead_id = $1`, [lead.id])).rows[0].n, 1);
});

test('görev atama kuralları: başkasının adayı, şube dışı, danışman yetkisi', async () => {
  const mudur = await login('mudur@t.test');
  let csrf = await csrfOf(mudur, '/tasks?view=team');
  // Deniz Kara artık Burak'ta: Ayşe'ye görev verilemez
  let r = await mudur.post('/tasks').type('form').send({ _csrf: csrf, assigned_user_id: ids.ayse, phone: '05320000001', due_at: localIn(30) });
  assert.strictEqual(r.status, 422);
  assert.match(r.text, /Burak danışmanında kayıtlı/);
  // Müdür başka şubenin danışmanına görev veremez
  csrf = await csrfOf(mudur, '/tasks?view=team');
  r = await mudur.post('/tasks').type('form').send({ _csrf: csrf, assigned_user_id: ids.kerem, phone: '05329999999', lead_name: 'X', due_at: localIn(30) });
  assert.strictEqual(r.status, 422);
  // Danışman görev atayamaz, başkasının görevini tamamlayamaz
  const ayse = await login('ayse@t.test');
  csrf = await csrfOf(ayse, '/tasks');
  assert.strictEqual((await ayse.post('/tasks').type('form').send({ _csrf: csrf, assigned_user_id: ids.ayse, phone: '05329999998', lead_name: 'Y', due_at: localIn(30) })).status, 403);
  const { rows: [bt] } = await db.query(`SELECT id FROM tasks WHERE assigned_user_id = $1 AND status = 'pending'`, [ids.burak]);
  assert.strictEqual((await ayse.post(`/tasks/${bt.id}/complete`).type('form').send({ _csrf: csrf, status: 'informed', note: 'x' })).status, 404);
  // Kadıköy danışmanı Merkez görevlerini görmez; müdür ekip görünümünde görür
  const kerem = await login('kerem@t.test');
  assert.doesNotMatch((await kerem.get('/tasks?view=team')).text, /Deniz Kara/);
  assert.match((await mudur.get('/tasks?view=team')).text, /Deniz Kara/);
});

test('havuzdaki adaya görev verilince aday da o kişiye atanır; iptal', async () => {
  const admin = await login('admin@t.test');
  let csrf = await csrfOf(admin, '/leads/new');
  await admin.post('/leads').type('form').send({ _csrf: csrf, full_name: 'Havuz Aday', phone: '05350000009', source: 'phone', status: 'new', branch_id: kadikoy }).expect(302);
  const { rows: [l] } = await db.query(`SELECT id FROM leads WHERE phone = '905350000009'`);
  csrf = await csrfOf(admin, '/leads');
  await admin.post('/leads/assign').type('form').send({ _csrf: csrf, mode: 'selected', ids: l.id, target: 'pool' }).expect(302);
  csrf = await csrfOf(admin, '/tasks?view=team');
  await admin.post('/tasks').type('form').send({ _csrf: csrf, assigned_user_id: ids.kerem, phone: '05350000009', due_at: localIn(120) }).expect(302);
  assert.strictEqual((await db.query('SELECT assigned_user_id FROM leads WHERE id = $1', [l.id])).rows[0].assigned_user_id, ids.kerem);
  const { rows: [t] } = await db.query(`SELECT id, lead_id FROM tasks WHERE lead_id = $1`, [l.id]);
  assert.ok(t);
  csrf = await csrfOf(admin, '/tasks?view=team');
  await admin.post(`/tasks/${t.id}/cancel`).type('form').send({ _csrf: csrf }).expect(302);
  assert.strictEqual((await db.query('SELECT status FROM tasks WHERE id = $1', [t.id])).rows[0].status, 'cancelled');
});
