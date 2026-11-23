-- The file drive on the SysOp's own computer (FILE_STORE "http").
-- on_drive: this file's bytes are on that drive (uploads moved over from KV, or linked files brought home).
-- src_url:  for a linked file that was brought home, where it came from. Kept as the credit and as the
--           back-up copy: if the drive is off-line, the board fetches it from there instead.
ALTER TABLE files ADD COLUMN on_drive INTEGER NOT NULL DEFAULT 0;
ALTER TABLE files ADD COLUMN src_url TEXT;
