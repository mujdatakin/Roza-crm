const { test, before, after } = require('node:test');
const assert = require('node:assert');
const request = require('supertest');
const bcrypt = require('bcryptjs');
require('./_guard');
const db = require('../src/db');
const { createApp } = require('../src/app');
const { seed } = require('../scripts/seed');

let app, org, b1, b2, ids = {};
const csrfOf = async (agent, url) => (await agent.get(url)).text.match(/name="_csrf" value="([^"]+)"/)[1];
async function login(email) {
  const agent = request.agent(app);
  const csrf = await csrfOf(agent, '/login');
  await agent.post('/login').type('form').send({ _csrf: csrf, login: email, password: 'sifre1234' }).expect(302);
  return agent;
}
const tile = (html, label) => {
  const m = html.match(new RegExp(`<span class="lbl">${label}</span><strong>(?:<a[^>]*>)?([^<]+)`));
  return m && m[1];
};
async function lead(name, owner, branch, status, daysAgo, { calls = 0, enrolled = false } = {}) {
  const at = `now() - interval '${daysAgo} days'`;
  const { rows: [l] } = await db.query(
    `INSERT INTO leads (organization_id, full_name, phone, source, status, assigned_user_id, created_by_user_id, branch_id, created_at)
     VALUES ($1,$2,$3,'phone',$4,$5,$5,$6, ${at}) RETURNING id`,
    [org, name, '90532' + String(Math.floor(Math.random() * 1e7)).padStart(7, '0'), status, owner, branch]);
  for (let i = 0; i < calls; i++) {
    await db.query(`INSERT INTO interactions (organization_id, lead_id, user_id, status, note, occurred_at) VALUES ($1,$2,$3,$4,'n', ${at})`, [org, l.id, owner, status]);
  }
  if (enrolled) {
    await db.query(
      `INSERT INTO enrollments (organization_id, branch_id, lead_id, term, list_price, net_amount, payment_method, consultant_id, created_by, created_at)
       VALUES ($1,$2,$3,'2026-2027',1000,1000,'Kart',$4,$4, ${at})`, [org, branch, l.id, owner]);
  }
}

