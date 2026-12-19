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

-- v0.4: şubeler ve şube müdürü
CREATE TABLE IF NOT EXISTS branches (
  id              SERIAL PRIMARY KEY,
  organization_id INTEGER NOT NULL REFERENCES organizations(id),
  name            TEXT NOT NULL,
  active          BOOLEAN NOT NULL DEFAULT true,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (organization_id, name)
);
ALTER TABLE users ADD COLUMN IF NOT EXISTS branch_id INTEGER REFERENCES branches(id);   -- yöneticide boş (tüm şubeler)
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;
ALTER TABLE users ADD CONSTRAINT users_role_check CHECK (role IN ('admin', 'manager', 'consultant'));
ALTER TABLE leads ADD COLUMN IF NOT EXISTS branch_id INTEGER REFERENCES branches(id);
ALTER TABLE leads ALTER COLUMN assigned_user_id DROP NOT NULL;   -- boş = şube havuzunda, müdür dağıtacak
CREATE INDEX IF NOT EXISTS leads_org_branch_idx ON leads (organization_id, branch_id, assigned_user_id);

-- Şubesi olmayan kurumlara "Merkez" şubesi aç, mevcut kayıtları oraya bağla.
INSERT INTO branches (organization_id, name)
  SELECT o.id, 'Merkez' FROM organizations o
   WHERE NOT EXISTS (SELECT 1 FROM branches b WHERE b.organization_id = o.id)
     AND EXISTS (SELECT 1 FROM users u WHERE u.organization_id = o.id AND u.role <> 'admin');
UPDATE users u SET branch_id = (SELECT min(id) FROM branches b WHERE b.organization_id = u.organization_id)
 WHERE u.branch_id IS NULL AND u.role <> 'admin';
UPDATE leads l SET branch_id = COALESCE(
    (SELECT u.branch_id FROM users u WHERE u.id = l.assigned_user_id),
    (SELECT min(id) FROM branches b WHERE b.organization_id = l.organization_id))
 WHERE l.branch_id IS NULL;
ALTER TABLE import_batches ADD COLUMN IF NOT EXISTS branch_id INTEGER REFERENCES branches(id);  -- boş = şube dosyadaki sütundan

-- v0.5: haber akışı (tüm şubeler)
CREATE TABLE IF NOT EXISTS posts (
  id              SERIAL PRIMARY KEY,
  organization_id INTEGER NOT NULL REFERENCES organizations(id),
  branch_id       INTEGER REFERENCES branches(id),     -- boş = tüm şubeler
  author_id       INTEGER REFERENCES users(id),        -- boş = sistem (otomatik)
  kind            TEXT NOT NULL CHECK (kind IN ('enrollment', 'announcement')),
  tag             TEXT,                                -- duyurularda: general | price | campaign
  title           TEXT,
  body            TEXT NOT NULL,
  pinned          BOOLEAN NOT NULL DEFAULT false,
  lead_id         INTEGER REFERENCES leads(id),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  deleted_at      TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS posts_org_idx ON posts (organization_id, created_at DESC);
-- Bir aday için tek kayıt duyurusu
CREATE UNIQUE INDEX IF NOT EXISTS posts_enrollment_uq ON posts (lead_id) WHERE kind = 'enrollment';
ALTER TABLE users ADD COLUMN IF NOT EXISTS feed_seen_at TIMESTAMPTZ;
-- v0.6: düz mesaj (tebrik, motivasyon vb.)
ALTER TABLE posts DROP CONSTRAINT IF EXISTS posts_kind_check;
ALTER TABLE posts ADD CONSTRAINT posts_kind_check CHECK (kind IN ('enrollment', 'announcement', 'message'));
-- v0.7: danışmanların akışa mesaj yazma yetkisi (yönetici kişi bazında kapatabilir)
ALTER TABLE users ADD COLUMN IF NOT EXISTS can_post_feed BOOLEAN NOT NULL DEFAULT true;

-- v0.8: görevler (arama görevleri)
CREATE TABLE IF NOT EXISTS tasks (
  id                 SERIAL PRIMARY KEY,
  organization_id    INTEGER NOT NULL REFERENCES organizations(id),
  branch_id          INTEGER REFERENCES branches(id),
  assigned_user_id   INTEGER NOT NULL REFERENCES users(id),
  created_by_user_id INTEGER NOT NULL REFERENCES users(id),
  lead_id            INTEGER REFERENCES leads(id),   -- boşsa aday henüz kayıtlı değil
  lead_name          TEXT,
  phone              TEXT,
  program_id         INTEGER REFERENCES programs(id),
  due_at             TIMESTAMPTZ NOT NULL,
  description        TEXT,
  source             TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'reminder')),
  status             TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'done', 'cancelled')),
  completed_at       TIMESTAMPTZ,
  interaction_id     INTEGER REFERENCES interactions(id),
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS tasks_user_idx ON tasks (assigned_user_id, status, due_at);
CREATE INDEX IF NOT EXISTS tasks_lead_idx ON tasks (lead_id, status);

