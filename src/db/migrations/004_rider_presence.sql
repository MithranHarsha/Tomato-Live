-- Redis is the only source of truth for who is online. The last_* columns keep
-- the final known position, written once when a rider goes offline.
ALTER TABLE riders DROP COLUMN online;
