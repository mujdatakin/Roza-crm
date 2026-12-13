const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL || 'postgres://crm:crm@localhost:5432/crm',
});

async function migrate() {
  const sql = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
  await pool.query(sql);
  const { rows } = await pool.query('SELECT id FROM organizations');
  for (const r of rows) await require('./sources').ensureDefaults(r.id);
}

module.exports = { pool, query: (text, params) => pool.query(text, params), migrate };
