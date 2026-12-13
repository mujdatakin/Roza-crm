// KVKK saklama süresi: kesin kayıt olmayan ve RETENTION_YEARS (varsayılan 2) yıldır hareketsiz adayları anonimleştirir.
// Sunucuda günde bir kez çalıştırın (ör. cron: 0 3 * * * cd /srv/roza-crm && npm run retention).
const db = require('../src/db');
const K = require('../src/kvkk');

K.anonymizeExpired()
  .then((n) => { console.log(`${n} aday anonimleştirildi (saklama süresi ${K.RETENTION_YEARS} yıl).`); return db.pool.end(); })
  .catch((e) => { console.error(e); process.exit(1); });
