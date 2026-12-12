// Kesin kayıt formu: tutar, indirim/burs, peşinat, taksit planı.
// Aday "Kesin Kayıt Oldu" durumuna yalnızca bu formla geçer (görüşme ve görev formları buraya yönlendirir).
const express = require('express');
const db = require('../db');
const C = require('../constants');
const A = require('../access');
const E = require('../enrollment');
const { getEnrollment } = E;
const T = require('../tasks');
const { postEnrollment } = require('../feed');
const { requireLogin, forbid } = require('../auth');
const { loadLead } = require('./leads');

const router = express.Router();
router.use('/leads/:id/enroll', requireLogin);

const todayIstanbul = () => new Date(Date.now() + 3 * 3600000).toISOString().slice(0, 10);
function nextMonth(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m, Math.min(d, last))).toISOString().slice(0, 10);
}

// Düzenleme: yönetici, kendi şubesinde müdür veya kaydı giren kişi
const canEdit = (u, e) => A.canDistribute(u) || e.created_by === u.id;

async function renderForm(req, res, lead, { values, errors = {}, existing = null, status = 200 }) {
  const { rows: programs } = await db.query(
    `SELECT id, name FROM programs WHERE organization_id = $1 AND (active OR id = $2) ORDER BY name`,
    [req.user.organization_id, values.program_id || 0]
  );
  res.status(status).render('leads/enroll', {
    title: 'Kesin Kayıt',
    lead,
    values,
    errors,
    existing,
    programs: programs.map((p) => ({ ...p, is_yks: C.isYksProgram(p.name) })),
    E,
    today: todayIstanbul(),
  });
}

router.get('/leads/:id/enroll', async (req, res, next) => {
  try {
    const lead = await loadLead(req, res);
    if (!lead) return;
    const existing = await getEnrollment(lead.id);
    if (existing && !canEdit(req.user, existing)) return forbid(res, 'Kayıt bilgilerini yalnızca yönetici, şube müdürü veya kaydı giren kişi düzenleyebilir.');
    const stash = (req.session.enrollStash && req.session.enrollStash.leadId === lead.id) ? req.session.enrollStash : {};
    const today = todayIstanbul();
    const values = existing
      ? {
          program_id: existing.program_id, enroll_type: existing.enroll_type || '', term: existing.term,
          list_price: existing.list_price, discount_percent: Number(existing.discount_percent),
          extra_discount: Math.round((existing.discount_amount - (existing.list_price * existing.discount_percent) / 100) * 100) / 100,
          down_payment: existing.down_payment, installment_count: existing.installment_count,
          first_due_date: existing.first_due_date ? existing.first_due_date.toISOString().slice(0, 10) : nextMonth(today),
          payment_method: existing.payment_method, contract_no: existing.contract_no || '', notes: existing.notes || '', note: '',
        }
      : {
          program_id: lead.program_id, enroll_type: lead.enroll_type || '', term: E.defaultTerm(),
          // Bursluluk listesinden gelen "Burs Oranı" (ör. %50) varsa öneri olarak doldurulur
          discount_percent: burs(lead.extra), extra_discount: 0, down_payment: '', installment_count: 8,
          first_due_date: nextMonth(today), payment_method: 'note', contract_no: '', notes: '', note: stash.note || '',
        };
    await renderForm(req, res, lead, { values, existing });
  } catch (e) {
    next(e);
  }
});

function burs(extra) {
  if (!extra) return 0;
  const k = Object.keys(extra).find((x) => /burs|indirim/i.test(x));
  const n = k ? Number(String(extra[k]).replace(/[^\d.,]/g, '').replace(',', '.')) : 0;
  return n > 0 && n <= 100 ? n : 0;
}

