ALTER TABLE live_transcripts
  ADD COLUMN is_enabled TINYINT(1) NOT NULL DEFAULT 1 AFTER status,
  ADD KEY idx_live_transcripts_public (status, is_enabled, id);
