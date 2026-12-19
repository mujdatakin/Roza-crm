// Excel/CSV dosyasını okuyup aday satırlarına çevirir.
const readXlsx = require('read-excel-file/node').default;
const C = require('./constants');
const { normalizePhone } = require('./phone');

const MAX_ROWS = 20000;

// Kullanıcıya gösterilebilir hata
class ImportError extends Error {}

// Eşleştirilebilecek alanlar
const TARGETS = [
  { key: 'full_name', label: 'Öğrenci Ad Soyad' },
  { key: 'first_name', label: 'Öğrenci Adı' },
  { key: 'last_name', label: 'Öğrenci Soyadı' },
  { key: 'phone', label: 'Veli Cep Telefonu *' },
  { key: 'student_phone', label: 'Öğrenci Cep Telefonu' },
  { key: 'parent_name', label: 'Veli Ad Soyad' },
  { key: 'email', label: 'E-posta' },
  { key: 'grade', label: 'Sınıf' },
  { key: 'program', label: 'Program' },
  { key: 'yks_field', label: 'YKS Alanı' },
  { key: 'note', label: 'Not' },
  { key: 'branch', label: 'Şube' },
];

const trLower = (s) => String(s || '').toLocaleLowerCase('tr-TR').trim();

// Başlığa göre tahmini eşleştirme
function guessTarget(header) {
  const h = trLower(header).replace(/[^a-zçğıöşü0-9 ]/g, ' ').replace(/\s+/g, ' ');
  // Telefon: "veli tel" ve tek başına "telefon" veli telefonudur; "öğrenci tel" öğrenci telefonudur.
  if (/veli/.test(h)) return /tel|gsm|cep/.test(h) ? 'phone' : 'parent_name';
  if (/tel|gsm|cep/.test(h)) return /öğrenci|ogrenci/.test(h) ? 'student_phone' : 'phone';
  if (/e ?posta|mail/.test(h)) return 'email';
  if (/sınıf|sinif|kademe/.test(h)) return 'grade';
  if (/program|kurs/.test(h)) return 'program';
  if (/^alan|puan türü|puan turu/.test(h)) return 'yks_field';
  if (/not|açıklama|aciklama/.test(h)) return 'note';
  if (/şube|sube/.test(h)) return 'branch';
  if (/soyad/.test(h) && /ad[ıi]? ?soyad|ad soyad/.test(h)) return 'full_name';
  if (/soyad/.test(h)) return 'last_name';
  if (/isim|öğrenci|ogrenci|^ad[ıi]?$|^ad[ıi]? /.test(h)) return 'first_name';
  return '';
}

function guessMapping(headers) {
  const used = new Set();
  const mapping = headers.map((h) => {
    const t = guessTarget(h);
    if (!t || used.has(t)) return '';
    used.add(t);
    return t;
  });
  // Sadece "Ad" sütunu varsa ve soyad yoksa, onu tam ad say.
  if (mapping.includes('first_name') && !mapping.includes('last_name') && !mapping.includes('full_name')) {
    mapping[mapping.indexOf('first_name')] = 'full_name';
  }
  return mapping;
}

function decodeText(buf) {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf).replace(/^﻿/, '');
  } catch {
    return new TextDecoder('windows-1254').decode(buf); // Türkçe Excel'in CSV kodlaması
  }
}

function parseCsv(text) {
  const firstLine = text.split(/\r?\n/, 1)[0];
  const delim = (firstLine.match(/;/g) || []).length > (firstLine.match(/,/g) || []).length ? ';' : (firstLine.includes('\t') ? '\t' : ',');
  const rows = [];
  let row = [], cell = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') q = false;
      else cell += ch;
    } else if (ch === '"') q = true;
    else if (ch === delim) { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cell); rows.push(row); row = []; cell = '';
    } else cell += ch;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

const cellText = (v) => {
  if (v === null || v === undefined) return '';
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  return String(v).trim();
};

// -> { headers: [...], rows: [[...], ...] }
async function parseFile(buffer, fileName) {
  let table;
  if (/\.xlsx$/i.test(fileName)) {
    const sheets = await readXlsx(buffer);
    table = (sheets[0] && sheets[0].data) || [];
  } else if (/\.(csv|txt)$/i.test(fileName)) {
    table = parseCsv(decodeText(buffer));
  } else {
    throw new ImportError('Desteklenen dosya türleri: .xlsx ve .csv (eski .xls dosyasını Excel\'de "Farklı Kaydet > .xlsx" ile çevirin).');
  }
  table = table.map((r) => r.map(cellText)).filter((r) => r.some((c) => c !== ''));
  if (table.length < 2) throw new ImportError('Dosyada başlık satırı ve en az bir veri satırı olmalı.');
  if (table.length - 1 > MAX_ROWS) throw new ImportError(`Bir dosyada en fazla ${MAX_ROWS} satır yüklenebilir.`);
  const headers = table[0].map((h, i) => h || `Sütun ${i + 1}`);
  const rows = table.slice(1).map((r) => headers.map((_, i) => r[i] || ''));
  return { headers, rows };
}

