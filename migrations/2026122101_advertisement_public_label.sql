ALTER TABLE advertisements
  ADD COLUMN public_label VARCHAR(120) NOT NULL DEFAULT 'تبلیغ' AFTER title;
