const db = require('./src/db');
const { createApp } = require('./src/app');

const port = Number(process.env.PORT) || 3000;
db.migrate()
  .then(() => createApp().listen(port, () => console.log(`Roza CRM http://localhost:${port}`)))
  .catch((e) => { console.error(e); process.exit(1); });