function parseGrade(v) {
  const s = trLower(v);
  if (!s) return null;
  if (/mezun/.test(s)) return 'graduate';
  const m = s.match(/\b(1[0-2]|[1-9])\b/);
  return m ? m[1] : null;
}

function parseYksField(v) {
  const s = trLower(v);
  if (!s) return null;
  if (/say/.test(s)) return 'say';
  if (/ea|eşit|esit/.test(s)) return 'ea';
  if (/söz|soz/.test(s)) return 'soz';
  return null;
}

// Satırları aday nesnelerine çevirir. programs: [{id, name}]
function buildCandidates({ headers, rows, mapping, programs, defaultProgramId, branches = [], defaultBranchId = null }) {
  const valid = [];
  const invalid = [];
  const byName = new Map(programs.map((p) => [trLower(p.name), p]));
  const branchByName = new Map(branches.map((b) => [trLower(b.name), b]));
  const idx = (key) => mapping.indexOf(key);
  rows.forEach((r, i) => {
    const rowNo = i + 2; // Excel satır numarası (1 = başlık)
    const get = (key) => (idx(key) >= 0 ? r[idx(key)] : '');
    const fullName = get('full_name') || [get('first_name'), get('last_name')].filter(Boolean).join(' ');
    const phoneRaw = get('phone');
    const phone = normalizePhone(phoneRaw);
    const reasons = [];
    if (!fullName.trim()) reasons.push('Ad soyad boş');
    if (!phoneRaw) reasons.push('Veli telefonu boş');
    else if (!phone) reasons.push(`Veli telefonu geçersiz (${phoneRaw})`);
    const studentPhoneRaw = get('student_phone');
    const studentPhone = studentPhoneRaw ? normalizePhone(studentPhoneRaw) : null;
    let branchId = defaultBranchId;
    if (!branchId) {
      const bName = get('branch');
      const br = branchByName.get(trLower(bName)) || branchByName.get(trLower(bName).replace(/\s*şubesi$/, ''));
      if (br) branchId = br.id;
      else reasons.push(bName ? `Şube bulunamadı (${bName})` : 'Şube boş');
    }
    if (reasons.length) return invalid.push({ row: rowNo, name: fullName, phone: phoneRaw, reason: reasons.join(', ') });

    let program = null;
    const pName = get('program');
    if (pName) program = byName.get(trLower(pName)) || null;
    const programId = program ? program.id : defaultProgramId || null;
    const programName = program ? program.name : (programs.find((p) => p.id === programId) || {}).name;
    const extra = {};
    headers.forEach((h, j) => {
      if (!mapping[j] && r[j]) extra[h] = r[j];
    });
    if (pName && !program) extra['Program (dosyada)'] = pName;
    // Geçersiz öğrenci telefonu satırı düşürmez, ek bilgi olarak saklanır
    if (studentPhoneRaw && !studentPhone) extra['Öğrenci telefonu (dosyada)'] = studentPhoneRaw;
    const email = get('email');
    valid.push({
      row: rowNo,
      full_name: fullName.replace(/\s+/g, ' ').trim(),
      phone,
      student_phone: studentPhone,
      parent_name: get('parent_name') || null,
      email: email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : null,
      grade: parseGrade(get('grade')),
      program_id: programId,
      yks_field: C.isYksProgram(programName) ? parseYksField(get('yks_field')) : null,
      note: get('note') || null,
      branch_id: branchId,
      extra: Object.keys(extra).length ? extra : null,
    });
  });
  return { valid, invalid };
}

// Yeni adayları danışmanlara sırayla (eşit) dağıtır. Mevcut yük dikkate alınmaz.
function distribute(count, userIds) {
  return Array.from({ length: count }, (_, i) => userIds[i % userIds.length]);
}

module.exports = { ImportError, TARGETS, guessMapping, parseFile, buildCandidates, distribute, parseGrade, parseYksField, parseCsv, MAX_ROWS };
