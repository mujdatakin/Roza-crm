const { test, before, after } = require('node:test');
const assert = require('node:assert');
const request = require('supertest');
const bcrypt = require('bcryptjs');
require('./_guard');
const db = require('../src/db');
const E = require('../src/enrollment');
const { createApp } = require('../src/app');
const { seed } = require('../scripts/seed');

let app, org, ids = {};
async function login(email) {
  const agent = request.agent(app);
  const page = await agent.get('/login');
  const csrf = page.text.match(/name="_csrf" value="([^"]+)"/)[1];
  await agent.post('/login').type('form').send({ _csrf: csrf, login: email, password: 'sifre1234' }).expect(302);
  return agent;
}
const csrfOf = async (agent, url) => (await agent.get(url)).text.match(/name="_csrf" value="([^"]+)"/)[1];

before(async () => {
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  org = await seed({ orgName: 'Roza', orgSlug: 'roza', adminName: 'Admin', adminEmail: 'admin@e.test', adminPassword: 'sifre1234' });
  const br = (await db.query('SELECT id FROM branches WHERE organization_id = $1', [org])).rows[0].id;
  const h = await bcrypt.hash('sifre1234', 4);
  for (const k of ['ayse', 'burak']) {
    ids[k] = (await db.query(`INSERT INTO users (organization_id, full_name, email, password_hash, role, branch_id) VALUES ($1,$2,$3,$4,'consultant',$5) RETURNING id`,
      [org, k, `${k}@e.test`, h, br])).rows[0].id;
  }
  app = createApp();
});
after(() => db.pool.end());

test('tutar okuma ve taksit planı hesabı', () => {
  assert.strictEqual(E.parseMoney('60.000'), 60000);
  assert.strictEqual(E.parseMoney('60.000,50 ₺'), 60000.5);
  assert.strictEqual(E.parseMoney('1250.75'), 1250.75);
  assert.ok(Number.isNaN(E.parseMoney('abc')));
  const p = E.computePlan({ listPrice: 60000, discountPercent: 50, extraDiscount: 1000, downPayment: 5000, count: 7, firstDueDate: '2027-01-31', today: '2026-12-13' });
  assert.strictEqual(p.discountAmount, 31000);
  assert.strictEqual(p.net, 29000);
  assert.deepStrictEqual(p.rows.map((r) => r.due_date), ['2026-12-13', '2027-01-31', '2027-02-28', '2027-03-31', '2027-04-30', '2027-05-31', '2027-06-30', '2027-07-31']);
  const total = p.rows.reduce((s, r) => s + Math.round(r.amount * 100), 0);
  assert.strictEqual(total, 2900000); // kuruşu kuruşuna
  assert.strictEqual(p.rows[7].amount, 3428.58);
  assert.strictEqual(E.defaultTerm(new Date('2026-12-13')), '2026-2027');
  assert.strictEqual(E.defaultTerm(new Date('2027-03-01')), '2026-2027');
});

