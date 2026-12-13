-- Loot Drop play data (Cloudflare D1). Times are Unix milliseconds.

-- One round of 7 questions. A player gets one daily round per day.
CREATE TABLE rounds (
  id TEXT PRIMARY KEY,
  pid TEXT NOT NULL,              -- random id kept in the player's browser
  mode TEXT NOT NULL,             -- daily | practice
  day INTEGER NOT NULL,           -- drop number
  prompt_ids TEXT NOT NULL,       -- JSON array of question ids
  seed INTEGER NOT NULL,          -- picks the rare answer shown after each question
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX rounds_one_daily ON rounds (pid, day) WHERE mode = 'daily';
CREATE INDEX rounds_day ON rounds (day, mode);

-- One question within a round. The server's started_at is the clock.
CREATE TABLE turns (
  round_id TEXT NOT NULL REFERENCES rounds (id),
  idx INTEGER NOT NULL,
  prompt_id TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  outcome TEXT,                   -- hit | skip | timeout
  answer TEXT,                    -- canonical answer name on a hit
  tier TEXT,                      -- tier at the time it was played
  guesses INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (round_id, idx)
);
CREATE INDEX turns_prompt ON turns (prompt_id, outcome);

-- Every answer typed, right or wrong.
CREATE TABLE guesses (
  id INTEGER PRIMARY KEY,
  round_id TEXT NOT NULL,
  idx INTEGER NOT NULL,
  prompt_id TEXT NOT NULL,
  mode TEXT NOT NULL,
  input TEXT NOT NULL,
  norm TEXT NOT NULL,             -- normalize(input), for grouping misses
  answer TEXT,                    -- matched canonical name, or NULL for a miss
  tier TEXT,
  ms INTEGER NOT NULL,            -- time since the question started
  created_at INTEGER NOT NULL
);
CREATE INDEX guesses_prompt ON guesses (prompt_id, answer);
