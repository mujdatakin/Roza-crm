// Kesin kayıt hesapları
const db = require('./db');
const PAYMENT_METHODS = [
  { key: 'cash', label: 'Nakit' },
  { key: 'card', label: 'Kredi Kartı' },
  { key: 'transfer', label: 'Havale / EFT' },
  { key: 'note', label: 'Senet' },
  { key: 'mixed', label: 'Karma' },
];
const paymentLabel = (k) => (PAYMENT_METHODS.find((p) => p.key === k) || { label: k }).label;
const MAX_INSTALLMENTS = 36;

// Eğitim dönemi: Haziran ve sonrası -> bu yıl-gelecek yıl
function defaultTerm(now = new Date()) {
  const y = now.getFullYear();
  return now.getMonth() >= 5 ? `${y}-${y + 1}` : `${y - 1}-${y}`;
}

// "60.000", "60000,50", "60.000,50 TL" -> 60000.5 ; geçersizse NaN
function parseMoney(v) {
  if (v === null || v === undefined || String(v).trim() === '') return 0;
  let s = String(v).replace(/[^\d.,-]/g, '');
  if (!s) return NaN;
  if (s.includes(',')) s = s.replace(/\./g, '').replace(',', '.');
  else if (/^\d{1,3}(\.\d{3})+$/.test(s)) s = s.replace(/\./g, '');
  const n = Number(s);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : NaN;
}

const toKurus = (n) => Math.round(n * 100);

// Aylık eşit taksit; kuruş farkı son taksite eklenir. Ay sonunu aşan günler ayın son gününe çekilir.
function computePlan({ listPrice, discountPercent, extraDiscount, downPayment, count, firstDueDate, today }) {
  const pctDiscount = Math.round(listPrice * discountPercent) / 100;
  const discountAmount = Math.round((pctDiscount + extraDiscount) * 100) / 100;
  const net = Math.round((listPrice - discountAmount) * 100) / 100;
  const rows = [];
  if (downPayment > 0) rows.push({ no: 0, due_date: today, amount: downPayment });
  const rest = toKurus(net) - toKurus(downPayment);
  if (count > 0 && rest > 0) {
    const base = Math.floor(rest / count);
    const [y, m, d] = firstDueDate.split('-').map(Number);
    for (let i = 0; i < count; i++) {
      const last = new Date(Date.UTC(y, m - 1 + i + 1, 0)).getUTCDate();
      const dt = new Date(Date.UTC(y, m - 1 + i, Math.min(d, last)));
      const amt = i === count - 1 ? rest - base * (count - 1) : base;
      rows.push({ no: i + 1, due_date: dt.toISOString().slice(0, 10), amount: amt / 100 });
    }
  }
  return { discountAmount, net, rows };
}

const fmtMoney = (n) =>
  new Intl.NumberFormat('tr-TR', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(Number(n || 0)) + ' ₺';

async function getEnrollment(leadId) {
  const { rows: [e] } = await db.query(
    `SELECT e.*, p.name AS program_name, c.full_name AS consultant_name, cb.full_name AS creator_name
       FROM enrollments e
       LEFT JOIN programs p ON p.id = e.program_id
       LEFT JOIN users c ON c.id = e.consultant_id
       JOIN users cb ON cb.id = e.created_by
      WHERE e.lead_id = $1`,
    [leadId]
  );
  if (!e) return null;
  e.installments = (await db.query(`SELECT * FROM installments WHERE enrollment_id = $1 ORDER BY no`, [e.id])).rows;
  return e;
}


module.exports = { getEnrollment, PAYMENT_METHODS, paymentLabel, MAX_INSTALLMENTS, defaultTerm, parseMoney, computePlan, fmtMoney };