test('kesin kayıt formu: doğrulama, plan kaydı, burs önerisi, düzenleme yetkisi', async () => {
  const ayse = await login('ayse@e.test');
  let csrf = await csrfOf(ayse, '/leads/new');
  const r = await ayse.post('/leads').type('form').send({ _csrf: csrf, full_name: 'Can Er', phone: '05440000001', source: 'phone', status: 'informed' });
  const url = r.headers.location;
  const id = Number(url.split('/').pop());
  // Bursluluk listesinden gelen oran forma öneri olarak gelir
  await db.query(`UPDATE leads SET extra = '{"Burs Oranı": "%25"}' WHERE id = $1`, [id]);
  assert.match((await ayse.get(`${url}/enroll`)).text, /name="discount_percent" inputmode="decimal" value="25"/);

  const send = async (fields) => {
    const c = await csrfOf(ayse, `${url}/enroll`);
    return ayse.post(`${url}/enroll`).type('form').send({ _csrf: c, term: '2026-2027', payment_method: 'note', first_due_date: '2027-01-05', ...fields });
  };
  let res = await send({ list_price: '' });
  assert.strictEqual(res.status, 422);
  assert.match(res.text, /Kayıt tutarını girin/);
  res = await send({ list_price: '40000', down_payment: '50000', installment_count: '2' });
  assert.match(res.text, /Peşinat net tutardan büyük olamaz/);
  res = await send({ list_price: '40000', down_payment: '1000', installment_count: '0' });
  assert.match(res.text, /taksit sayısı girin/);
  res = await send({ list_price: '40000', discount_percent: '120', installment_count: '2' });
  assert.match(res.text, /0 ile 100 arasında/);
  assert.strictEqual((await db.query('SELECT status FROM leads WHERE id = $1', [id])).rows[0].status, 'informed');

  res = await send({ list_price: '48.000', discount_percent: '25', extra_discount: '1.000', down_payment: '5.000', installment_count: '10', payment_method: 'note', contract_no: 'S-2026-118' });
  assert.strictEqual(res.status, 302);
  const { rows: [en] } = await db.query('SELECT * FROM enrollments WHERE lead_id = $1', [id]);
  assert.deepStrictEqual([en.list_price, en.discount_amount, en.net_amount, en.down_payment, en.installment_count, en.contract_no],
    ['48000.00', '13000.00', '35000.00', '5000.00', 10, 'S-2026-118']);
  const { rows: inst } = await db.query('SELECT no, amount FROM installments WHERE enrollment_id = $1 ORDER BY no', [en.id]);
  assert.strictEqual(inst.length, 11);
  assert.deepStrictEqual(inst[0], { no: 0, amount: '5000.00' });
  assert.deepStrictEqual(inst[1], { no: 1, amount: '3000.00' });
  assert.strictEqual((await db.query('SELECT status FROM leads WHERE id = $1', [id])).rows[0].status, 'enrolled');
  const show = await ayse.get(url);
  assert.match(show.text, /Kayıt Bilgileri/);
  assert.match(show.text, /35\.000,00 ₺/);
  assert.doesNotMatch(show.text, /Kesin kayıt yap<\/a>/);
  // Akışta tutar yok
  const feed = await ayse.get('/feed');
  assert.match(feed.text, /Can E\./);
  assert.doesNotMatch(feed.text, /35\.000/);

  // Kaydı giren düzenleyebilir; plan yeniden oluşur, akışa ikinci kez düşmez
  res = await send({ list_price: '48000', discount_percent: '25', extra_discount: '1000', down_payment: '5000', installment_count: '5' });
  assert.strictEqual(res.status, 302);
  assert.strictEqual((await db.query('SELECT count(*)::int AS n FROM installments WHERE enrollment_id = $1', [en.id])).rows[0].n, 6);
  assert.strictEqual((await db.query('SELECT count(*)::int AS n FROM posts WHERE lead_id = $1', [id])).rows[0].n, 1);
  assert.strictEqual((await db.query('SELECT count(*)::int AS n FROM enrollments WHERE lead_id = $1', [id])).rows[0].n, 1);

  // Ödenmiş taksit varsa plan değiştirilemez
  await db.query(`UPDATE installments SET status = 'paid', paid_at = now() WHERE enrollment_id = $1 AND no = 0`, [en.id]);
  res = await send({ list_price: '50000', down_payment: '5000', installment_count: '5' });
  assert.strictEqual(res.status, 422);
  assert.match(res.text, /Ödenmiş taksiti olan/);

  // Aday başka danışmana geçse bile kayıt bilgisini o danışman düzenleyemez (yönetici/müdür/giren kişi)
  await db.query('UPDATE leads SET assigned_user_id = $1 WHERE id = $2', [ids.burak, id]);
  const burak = await login('burak@e.test');
  assert.strictEqual((await burak.get(`${url}/enroll`)).status, 403);
  const admin = await login('admin@e.test');
  assert.strictEqual((await admin.get(`${url}/enroll`)).status, 200);
});

test('toplu yüklemede başlangıç durumu kesin kayıt olamaz', async () => {
  const admin = await login('admin@e.test');
  const page = await admin.get('/imports');
  const csrf = page.text.match(/name="_csrf" value="([^"]+)"/)[1];
  const up = await admin.post(`/imports?_csrf=${csrf}`).attach('file', Buffer.from('Ad Soyad;Telefon\nA B;05450000001\n'), 'a.csv');
  const prev = await admin.get(up.headers.location);
  assert.doesNotMatch(prev.text, /<option value="enrolled"/);
  const br = (await db.query('SELECT id FROM branches LIMIT 1')).rows[0].id;
  const c2 = prev.text.match(/name="_csrf" value="([^"]+)"/)[1];
  const r = await admin.post(up.headers.location).type('form').send({ _csrf: c2, source: 'fair', status: 'enrolled', map_0: 'full_name', map_1: 'phone', target_branch: br, dist: 'pool' });
  assert.strictEqual(r.status, 422);
});
