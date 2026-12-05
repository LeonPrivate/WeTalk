ALTER TABLE users ADD COLUMN password_hash TEXT;
ALTER TABLE users ADD COLUMN avatar_data TEXT;

ALTER TABLE verification_codes RENAME TO verification_codes_v1;
CREATE TABLE verification_codes (
  email TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL,
  intent TEXT NOT NULL CHECK(intent IN ('signup', 'login', 'reset')),
  expires_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_sent_at INTEGER NOT NULL
);
INSERT INTO verification_codes(email,code_hash,intent,expires_at,attempts,last_sent_at)
SELECT email,code_hash,intent,expires_at,attempts,last_sent_at FROM verification_codes_v1;
DROP TABLE verification_codes_v1;

CREATE TABLE contact_notes (
  owner_id TEXT NOT NULL REFERENCES users(id),
  contact_id TEXT NOT NULL REFERENCES users(id),
  note TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(owner_id,contact_id),
  CHECK(owner_id != contact_id)
);
