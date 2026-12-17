-- Scout "Face found": the owner found a token's website / X / Telegram by hand. Stored per token as
-- {url, kind, note, by, at}; the engine's face gate passes on it (docs/scout.md).
ALTER TABLE scout_tokens ADD COLUMN face_manual JSON NULL CHECK (face_manual IS NULL OR JSON_VALID(face_manual));
