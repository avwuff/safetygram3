-- Import jobs live in `sources` (one row per imported backup).
ALTER TABLE sources ADD COLUMN options_json TEXT;   -- what was asked for (path/uri, format, options)
ALTER TABLE sources ADD COLUMN progress_json TEXT;  -- phase, counters, checkpoint (records processed)
ALTER TABLE sources ADD COLUMN error TEXT;