-- v0.9: kesin kayıt bilgileri ve taksit planı
CREATE TABLE IF NOT EXISTS enrollments (
  id                SERIAL PRIMARY KEY,
  organization_id   INTEGER NOT NULL REFERENCES organizations(id),
  branch_id         INTEGER REFERENCES branches(id),
  lead_id           INTEGER NOT NULL UNIQUE REFERENCES leads(id),
  program_id        INTEGER REFERENCES programs(id),
  enroll_type       TEXT,
  term              TEXT NOT NULL,                 -- eğitim dönemi, ör. 2026-2027
  list_price        NUMERIC(12,2) NOT NULL,
  discount_percent  NUMERIC(5,2) NOT NULL DEFAULT 0,  -- burs / indirim oranı
  discount_amount   NUMERIC(12,2) NOT NULL DEFAULT 0, -- oran + ek indirim toplamı (TL)
  net_amount        NUMERIC(12,2) NOT NULL,
  down_payment      NUMERIC(12,2) NOT NULL DEFAULT 0,
  installment_count INTEGER NOT NULL DEFAULT 0,
  first_due_date    DATE,
  payment_method    TEXT NOT NULL,
  contract_no       TEXT,
  notes             TEXT,
  consultant_id     INTEGER REFERENCES users(id),
  created_by        INTEGER NOT NULL REFERENCES users(id),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS installments (
  id            SERIAL PRIMARY KEY,
  enrollment_id INTEGER NOT NULL REFERENCES enrollments(id) ON DELETE CASCADE,
  no            INTEGER NOT NULL,                -- 0 = peşinat
  due_date      DATE NOT NULL,
  amount        NUMERIC(12,2) NOT NULL,
  status        TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'paid')),
  paid_at       TIMESTAMPTZ,
  UNIQUE (enrollment_id, no)
);

-- v0.10: şube ili ve türü; kullanıcı birden fazla şubeye bağlanabilir (users.branch_id = ana şube)
ALTER TABLE branches ADD COLUMN IF NOT EXISTS city TEXT;
ALTER TABLE branches ADD COLUMN IF NOT EXISTS type TEXT;
ALTER TABLE branches DROP CONSTRAINT IF EXISTS branches_type_check;
ALTER TABLE branches ADD CONSTRAINT branches_type_check CHECK (type IS NULL OR type IN ('dershane', 'okul'));
CREATE TABLE IF NOT EXISTS user_branches (
  user_id   INTEGER NOT NULL REFERENCES users(id),
  branch_id INTEGER NOT NULL REFERENCES branches(id),
  PRIMARY KEY (user_id, branch_id)
);
INSERT INTO user_branches (user_id, branch_id)
  SELECT id, branch_id FROM users WHERE branch_id IS NOT NULL ON CONFLICT DO NOTHING;

-- v0.11: kardeş kaydı (yönetici gerekçeyle aynı numarayla ikinci aday açabilir)
ALTER TABLE leads ADD COLUMN IF NOT EXISTS sibling_of INTEGER REFERENCES leads(id);
ALTER TABLE leads ADD COLUMN IF NOT EXISTS sibling_reason TEXT;
ALTER TABLE leads DROP CONSTRAINT IF EXISTS leads_organization_id_phone_key;
CREATE UNIQUE INDEX IF NOT EXISTS leads_org_phone_primary_uq ON leads (organization_id, phone) WHERE sibling_of IS NULL;

