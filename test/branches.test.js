const { test, before, after } = require('node:test');
const assert = require('node:assert');
const request = require('supertest');
const bcrypt = require('bcryptjs');
require('./_guard');
const db = require('../src/db');
const { createApp } = require('../src/app');
const { seed } = require('../scripts/seed');

let app, org, merkez, kadikoy, bal, ids = {};
async function login(email) {
  const agent = request.agent(app);
  const page = await agent.get('/login');
  const csrf = page.text.match(/name="_csrf" value="([^"]+)"/)[1];
  await agent.post('/login').type('form').send({ _csrf: csrf, login: email, password: 'sifre1234' }).expect(302);
  return agent;
}
const csrfOf = async (agent, url) => (await agent.get(url)).text.match(/name="_csrf" value="([^"]+)"/)[1];
const branchesOf = async (uid) =>
  (await db.query('SELECT branch_id FROM user_branches WHERE user_id = $1 ORDER BY branch_id', [uid])).rows.map((r) => r.branch_id);

before(async () => {
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  org = await seed({ orgName: 'Roza', orgSlug: 'roza', adminName: 'Admin', adminEmail: 'admin@t.test', adminPassword: 'sifre1234' });
  merkez = (await db.query('SELECT id FROM branches WHERE organization_id = $1 ORDER BY id', [org])).rows[0].id;
  app = createApp();
});
after(() => db.pool.end());

test('yönetici şubeye il ve tür girer, düzenler', async () => {
  const admin = await login('admin@t.test');
  let csrf = await csrfOf(admin, '/admin/branches');
  await admin.post('/admin/branches').type('form').send({ _csrf: csrf, name: 'Kadıköy', city: 'İstanbul', type: 'dershane' }).expect(302);
  await admin.post('/admin/branches').type('form').send({ _csrf: csrf, name: 'Balıkesir Okul', city: 'Balıkesir', type: 'okul' }).expect(302);
  await admin.post('/admin/branches').type('form').send({ _csrf: csrf, name: 'Hatalı', city: 'İzmir', type: 'kurs' }).expect(302);
  const { rows } = await db.query(`SELECT name, city, type FROM branches WHERE organization_id = $1 AND name <> 'Merkez' ORDER BY id`, [org]);
  assert.deepStrictEqual(rows, [
    { name: 'Kadıköy', city: 'İstanbul', type: 'dershane' },
    { name: 'Balıkesir Okul', city: 'Balıkesir', type: 'okul' },
    { name: 'Hatalı', city: 'İzmir', type: null },
  ]);
  kadikoy = (await db.query(`SELECT id FROM branches WHERE name = 'Kadıköy'`)).rows[0].id;
  bal = (await db.query(`SELECT id FROM branches WHERE name = 'Balıkesir Okul'`)).rows[0].id;
  await admin.post(`/admin/branches/${merkez}`).type('form').send({ _csrf: csrf, name: 'Merkez', city: 'İstanbul', type: 'dershane' }).expect(302);
  // Başka şubenin adını alamaz
  await admin.post(`/admin/branches/${bal}`).type('form').send({ _csrf: csrf, name: 'Kadıköy', city: 'Balıkesir', type: 'okul' }).expect(302);
  assert.strictEqual((await db.query('SELECT name FROM branches WHERE id = $1', [bal])).rows[0].name, 'Balıkesir Okul');
  const page = await admin.get('/admin/branches');
  assert.match(page.text, /<td data-label="İl">Balıkesir<\/td>\s*<td data-label="Şube">Balıkesir Okul<\/td>\s*<td data-label="Tür">Okul<\/td>/);
});

