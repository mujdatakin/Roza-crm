-- Roza CRM şeması. Her iş tablosu organization_id taşır (çok kurumlu yapı için).
-- Tekrar çalıştırılabilir (IF NOT EXISTS).

CREATE TABLE IF NOT EXISTS organizations (
  id            SERIAL PRIMARY KEY,
  name          TEXT NOT NULL,
  slug          TEXT NOT NULL UNIQUE,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS users (
  id              SERIAL PRIMARY KEY,
  organization_id INTEGER NOT NULL REFERENCES organizations(id),
  full_name       TEXT NOT NULL,
  email           TEXT NOT NULL,
  username        TEXT,
  password_hash   TEXT NOT NULL,
  role            TEXT NOT NULL CHECK (role IN ('admin', 'consultant')),
  status          TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'passive')),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Giriş e-posta/kullanıcı adı ile yapıldığı için şimdilik tüm sistemde benzersiz.
CREATE UNIQUE INDEX IF NOT EXISTS users_email_uq ON users (lower(email));
CREATE UNIQUE INDEX IF NOT EXISTS users_username_uq ON users (lower(username)) WHERE username IS NOT NULL;
CREATE INDEX IF NOT EXISTS users_org_idx ON users (organization_id);

-- Yöneticinin düzenleyebildiği eğitim programları (YKS, LGS, ...)
CREATE TABLE IF NOT EXISTS programs (
  id              SERIAL PRIMARY KEY,
  organization_id INTEGER NOT NULL REFERENCES organizations(id),
  name            TEXT NOT NULL,
  active          BOOLEAN NOT NULL DEFAULT true,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (organization_id, name)
);

CREATE TABLE IF NOT EXISTS leads (
  id                 SERIAL PRIMARY KEY,
  organization_id    INTEGER NOT NULL REFERENCES organizations(id),
  full_name          TEXT NOT NULL,
  phone              TEXT NOT NULL,           -- normalize: 905321234567
  email              TEXT,
  program_id         INTEGER REFERENCES programs(id),
  source             TEXT NOT NULL,
  status             TEXT NOT NULL,
  assigned_user_id   INTEGER NOT NULL REFERENCES users(id),
  created_by_user_id INTEGER NOT NULL REFERENCES users(id),
  next_call_at       TIMESTAMPTZ,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- Mükerrer kayıt koruması: aynı kurumda aynı telefon iki kez olamaz.
  UNIQUE (organization_id, phone)
);
CREATE INDEX IF NOT EXISTS leads_org_assigned_idx ON leads (organization_id, assigned_user_id);

-- Görüşme geçmişi: kayıtlar silinmez, sadece eklenir.
CREATE TABLE IF NOT EXISTS interactions (
  id              SERIAL PRIMARY KEY,
  organization_id INTEGER NOT NULL REFERENCES organizations(id),
  lead_id         INTEGER NOT NULL REFERENCES leads(id),
  user_id         INTEGER NOT NULL REFERENCES users(id),
  occurred_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  status          TEXT NOT NULL,
  note            TEXT,
  next_call_at    TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS interactions_lead_idx ON interactions (lead_id, occurred_at DESC);

-- connect-pg-simple oturum tablosu
CREATE TABLE IF NOT EXISTS session (
  sid    VARCHAR NOT NULL PRIMARY KEY,
  sess   JSON NOT NULL,
  expire TIMESTAMP(6) NOT NULL
);
CREATE INDEX IF NOT EXISTS session_expire_idx ON session (expire);

-- v0.2: öğrenci / veli bilgileri
ALTER TABLE leads ADD COLUMN IF NOT EXISTS parent_name  TEXT;
ALTER TABLE leads ADD COLUMN IF NOT EXISTS grade        TEXT;  -- '1'..'12' veya 'graduate'
ALTER TABLE leads ADD COLUMN IF NOT EXISTS yks_field    TEXT;  -- 'say' | 'ea' | 'soz' (sadece YKS)
ALTER TABLE leads ADD COLUMN IF NOT EXISTS enroll_type  TEXT;  -- 'tyt_only' | 'yks_full' | 'specific_lessons' | 'private_lesson'
ALTER TABLE leads ADD COLUMN IF NOT EXISTS lessons      TEXT;  -- belirli ders / birebir için ders adları

-- v0.3: toplu içe aktarma (bursluluk sınavı listeleri vb.)
CREATE TABLE IF NOT EXISTS import_batches (
  id               SERIAL PRIMARY KEY,
  organization_id  INTEGER NOT NULL REFERENCES organizations(id),
  name             TEXT NOT NULL,
  file_name        TEXT,
  status           TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'done')),
  headers          JSONB,
  rows             JSONB,           -- taslak aşamasında ham satırlar; işlendikten sonra silinir
  report           JSONB,           -- hatalı/mükerrer satırlar, dağıtım özeti
  total_count      INTEGER,
  created_count    INTEGER,
  duplicate_count  INTEGER,
  invalid_count    INTEGER,
  created_by       INTEGER NOT NULL REFERENCES users(id),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  processed_at     TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS import_batches_org_idx ON import_batches (organization_id, created_at DESC);
ALTER TABLE leads ADD COLUMN IF NOT EXISTS import_batch_id INTEGER REFERENCES import_batches(id);
ALTER TABLE leads ADD COLUMN IF NOT EXISTS extra JSONB;   -- dosyadaki eşleşmeyen sütunlar (okul, puan, ...)
CREATE INDEX IF NOT EXISTS leads_batch_idx ON leads (import_batch_id);
-- 'note' = danışman görüşmesi, 'system' = otomatik kayıt (içe aktarma, danışman ataması)
ALTER TABLE interactions ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'note';
