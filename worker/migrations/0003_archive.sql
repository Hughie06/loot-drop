-- Archive mode: replay a past drop. One archive round per player and drop, like daily.
-- Archive rounds are never play data: every stats/rarity query filters mode = 'daily'.
CREATE UNIQUE INDEX rounds_one_archive ON rounds (pid, day) WHERE mode = 'archive';
