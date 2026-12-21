CREATE TABLE IF NOT EXISTS receipts (
  org_id text NOT NULL,
  nonce text NOT NULL,
  PRIMARY KEY (org_id, nonce)
);