-- v0.11: giriş güvenliği — hatalı deneme kilidi, şifre sıfırlama bağlantısı, iki adımlı doğrulama (TOTP)
ALTER TABLE users ADD COLUMN IF NOT EXISTS failed_logins INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN IF NOT EXISTS locked_until TIMESTAMPTZ;
ALTER TABLE users ADD COLUMN IF NOT EXISTS totp_secret TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS totp_enabled BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE users ADD COLUMN IF NOT EXISTS totp_last_step BIGINT;
CREATE TABLE IF NOT EXISTS password_resets (
  id          SERIAL PRIMARY KEY,
  user_id     INTEGER NOT NULL REFERENCES users(id),
  token_hash  TEXT NOT NULL UNIQUE,
  expires_at  TIMESTAMPTZ NOT NULL,
  used_at     TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- v0.11: başvuru kaynakları tabloda (yönetici düzenler, pasife alır, silinmez)
CREATE TABLE IF NOT EXISTS sources (
  id              SERIAL PRIMARY KEY,
  organization_id INTEGER NOT NULL REFERENCES organizations(id),
  key             TEXT NOT NULL,
  name            TEXT NOT NULL,
  active          BOOLEAN NOT NULL DEFAULT true,
  sort            INTEGER NOT NULL DEFAULT 100,
  UNIQUE (organization_id, key)
);
CREATE UNIQUE INDEX IF NOT EXISTS sources_org_name_uq ON sources (organization_id, lower(name));

-- v0.11: KVKK — aydınlatma kaydı, ticari ileti izni, anonimleştirme, erişim kaydı
ALTER TABLE leads ADD COLUMN IF NOT EXISTS kvkk_informed_at TIMESTAMPTZ;
ALTER TABLE leads ADD COLUMN IF NOT EXISTS kvkk_channel TEXT;
ALTER TABLE leads ADD COLUMN IF NOT EXISTS marketing_consent BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE leads ADD COLUMN IF NOT EXISTS marketing_consent_at TIMESTAMPTZ;
ALTER TABLE leads ADD COLUMN IF NOT EXISTS anonymized_at TIMESTAMPTZ;
CREATE TABLE IF NOT EXISTS access_logs (
  id              BIGSERIAL PRIMARY KEY,
  organization_id INTEGER NOT NULL REFERENCES organizations(id),
  user_id         INTEGER REFERENCES users(id),
  lead_id         INTEGER REFERENCES leads(id),
  action          TEXT NOT NULL,          -- view | export | anonymize | list_export
  ip              TEXT,
  at              TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS access_logs_lead_idx ON access_logs (lead_id, at DESC);
CREATE INDEX IF NOT EXISTS access_logs_user_idx ON access_logs (user_id, at DESC);

-- v0.13: veli telefonu zorunlu ve mükerrer kontrolünün anahtarı (leads.phone artık veli cep telefonu);
-- öğrenci telefonu opsiyonel. Yabancı dil sınavında hazırlanılan dil.
ALTER TABLE leads ADD COLUMN IF NOT EXISTS student_phone TEXT;
ALTER TABLE leads ADD COLUMN IF NOT EXISTS exam_language TEXT;
-- v0.13: program türleri Yabancı Dil Sınavı, LGS, YKS, Okul Sınavlarına Hazırlık (bir kez, mevcut kurumlarda):
-- "Dil Kursu" yeniden adlandırılır, "Mesleki Eğitim" pasife alınır (silinmez; eski adaylarda görünmeye devam eder).
UPDATE programs p SET name = 'Yabancı Dil Sınavı'
 WHERE p.name = 'Dil Kursu'
   AND NOT EXISTS (SELECT 1 FROM programs x WHERE x.organization_id = p.organization_id AND x.name IN ('Okul Sınavlarına Hazırlık', 'Yabancı Dil Sınavı'));
UPDATE programs p SET active = false
 WHERE p.name = 'Mesleki Eğitim'
   AND NOT EXISTS (SELECT 1 FROM programs x WHERE x.organization_id = p.organization_id AND x.name = 'Okul Sınavlarına Hazırlık');
INSERT INTO programs (organization_id, name)
  SELECT o.id, n.name FROM organizations o CROSS JOIN unnest(ARRAY['Yabancı Dil Sınavı', 'LGS', 'YKS', 'Okul Sınavlarına Hazırlık']) AS n(name)
   WHERE EXISTS (SELECT 1 FROM programs x WHERE x.organization_id = o.id)
     AND NOT EXISTS (SELECT 1 FROM programs x WHERE x.organization_id = o.id AND x.name = 'Okul Sınavlarına Hazırlık')
  ON CONFLICT DO NOTHING;