test('yönetici kullanıcıyı birden fazla şubeye bağlar; şube çıkarılınca adaylar ana şubeye geçer', async () => {
  const admin = await login('admin@t.test');
  let csrf = await csrfOf(admin, '/admin/users');
  // Şubesiz danışman eklenemez
  const bad = await admin.post('/admin/users').type('form').send({ _csrf: csrf, full_name: 'X', email: 'x@t.test', password: 'sifre1234', role: 'consultant' });
  assert.strictEqual(bad.status, 422);
  assert.match(bad.text, /En az bir şube seçin/);
  await admin.post('/admin/users').type('form')
    .send({ _csrf: csrf, full_name: 'Ayşe', email: 'ayse@t.test', password: 'sifre1234', role: 'consultant', branch_ids: [merkez, kadikoy] }).expect(302);
  await admin.post('/admin/users').type('form')
    .send({ _csrf: csrf, full_name: 'Müdür', email: 'mudur@t.test', password: 'sifre1234', role: 'manager', branch_ids: [kadikoy, bal] }).expect(302);
  await admin.post('/admin/users').type('form')
    .send({ _csrf: csrf, full_name: 'Kerem', email: 'kerem@t.test', password: 'sifre1234', role: 'consultant', branch_ids: [merkez] }).expect(302);
  for (const k of ['ayse', 'mudur', 'kerem']) ids[k] = (await db.query('SELECT id FROM users WHERE email = $1', [`${k}@t.test`])).rows[0].id;
  assert.deepStrictEqual(await branchesOf(ids.ayse), [merkez, kadikoy].sort((a, b) => a - b));
  assert.match((await admin.get('/admin/users')).text, /Kadıköy, Merkez/);

  // Ayşe iki şubeli: yeni adayda şube seçer
  const ayse = await login('ayse@t.test');
  const form = await ayse.get('/leads/new');
  assert.match(form.text, /name="branch_id" required/);
  assert.doesNotMatch(form.text, /Balıkesir Okul/);
  csrf = await csrfOf(ayse, '/leads/new');
  const r = await ayse.post('/leads').type('form').send({ _csrf: csrf, full_name: 'Can Ak', phone: '05320000011', source: 'phone', status: 'new', branch_id: kadikoy });
  assert.strictEqual(r.status, 302);
  const leadId = Number(r.headers.location.split('/').pop());
  assert.strictEqual((await db.query('SELECT branch_id FROM leads WHERE id = $1', [leadId])).rows[0].branch_id, kadikoy);
  // Bağlı olmadığı şubeyi seçemez
  const r2 = await ayse.post('/leads').type('form').send({ _csrf: csrf, full_name: 'Ece', phone: '05320000012', source: 'phone', status: 'new', branch_id: bal });
  assert.strictEqual(r2.status, 422);

  // Tek şubeli Kerem şube seçmez
  const kerem = await login('kerem@t.test');
  assert.doesNotMatch((await kerem.get('/leads/new')).text, /name="branch_id"/);

  // Müdür iki şubesini görür (Kadıköy adayı dahil), Merkez'i görmez
  const mudur = await login('mudur@t.test');
  assert.match((await mudur.get('/leads')).text, /Can Ak/);
  await mudur.get(`/leads/${leadId}`).expect(200);
  // Müdür Kadıköy adayını Kadıköy'e bağlı Ayşe'ye verebilir; Merkez'deki Kerem'e veremez
  csrf = await csrfOf(mudur, '/leads');
  await mudur.post('/leads/assign').type('form').send({ _csrf: csrf, mode: 'selected', ids: leadId, target: ids.kerem });
  assert.strictEqual((await db.query('SELECT assigned_user_id FROM leads WHERE id = $1', [leadId])).rows[0].assigned_user_id, ids.ayse);

  // Yönetici Ayşe'yi Kadıköy'den çıkarır: Kadıköy'deki adayı ana şubesine (Merkez) geçer
  csrf = await csrfOf(admin, '/admin/users');
  await admin.post(`/admin/users/${ids.ayse}/role`).type('form').send({ _csrf: csrf, role: 'consultant', branch_ids: [merkez] }).expect(302);
  assert.deepStrictEqual(await branchesOf(ids.ayse), [merkez]);
  assert.strictEqual((await db.query('SELECT branch_id FROM leads WHERE id = $1', [leadId])).rows[0].branch_id, merkez);
  await mudur.get(`/leads/${leadId}`).expect(403);
});

test('çok şubeli danışman şubelerinin haber akışını görür', async () => {
  const admin = await login('admin@t.test');
  let csrf = await csrfOf(admin, '/admin/users');
  await admin.post(`/admin/users/${ids.kerem}/role`).type('form').send({ _csrf: csrf, role: 'consultant', branch_ids: [merkez, bal] }).expect(302);
  csrf = await csrfOf(admin, '/feed');
  await admin.post('/feed').type('form').send({ _csrf: csrf, kind: 'message', body: 'Balıkesir ekibine selam', branch_id: bal }).expect(302);
  const kerem = await login('kerem@t.test');
  assert.match((await kerem.get('/feed')).text, /Balıkesir ekibine selam/);
  const ayse = await login('ayse@t.test');
  assert.doesNotMatch((await ayse.get('/feed')).text, /Balıkesir ekibine selam/);
});
