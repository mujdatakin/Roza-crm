// KVKK işlemleri (yalnızca genel yönetici): ilgili kişi verisinin dışa aktarımı ve anonimleştirme
const express = require('express');
const db = require('../db');
const K = require('../kvkk');
const { requireAdmin } = require('../auth');

const router = express.Router();

async function findLead(req) {
  const { rows } = await db.query('SELECT id, full_name, status, anonymized_at FROM leads WHERE id = $1 AND organization_id = $2',
    [Number(req.params.id) || 0, req.user.organization_id]);
  return rows[0];
}

router.get('/leads/:id/kvkk-export', requireAdmin, async (req, res, next) => {
  try {
    const lead = await findLead(req);
    if (!lead) return res.status(404).render('error', { title: 'Bulunamadı', message: 'Aday bulunamadı.' });
    await K.logAccess(req, lead.id, 'export');
    res.set('Content-Disposition', `attachment; filename="kvkk-aday-${lead.id}.json"`);
    res.type('application/json').send(JSON.stringify(await K.exportLead(lead.id), null, 2));
  } catch (e) {
    next(e);
  }
});

router.post('/leads/:id/anonymize', requireAdmin, async (req, res, next) => {
  try {
    const lead = await findLead(req);
    if (!lead) return res.status(404).render('error', { title: 'Bulunamadı', message: 'Aday bulunamadı.' });
    if (lead.anonymized_at) {
      req.session.flash = 'Bu aday zaten anonimleştirilmiş.';
      return res.redirect(`/leads/${lead.id}`);
    }
    if (req.body.confirm !== '1') {
      req.session.flash = 'Anonimleştirme geri alınamaz; onay kutusunu işaretleyin.';
      return res.redirect(`/leads/${lead.id}`);
    }
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      await K.anonymizeLead(client, lead.id);
      await client.query(
        `INSERT INTO interactions (organization_id, lead_id, user_id, status, note, kind) VALUES ($1,$2,$3,$4,$5,'system')`,
        [req.user.organization_id, lead.id, req.user.id, lead.status, 'KVKK: kişisel veriler anonimleştirildi.']);
      await client.query(
        'INSERT INTO access_logs (organization_id, user_id, lead_id, action, ip) VALUES ($1,$2,$3,$4,$5)',
        [req.user.organization_id, req.user.id, lead.id, 'anonymize', req.ip || null]);
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
    req.session.flash = 'Aday anonimleştirildi. Durum ve istatistik bilgileri korunur.';
    res.redirect(`/leads/${lead.id}`);
  } catch (e) {
    next(e);
  }
});

module.exports = router;
