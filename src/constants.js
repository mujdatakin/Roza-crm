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
  { key: 'other', label: 'Diğer' },
];

const DEFAULT_PROGRAMS = ['YKS', 'LGS', 'Dil Kursu', 'Mesleki Eğitim'];

const label = (list, key) => (list.find((x) => x.key === key) || { label: key }).label;

module.exports = {
  STATUSES,
  SOURCES,
  DEFAULT_PROGRAMS,
  statusLabel: (k) => label(STATUSES, k),
  sourceLabel: (k) => label(SOURCES, k),
  isStatus: (k) => STATUSES.some((s) => s.key === k),
  isSource: (k) => SOURCES.some((s) => s.key === k),
};
