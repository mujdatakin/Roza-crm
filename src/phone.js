// Türkiye telefon numaralarını tek biçime çevirir: 90 + 10 hane (ör. 905321234567).
// "0532 123 45 67", "+90 532 123 4567", "5321234567" hepsi aynı sonucu verir.
// Geçersizse null döner.
function normalizePhone(input) {
  if (!input) return null;
  let d = String(input).replace(/\D/g, '');
  if (d.startsWith('0090')) d = d.slice(4);
  else if (d.length === 12 && d.startsWith('90')) d = d.slice(2);
  else if (d.length === 11 && d.startsWith('0')) d = d.slice(1);
  if (d.length !== 10 || d.startsWith('0')) return null;
  return '90' + d;
}

// 905321234567 -> 0532 123 45 67
function formatPhone(normalized) {
  if (!normalized || normalized.length !== 12) return normalized || '';
  const d = normalized.slice(2);
  return `0${d.slice(0, 3)} ${d.slice(3, 6)} ${d.slice(6, 8)} ${d.slice(8)}`;
}

module.exports = { normalizePhone, formatPhone };
