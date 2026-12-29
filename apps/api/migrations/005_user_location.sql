-- Migration 005: Assign a default location to each user so the POS is store-locked.
-- The column is nullable — OWNERs (admins) are not restricted to one store.
ALTER TABLE users ADD COLUMN IF NOT EXISTS default_location_id uuid REFERENCES locations(id);

-- Assign existing named staff to their stores.
-- Badami: ullas, 1, 2, 3   Ilkal: 4, 5, employee
-- (Safe to re-run — ON CONFLICT DO NOTHING on the UPDATE WHERE clause makes it idempotent.)
UPDATE users SET default_location_id = (SELECT id FROM locations WHERE code = 'BADAMI')
  WHERE login_name IN ('ullas','1','2','3') AND default_location_id IS NULL;

UPDATE users SET default_location_id = (SELECT id FROM locations WHERE code = 'ILKAL')
  WHERE login_name IN ('4','5','employee') AND default_location_id IS NULL;