router.post('/leads/:id/enroll', async (req, res, next) => {
  const u = req.user;
  try {
    const lead = await loadLead(req, res);
    if (!lead) return;
    const existing = await getEnrollment(lead.id);
    if (existing && !canEdit(u, existing)) return forbid(res, 'Kayıt bilgilerini yalnızca yönetici, şube müdürü veya kaydı giren kişi düzenleyebilir.');
    const b = req.body;
    const values = {
      program_id: Number(b.program_id) || null,
      enroll_type: b.enroll_type || '',
      term: String(b.term || '').trim(),
      list_price: b.list_price, discount_percent: b.discount_percent, extra_discount: b.extra_discount,
      down_payment: b.down_payment, installment_count: b.installment_count, first_due_date: b.first_due_date || '',
      payment_method: b.payment_method, contract_no: String(b.contract_no || '').trim(), notes: String(b.notes || '').trim(),
      note: String(b.note || '').trim(),
    };
    const errors = {};
    const list = E.parseMoney(values.list_price);
    const pct = values.discount_percent === '' || values.discount_percent === undefined ? 0 : Number(String(values.discount_percent).replace(',', '.'));
    const extra = E.parseMoney(values.extra_discount);
    const down = E.parseMoney(values.down_payment);
    const count = values.installment_count === '' || values.installment_count === undefined ? 0 : Number(values.installment_count);
    if (!(list > 0)) errors.list_price = 'Kayıt tutarını girin.';
    if (!(pct >= 0 && pct <= 100)) errors.discount_percent = 'İndirim oranı 0 ile 100 arasında olmalı.';
    if (!(extra >= 0)) errors.extra_discount = 'Ek indirim geçersiz.';
    if (!(down >= 0)) errors.down_payment = 'Peşinat geçersiz.';
    if (!(Number.isInteger(count) && count >= 0 && count <= E.MAX_INSTALLMENTS)) errors.installment_count = `Taksit sayısı 0 ile ${E.MAX_INSTALLMENTS} arasında olmalı.`;
    if (!values.term) errors.term = 'Eğitim dönemini girin.';
    if (!E.PAYMENT_METHODS.some((p) => p.key === values.payment_method)) errors.payment_method = 'Ödeme yöntemini seçin.';
    if (count > 0 && !/^\d{4}-\d{2}-\d{2}$/.test(values.first_due_date)) errors.first_due_date = 'İlk taksit tarihini seçin.';
    let plan = null;
    if (!Object.keys(errors).length) {
      plan = E.computePlan({ listPrice: list, discountPercent: pct, extraDiscount: extra, downPayment: down, count,
        firstDueDate: values.first_due_date, today: todayIstanbul() });
      if (plan.net < 0) errors.extra_discount = 'İndirim, kayıt tutarından büyük olamaz.';
      else if (down > plan.net) errors.down_payment = 'Peşinat net tutardan büyük olamaz.';
      else if (count === 0 && Math.abs(plan.net - down) > 0.009) errors.installment_count = 'Peşinat net tutara eşit değilse taksit sayısı girin.';
    }
    let program = null;
    if (values.program_id) {
      program = (await db.query('SELECT id, name FROM programs WHERE id = $1 AND organization_id = $2', [values.program_id, u.organization_id])).rows[0];
      if (!program) errors.program_id = 'Program geçersiz.';
    }
    if (values.enroll_type) {
      const t = C.ENROLL_TYPES.find((x) => x.key === values.enroll_type);
      if (!t) errors.enroll_type = 'Program türü geçersiz.';
      else if (t.yksOnly && !(program && C.isYksProgram(program.name))) errors.enroll_type = `"${t.label}" yalnızca YKS programında seçilebilir.`;
    }
    if (Object.keys(errors).length) return renderForm(req, res, lead, { values, errors, existing, status: 422 });

    const stash = (req.session.enrollStash && req.session.enrollStash.leadId === lead.id) ? req.session.enrollStash : null;
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      const params = [u.organization_id, lead.branch_id, lead.id, values.program_id, values.enroll_type || null, values.term, list, pct,
        plan.discountAmount, plan.net, down, count, count > 0 ? values.first_due_date : null, values.payment_method,
        values.contract_no || null, values.notes || null, lead.assigned_user_id, u.id];
      let enrollmentId;
      if (existing) {
        // Plan yeniden oluşturulur; ödenmiş taksiti olan kayıtta buna izin verilmez
        if (existing.installments.some((i) => i.status === 'paid')) {
          throw Object.assign(new Error('paid'), { userMessage: 'Ödenmiş taksiti olan kaydın planı değiştirilemez.' });
        }
        await client.query(
          `UPDATE enrollments SET program_id=$2, enroll_type=$3, term=$4, list_price=$5, discount_percent=$6, discount_amount=$7,
                  net_amount=$8, down_payment=$9, installment_count=$10, first_due_date=$11, payment_method=$12, contract_no=$13,
                  notes=$14, updated_at=now()
            WHERE id = $1`,
          [existing.id, ...params.slice(3, 16)]
        );
        enrollmentId = existing.id;
        await client.query('DELETE FROM installments WHERE enrollment_id = $1', [enrollmentId]);
        await client.query(
          `INSERT INTO interactions (organization_id, lead_id, user_id, status, note, kind) VALUES ($1,$2,$3,'enrolled',$4,'system')`,
          [u.organization_id, lead.id, u.id, `Kayıt bilgileri güncellendi: net ${E.fmtMoney(plan.net)}, ${count} taksit`]
        );
      } else {
        const { rows: [e] } = await client.query(
          `INSERT INTO enrollments (organization_id, branch_id, lead_id, program_id, enroll_type, term, list_price, discount_percent,
                                    discount_amount, net_amount, down_payment, installment_count, first_due_date, payment_method,
                                    contract_no, notes, consultant_id, created_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18) RETURNING id`,
          params
        );
        enrollmentId = e.id;
        const summary = `Kesin kayıt: ${program ? program.name : ''}${values.enroll_type ? ' · ' + C.enrollTypeLabel(values.enroll_type) : ''} · ` +
          `net ${E.fmtMoney(plan.net)}${down ? `, peşinat ${E.fmtMoney(down)}` : ''}${count ? `, ${count} taksit` : ''}`;
        const { rows: [ins] } = await client.query(
          `INSERT INTO interactions (organization_id, lead_id, user_id, status, note) VALUES ($1,$2,$3,'enrolled',$4) RETURNING id`,
          [u.organization_id, lead.id, u.id, values.note ? `${values.note}\n${summary}` : summary]
        );
        await client.query(
          `UPDATE leads SET status = 'enrolled', next_call_at = NULL, program_id = COALESCE($2, program_id),
                  enroll_type = COALESCE($3, enroll_type), updated_at = now() WHERE id = $1`,
          [lead.id, values.program_id, values.enroll_type || null]
        );
        await T.completeDueTasks(client, { leadId: lead.id, userId: u.id, interactionId: ins.id });
        await T.setReminderTask(client, { leadId: lead.id, dueAt: null, actorId: u.id });
        if (stash && stash.taskId) {
          await client.query(
            `UPDATE tasks SET status = 'done', completed_at = now(), interaction_id = $1, lead_id = $2
              WHERE id = $3 AND status = 'pending' AND organization_id = $4`,
            [ins.id, lead.id, stash.taskId, u.organization_id]
          );
        }
        await postEnrollment(client, lead.id);
      }
      for (const r of plan.rows) {
        await client.query(`INSERT INTO installments (enrollment_id, no, due_date, amount) VALUES ($1,$2,$3,$4)`,
          [enrollmentId, r.no, r.due_date, r.amount]);
      }
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      if (e.userMessage) return renderForm(req, res, lead, { values, errors: { form: e.userMessage }, existing, status: 422 });
      throw e;
    } finally {
      client.release();
    }
    delete req.session.enrollStash;
    req.session.flash = existing ? 'Kayıt bilgileri güncellendi.' : 'Kesin kayıt tamamlandı. 🎉';
    res.redirect(`/leads/${lead.id}`);
  } catch (e) {
    next(e);
  }
});

module.exports = router;
module.exports.canEdit = canEdit;
