const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL || 'postgres://crm:crm@localhost:5432/crm',
});

async function migrate() {
  const sql = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
  await pool.query(sql);
  // Türkçe sıralama ICU ister; ICU'suz bir PostgreSQL'de sorgular hata vermesin diye aynı adla basit bir eşdeğer aç
  const { rows: icu } = await pool.query(`SELECT 1 FROM pg_collation WHERE collname = 'tr-TR-x-icu'`);
  if (!icu.length) await pool.query(`CREATE COLLATION IF NOT EXISTS "tr-TR-x-icu" FROM "C"`).catch(() => {});
  const { rows } = await pool.query('SELECT id FROM organizations');
  for (const r of rows) await require('./sources').ensureDefaults(r.id);
}

module.exports = { pool, query: (text, params) => pool.query(text, params), migrate };
