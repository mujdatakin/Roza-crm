// Testler şemayı silip yeniden kurar: yalnızca adı _test ile biten veritabanında çalışsın.
const url = process.env.DATABASE_URL || '';
if (!/\/[^/?]+_test(\?|$)/.test(url)) {
  console.error('Testler sadece *_test veritabanında çalışır. "npm test" kullanın.');
  process.exit(1);
}
