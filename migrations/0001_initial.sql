CREATE TABLE users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  public_id TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX users_public_id_idx ON users(public_id COLLATE NOCASE);

CREATE TABLE verification_codes (
  email TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL,
  intent TEXT NOT NULL CHECK(intent IN ('signup', 'login')),
  expires_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_sent_at INTEGER NOT NULL
);

CREATE TABLE conversations (
  id TEXT PRIMARY KEY,
  user_a TEXT NOT NULL REFERENCES users(id),
  user_b TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  UNIQUE(user_a, user_b),
  CHECK(user_a < user_b)
);
CREATE INDEX conversations_user_a_idx ON conversations(user_a);
CREATE INDEX conversations_user_b_idx ON conversations(user_b);

CREATE TABLE messages (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id),
  sender_id TEXT NOT NULL REFERENCES users(id),
  body TEXT NOT NULL,
  created_at TEXT NOT NULL,
  deleted_at TEXT
);
CREATE INDEX messages_conversation_time_idx ON messages(conversation_id, created_at);

CREATE TABLE message_user_state (
  message_id TEXT NOT NULL REFERENCES messages(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  deleted_for_self INTEGER NOT NULL DEFAULT 0,
  read_at TEXT,
  PRIMARY KEY(message_id, user_id)
);

CREATE TABLE conversation_hides (
  conversation_id TEXT NOT NULL REFERENCES conversations(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  hidden_at TEXT NOT NULL,
  PRIMARY KEY(conversation_id, user_id)
);
