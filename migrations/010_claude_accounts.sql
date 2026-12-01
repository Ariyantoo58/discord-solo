CREATE TABLE claude_account (
  id uuid PRIMARY KEY,
  label text,
  email text,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'active', 'expired')),
  created_at timestamptz NOT NULL DEFAULT now(),
  checked_at timestamptz
);
