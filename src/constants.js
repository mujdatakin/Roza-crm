// Sabit listeler. Programlar veritabanında (yönetici düzenler); bunlar kodda.

const STATUSES = [
  { key: 'new', label: 'Yeni Kayıt' },
  { key: 'informed', label: 'Bilgi Verildi / Düşünüyor' },
  { key: 'call_again', label: 'Tekrar Aranacak' },
  { key: 'appointment', label: 'Randevu Verildi' },
  { key: 'enrolled', label: 'Kesin Kayıt Oldu' },
  { key: 'negative', label: 'Olumsuz' },
];

const SOURCES = [
  { key: 'walk_in', label: 'Kuruma Geldi' },
  { key: 'phone', label: 'Telefonla Aradı' },
  { key: 'instagram_web', label: 'Instagram / Web Formu' },
  { key: 'referral', label: 'Referans' },
  { key: 'scholarship_exam', label: 'Bursluluk Sınavı' },
  { key: 'fair', label: 'Fuar / Etkinlik' },
  { key: 'other', label: 'Diğer' },
];

const GRADES = [
  ...Array.from({ length: 12 }, (_, i) => ({ key: String(i + 1), label: `${i + 1}. Sınıf` })),
  { key: 'graduate', label: 'Mezun' },
];

const YKS_FIELDS = [
  { key: 'say', label: 'Sayısal (SAY)' },
  { key: 'ea', label: 'Eşit Ağırlık (EA)' },
  { key: 'soz', label: 'Sözel (SÖZ)' },
];

// yksOnly: sadece YKS programında seçilebilir
const ENROLL_TYPES = [
  { key: 'tyt_only', label: 'Sadece TYT', yksOnly: true },
  { key: 'yks_full', label: 'YKS Programı (TYT + AYT)', yksOnly: true },
  { key: 'specific_lessons', label: 'Belirli Dersler' },
  { key: 'private_lesson', label: 'Birebir Ders' },
];
const needsLessons = (k) => k === 'specific_lessons' || k === 'private_lesson';

// Program adında "YKS" geçiyorsa YKS'ye özel alanlar açılır.
const isYksProgram = (name) => /yks/i.test(name || '');

// KVKK aydınlatmasının yapıldığı kanal
const KVKK_CHANNELS = [
  { key: 'face', label: 'Yüz yüze (yazılı form)' },
  { key: 'phone', label: 'Telefon (sözlü)' },
  { key: 'web', label: 'Web formu' },
  { key: 'sms', label: 'SMS bağlantısı' },
  { key: 'email', label: 'E-posta' },
];

const DEFAULT_PROGRAMS = ['YKS', 'LGS', 'Dil Kursu', 'Mesleki Eğitim'];

const label = (list, key) => (list.find((x) => x.key === key) || { label: key }).label;

module.exports = {
  STATUSES,
  SOURCES,
  GRADES,
  YKS_FIELDS,
  ENROLL_TYPES,
  needsLessons,
  isYksProgram,
  gradeLabel: (k) => label(GRADES, k),
  yksFieldLabel: (k) => label(YKS_FIELDS, k),
  enrollTypeLabel: (k) => label(ENROLL_TYPES, k),
  DEFAULT_PROGRAMS,
  KVKK_CHANNELS,
  kvkkChannelLabel: (k) => label(KVKK_CHANNELS, k),
  statusLabel: (k) => label(STATUSES, k),
  sourceLabel: (k) => label(SOURCES, k),
  isStatus: (k) => STATUSES.some((s) => s.key === k),
  isSource: (k) => SOURCES.some((s) => s.key === k),
};
