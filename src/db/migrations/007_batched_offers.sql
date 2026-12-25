-- The order was on the way of one the rider already had.
ALTER TABLE offers ADD COLUMN batched BOOLEAN NOT NULL DEFAULT false;