before(async () => {
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  org = await seed({ orgName: 'Roza', orgSlug: 'roza', adminName: 'Admin', adminEmail: 'admin@t.test', adminPassword: 'sifre1234' });
  b1 = (await db.query('SELECT id FROM branches WHERE organization_id = $1 ORDER BY id', [org])).rows[0].id;
  b2 = (await db.query(`INSERT INTO branches (organization_id, name, city, type) VALUES ($1, 'Loca', 'İstanbul', 'dershane') RETURNING id`, [org])).rows[0].id;
  const h = await bcrypt.hash('sifre1234', 4);
  for (const [k, name, role, br] of [['ayse', 'Ayşe', 'consultant', b1], ['burak', 'Burak', 'consultant', b2], ['mudur', 'Loca Müdürü', 'manager', b2]]) {
    ids[k] = (await db.query(
      `INSERT INTO users (organization_id, full_name, email, password_hash, role, branch_id) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
      [org, name, `${k}@t.test`, h, role, br])).rows[0].id;
  }
  // Ayşe (Merkez): son 30 günde 4 aday, 1 kesin kayıt; 60 gün önce 1 aday (bugün kesin kayıt yapılmış)
  await lead('A1', ids.ayse, b1, 'enrolled', 2, { calls: 2, enrolled: true });
  await lead('A2', ids.ayse, b1, 'informed', 3, { calls: 1 });
  await lead('A3', ids.ayse, b1, 'new', 5);
  await lead('A4', ids.ayse, b1, 'negative', 10, { calls: 1 });
  await lead('A0', ids.ayse, b1, 'enrolled', 60, { calls: 1 });
  await db.query(
    `INSERT INTO enrollments (organization_id, branch_id, lead_id, term, list_price, net_amount, payment_method, consultant_id, created_by)
     SELECT $1, $2, id, '2026-2027', 1000, 1000, 'Kart', $3, $3 FROM leads WHERE full_name = 'A0'`, [org, b1, ids.ayse]);
  // Burak (Loca): 2 aday, ikisi de kesin kayıt
  await lead('B1', ids.burak, b2, 'enrolled', 1, { calls: 1, enrolled: true });
  await lead('B2', ids.burak, b2, 'enrolled', 4, { calls: 3, enrolled: true });
  app = createApp();
});
after(() => db.pool.end());

test('yönetici paneli: son 30 gün toplamları, kohort dönüşüm oranı, danışman ve şube tabloları', async () => {
  const admin = await login('admin@t.test');
  const page = (await admin.get('/dashboard?p=last30')).text;
  assert.strictEqual(tile(page, 'Yeni aday'), '6');
  assert.strictEqual(tile(page, 'Görüşme'), '8');
  assert.strictEqual(tile(page, 'Kesin kayıt'), '4'); // A0'nın bugünkü kaydı dahil
  assert.strictEqual(tile(page, 'Dönüşüm oranı'), '%50'); // 3 / 6 (A0 dönem dışında geldi)
  assert.match(page, /Danışman performansı/);
  assert.match(page, /Burak<\/a>[\s\S]*?%100/);
  assert.match(page, /Ayşe<\/a>[\s\S]*?%25/);
  assert.match(page, /Loca<\/a>/);
  assert.match(page, /YKS|Belirtilmemiş/);
  // Şube filtresi
  const loca = (await admin.get(`/dashboard?p=last30&branch=${b2}`)).text;
  assert.strictEqual(tile(loca, 'Yeni aday'), '2');
  assert.doesNotMatch(loca, />Ayşe<\/a>/);
  // Tarih aralığı: 60 gün öncesini içerir
  const from = new Date(Date.now() - 70 * 86400000).toISOString().slice(0, 10);
  const to = new Date(Date.now() + 3 * 3600000).toISOString().slice(0, 10);
  const wide = (await admin.get(`/dashboard?p=custom&from=${from}&to=${to}`)).text;
  assert.strictEqual(tile(wide, 'Yeni aday'), '7');
  assert.strictEqual(tile(wide, 'Dönüşüm oranı'), '%57,1');
  // Hatalı aralık bu aya döner
  assert.match((await admin.get('/dashboard?p=custom&from=2026-12-10&to=2026-01-01')).text, /class="on">Bu ay|Bu ay/);
});

test('müdür sadece kendi şubesini, danışman sadece kendi özetini görür', async () => {
  const mudur = await login('mudur@t.test');
  const m = (await mudur.get(`/dashboard?p=last30&branch=${b1}`)).text; // başka şube seçilemez
  assert.strictEqual(tile(m, 'Yeni aday'), '2');
  assert.doesNotMatch(m, />Ayşe<\/a>/);
  const ayse = await login('ayse@t.test');
  const a = (await ayse.get('/dashboard?p=last30')).text;
  assert.match(a, /<h1>Özetim<\/h1>/);
  assert.strictEqual(tile(a, 'Yeni aday'), '4');
  assert.strictEqual(tile(a, 'Kesin kayıt'), '2');
  assert.doesNotMatch(a, /Danışman performansı/);
  assert.doesNotMatch(a, /Havuzda bekleyen/);
});

test('aday listesinde kayıt tarihi aralığı filtresi', async () => {
  const admin = await login('admin@t.test');
  const d = (n) => new Date(Date.now() - n * 86400000 + 3 * 3600000).toISOString().slice(0, 10);
  const list = (await admin.get(`/leads?from=${d(6)}&to=${d(0)}`)).text;
  assert.match(list, /<strong>5<\/strong> aday/); // A1, A2, A3, B1, B2
  assert.doesNotMatch(list, />A4</);
});
