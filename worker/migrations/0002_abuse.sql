-- Abuse protection and honest play data.

-- Which network a round came from: SHA-256 of (secret salt, drop day, IP address).
-- The salt is per day, so the same IP can't be linked across days, and the IP itself is never stored.
ALTER TABLE rounds ADD COLUMN ip_hash TEXT;
CREATE INDEX rounds_ip_day ON rounds (ip_hash, day, mode);

-- Server-side settings, e.g. the random salt for ip_hash (created on first use).
CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
