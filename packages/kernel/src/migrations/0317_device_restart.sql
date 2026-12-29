-- Dormant until eligibility invalidation, proof verification and delivery are installed.
-- These tables do not grant access or establish an ordinary stop receipt. The enrollment
-- is the stable owner. Mutable placement, launch and work slots cannot own history.
CREATE TABLE IF NOT EXISTS device_restart_cursors (
  org_id text NOT NULL,
  device_id text NOT NULL,
  account_id text NOT NULL,
  machine_id uuid NOT NULL,
  service text NOT NULL CHECK (service = 'local-agents.agents'),
  high_water bigint NOT NULL DEFAULT 0 CHECK (high_water BETWEEN 0 AND 9007199254740991),
  authority_generation bigint NOT NULL DEFAULT 1 CHECK (authority_generation > 0),
  PRIMARY KEY (org_id, machine_id, service),
  UNIQUE (org_id, device_id, account_id, machine_id, service),
  FOREIGN KEY (org_id, device_id, account_id, machine_id)
    REFERENCES device_machines(org_id, device_id, account_id, id)
);

CREATE TABLE IF NOT EXISTS device_restart_attempts (
  org_id text NOT NULL,
  device_id text NOT NULL,
  account_id text NOT NULL,
  machine_id uuid NOT NULL,
  service text NOT NULL,
  snapshot_id uuid NOT NULL,
  sequence bigint NOT NULL CHECK (sequence BETWEEN 1 AND 9007199254740991),
  authority_generation bigint NOT NULL CHECK (authority_generation > 0),
  pin text NOT NULL CHECK (pin ~ '^[0-9a-f]{64}$'),
  epoch text NOT NULL CHECK (epoch ~ '^[A-Za-z0-9_-]{1,128}$'),
  placement_id text NOT NULL CHECK (placement_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  generation integer NOT NULL CHECK (generation > 0),
  digest text NOT NULL CHECK (digest ~ '^sha256:[0-9a-f]{64}$'),
  entry text NOT NULL CHECK (length(entry) BETWEEN 1 AND 512
    AND entry !~ '(^|/)([.]{0,2})(/|$)' AND entry !~ '[[:cntrl:]]' AND strpos(entry,chr(92))=0),
  seal_digest text NOT NULL CHECK (seal_digest ~ '^[0-9a-f]{64}$'),
  boot_id uuid NOT NULL CHECK (boot_id::text ~ '^.{14}4...-[89ab]'),
  scope_digest text NOT NULL CHECK (scope_digest ~ '^[0-9a-f]{64}$'),
  tree_count integer NOT NULL CHECK (tree_count BETWEEN 1 AND 4096),
  created_at timestamptz NOT NULL CHECK (isfinite(created_at)),
  expires_at timestamptz NOT NULL CHECK (expires_at = created_at + interval '24 hours'),
  phase text NOT NULL CHECK (phase IN ('collecting','preparing','prepared','observed',
    'delivering','finishing','finished','expired','abandoned')),
  observed_boot_id uuid CHECK (observed_boot_id::text ~ '^.{14}4...-[89ab]' AND observed_boot_id <> boot_id),
  review_id uuid,
  decision_id uuid,
  committed_at timestamptz CHECK (committed_at >= created_at AND committed_at < expires_at),
  journal_complete_at timestamptz CHECK (isfinite(journal_complete_at) AND journal_complete_at >= committed_at),
  finished_at timestamptz CHECK (isfinite(finished_at) AND finished_at >= journal_complete_at),
  PRIMARY KEY (org_id, snapshot_id),
  UNIQUE (org_id, snapshot_id, device_id, account_id),
  UNIQUE (org_id, snapshot_id, decision_id),
  UNIQUE (org_id, decision_id),
  UNIQUE (org_id, machine_id, service, sequence),
  FOREIGN KEY (org_id, device_id, account_id, machine_id, service)
    REFERENCES device_restart_cursors(org_id, device_id, account_id, machine_id, service),
  CHECK (phase NOT IN ('observed','delivering','finishing','finished') OR observed_boot_id IS NOT NULL),
  CHECK (phase NOT IN ('collecting','preparing') OR observed_boot_id IS NULL),
  CHECK (num_nonnulls(decision_id, committed_at, review_id) =
    CASE WHEN phase IN ('delivering','finishing','finished') THEN 3 ELSE 0 END),
  CHECK ((phase IN ('finishing','finished')) = (journal_complete_at IS NOT NULL)),
  CHECK ((phase = 'finished') = (finished_at IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS device_restart_active ON device_restart_attempts(org_id,machine_id,service)
  WHERE phase NOT IN ('finished','expired','abandoned');
CREATE INDEX IF NOT EXISTS device_restart_expiry ON device_restart_attempts(org_id, expires_at)
  WHERE phase IN ('collecting','preparing','prepared','observed');

-- The ordinal bounds cardinality even during collection. The kernel compares the full
-- sorted projection against both sources at every later transition under owner locks.
CREATE TABLE IF NOT EXISTS device_restart_work (
  org_id text NOT NULL,
  device_id text NOT NULL,
  account_id text NOT NULL,
  snapshot_id uuid NOT NULL,
  ordinal integer NOT NULL CHECK (ordinal BETWEEN 1 AND 4096),
  tree_id text NOT NULL CHECK (tree_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  instance_id text NOT NULL CHECK (instance_id <> ''),
  binding_id text NOT NULL CHECK (binding_id <> ''),
  binding_revision integer NOT NULL CHECK (binding_revision > 0),
  conversation_id text NOT NULL CHECK (conversation_id <> ''),
  start_id text NOT NULL CHECK (start_id <> ''),
  dispatched_at timestamptz NOT NULL CHECK (isfinite(dispatched_at)),
  decision_digest text NOT NULL CHECK (decision_digest ~ '^[0-9a-f]{64}$'),
  launch_digest text NOT NULL CHECK (launch_digest ~ '^[0-9a-f]{64}$'),
  mode_id text NOT NULL CHECK (mode_id <> ''),
  mode_revision integer NOT NULL CHECK (mode_revision > 0),
  host_consent_id text NOT NULL CHECK (host_consent_id <> ''),
  host_consent_revision integer NOT NULL CHECK (host_consent_revision > 0),
  service_consent_id text NOT NULL CHECK (service_consent_id <> ''),
  service_consent_revision integer NOT NULL CHECK (service_consent_revision > 0),
  PRIMARY KEY (org_id,snapshot_id,tree_id),
  UNIQUE (org_id,snapshot_id,ordinal),
  UNIQUE (org_id,snapshot_id,binding_id),
  UNIQUE (org_id,snapshot_id,conversation_id),
  UNIQUE (org_id,snapshot_id,start_id),
  FOREIGN KEY (org_id,snapshot_id,device_id,account_id)
    REFERENCES device_restart_attempts(org_id,snapshot_id,device_id,account_id)
);

CREATE TABLE IF NOT EXISTS device_restart_reviews (
  org_id text NOT NULL,
  device_id text NOT NULL,
  account_id text NOT NULL,
  snapshot_id uuid NOT NULL,
  review_id uuid NOT NULL,
  session_hash text NOT NULL CHECK (session_hash ~ '^[0-9a-f]{64}$'),
  connection_id uuid NOT NULL,
  observed_boot_id uuid NOT NULL,
  issued_at timestamptz NOT NULL CHECK (isfinite(issued_at)),
  deadline timestamptz NOT NULL CHECK (deadline > issued_at AND deadline <= issued_at + interval '5 minutes'),
  consumed_at timestamptz CHECK (consumed_at >= issued_at AND consumed_at < deadline),
  invalidated_at timestamptz CHECK (isfinite(invalidated_at) AND invalidated_at >= issued_at),
  PRIMARY KEY (org_id,review_id),
  UNIQUE (org_id,snapshot_id,review_id,connection_id),
  FOREIGN KEY (org_id,snapshot_id,device_id,account_id)
    REFERENCES device_restart_attempts(org_id,snapshot_id,device_id,account_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS device_restart_current_review ON device_restart_reviews(org_id,snapshot_id)
  WHERE invalidated_at IS NULL;

-- Keep used nonces and exact phase leases across replicas. A closed challenge cannot
-- be reopened. No browser credential, raw proof, local launcher token or message text.
CREATE TABLE IF NOT EXISTS device_restart_challenges (
  org_id text NOT NULL,
  device_id text NOT NULL,
  account_id text NOT NULL,
  snapshot_id uuid NOT NULL,
  attempt uuid NOT NULL,
  nonce uuid NOT NULL,
  connection_id uuid NOT NULL,
  phase text NOT NULL CHECK (phase IN ('prepare','observe','confirm','deliver','finish')),
  review_id uuid,
  decision_id uuid,
  observed_boot_id uuid,
  issued_at timestamptz NOT NULL CHECK (isfinite(issued_at)),
  deadline timestamptz NOT NULL CHECK (deadline > issued_at AND deadline <= issued_at + interval '15 seconds'),
  closed_at timestamptz CHECK (isfinite(closed_at) AND closed_at >= issued_at),
  verified_outcome text,
  PRIMARY KEY (org_id,attempt),
  UNIQUE (org_id,nonce),
  UNIQUE (org_id,snapshot_id,decision_id,attempt),
  FOREIGN KEY (org_id,snapshot_id,device_id,account_id)
    REFERENCES device_restart_attempts(org_id,snapshot_id,device_id,account_id),
  FOREIGN KEY (org_id,snapshot_id,review_id,connection_id)
    REFERENCES device_restart_reviews(org_id,snapshot_id,review_id,connection_id),
  FOREIGN KEY (org_id,snapshot_id,decision_id)
    REFERENCES device_restart_attempts(org_id,snapshot_id,decision_id),
  CHECK ((phase = 'confirm') = (review_id IS NOT NULL)),
  CHECK ((phase IN ('deliver','finish')) = (decision_id IS NOT NULL)),
  CHECK ((phase <> 'prepare') = (observed_boot_id IS NOT NULL)),
  CHECK (verified_outcome IS NULL OR (closed_at IS NOT NULL AND closed_at < deadline
    AND (phase, verified_outcome) IN (('prepare','proof'),('observe','proof'),('confirm','proof'),
      ('deliver','progress'),('deliver','complete'),('finish','finished'))))
);
CREATE UNIQUE INDEX IF NOT EXISTS device_restart_current_challenge ON device_restart_challenges(org_id,snapshot_id)
  WHERE closed_at IS NULL;
CREATE INDEX IF NOT EXISTS device_restart_challenge_history ON device_restart_challenges(org_id,snapshot_id,review_id);

CREATE UNIQUE INDEX IF NOT EXISTS device_restart_finished_once ON device_restart_challenges(org_id,snapshot_id)
  WHERE verified_outcome='finished';

-- The committed work set is the obligation. Progress is a set of insert-only receipts.
CREATE TABLE IF NOT EXISTS device_restart_receipts (
  org_id text NOT NULL,
  device_id text NOT NULL,
  account_id text NOT NULL,
  snapshot_id uuid NOT NULL,
  decision_id uuid NOT NULL,
  tree_id text NOT NULL,
  attempt uuid NOT NULL,
  acknowledged_at timestamptz NOT NULL CHECK (isfinite(acknowledged_at)),
  PRIMARY KEY (org_id,decision_id,tree_id),
  FOREIGN KEY (org_id,snapshot_id,device_id,account_id)
    REFERENCES device_restart_attempts(org_id,snapshot_id,device_id,account_id),
  FOREIGN KEY (org_id,snapshot_id,decision_id)
    REFERENCES device_restart_attempts(org_id,snapshot_id,decision_id),
  FOREIGN KEY (org_id,snapshot_id,decision_id,attempt)
    REFERENCES device_restart_challenges(org_id,snapshot_id,decision_id,attempt),
  FOREIGN KEY (org_id,snapshot_id,tree_id)
    REFERENCES device_restart_work(org_id,snapshot_id,tree_id)
);
CREATE INDEX IF NOT EXISTS device_restart_receipt_scope ON device_restart_receipts(org_id,snapshot_id,tree_id);

CREATE INDEX IF NOT EXISTS device_restart_conversation ON device_restart_work(org_id,conversation_id);
CREATE INDEX IF NOT EXISTS device_restart_delivery ON device_restart_attempts(org_id,account_id)
  WHERE phase IN ('delivering','finishing');

-- Only the new relations participate. This is structural integrity, never a substitute
-- for fresh proofs or live eligibility checks after acquiring all authority locks.
CREATE OR REPLACE FUNCTION guard_restart_cursor() RETURNS trigger
LANGUAGE plpgsql SET search_path = capybara, pg_temp AS $$
BEGIN
  IF TG_OP='DELETE' THEN
    IF EXISTS (SELECT FROM capybara.device_machines WHERE org_id=OLD.org_id AND id=OLD.machine_id
        AND revoked_at IS NULL) THEN
      RAISE EXCEPTION 'active enrollment restart high-water mark' USING ERRCODE='23514';
    END IF;
    RETURN OLD;
  END IF;
  IF NEW.high_water < OLD.high_water OR NEW.authority_generation < OLD.authority_generation
     OR (NEW.org_id,NEW.device_id,NEW.account_id,NEW.machine_id,NEW.service)
       IS DISTINCT FROM (OLD.org_id,OLD.device_id,OLD.account_id,OLD.machine_id,OLD.service) THEN
    RAISE EXCEPTION 'restart cursor cannot move backwards or change enrollment' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END
$$;
CREATE OR REPLACE TRIGGER restart_cursor_guard BEFORE UPDATE OR DELETE ON device_restart_cursors
  FOR EACH ROW EXECUTE FUNCTION guard_restart_cursor();

CREATE OR REPLACE FUNCTION guard_restart_attempt() RETURNS trigger
LANGUAGE plpgsql SET search_path = capybara, pg_temp AS $$
DECLARE
  mutable text[] := ARRAY['phase','observed_boot_id','review_id','decision_id',
    'committed_at','journal_complete_at','finished_at'];
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.phase IN ('delivering','finishing') THEN
      RAISE EXCEPTION 'unfinished restart delivery' USING ERRCODE='23514';
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.phase <> 'collecting' THEN
      RAISE EXCEPTION 'restart must begin with collection' USING ERRCODE='23514';
    END IF;
    -- The caller holds the enrollment lock. Advance atomically with snapshot
    -- reservation so even removal of an expired attempt cannot recycle a sequence.
    UPDATE capybara.device_restart_cursors SET high_water=NEW.sequence
      WHERE org_id=NEW.org_id AND machine_id=NEW.machine_id AND service=NEW.service
        AND device_id=NEW.device_id AND account_id=NEW.account_id
        AND authority_generation=NEW.authority_generation AND high_water<NEW.sequence;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'invalid restart allocation' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
  END IF;

  IF (to_jsonb(NEW) - mutable) <> (to_jsonb(OLD) - mutable)
    OR (OLD.observed_boot_id IS NOT NULL AND OLD.observed_boot_id IS DISTINCT FROM NEW.observed_boot_id)
    OR (OLD.decision_id IS NOT NULL AND (OLD.decision_id,OLD.review_id,OLD.committed_at)
        IS DISTINCT FROM (NEW.decision_id,NEW.review_id,NEW.committed_at))
    OR (OLD.journal_complete_at IS NOT NULL AND OLD.journal_complete_at IS DISTINCT FROM NEW.journal_complete_at) THEN
    RAISE EXCEPTION 'immutable restart evidence' USING ERRCODE='23514';
  END IF;
  IF OLD.phase IN ('collecting','preparing','prepared','observed') AND NEW.phase IN ('expired','abandoned') THEN
    RETURN NEW;
  END IF;
  IF NOT ((OLD.phase, NEW.phase) IN (('collecting','preparing'), ('preparing','prepared'),
      ('prepared','observed'), ('observed','delivering'), ('delivering','finishing'), ('finishing','finished'))
      OR (OLD.phase=NEW.phase AND NEW.phase='prepared' AND OLD.observed_boot_id IS NULL
          AND NEW.observed_boot_id IS NOT NULL)) THEN
    RAISE EXCEPTION 'invalid restart transition' USING ERRCODE='23514';
  END IF;
  IF NEW.phase='preparing' AND NEW.tree_count <> (SELECT count(*) FROM capybara.device_restart_work
      WHERE org_id=NEW.org_id AND snapshot_id=NEW.snapshot_id) THEN
    RAISE EXCEPTION 'incomplete restart work' USING ERRCODE='23514';
  END IF;
  -- The verifier closes the matching lease in the same transaction before
  -- recording a transition. No phase can borrow a proof from another phase.
  IF NEW.phase <> 'preparing' AND NEW.phase <> OLD.phase AND NOT EXISTS (
    SELECT FROM capybara.device_restart_challenges c
      WHERE c.org_id=NEW.org_id AND c.snapshot_id=NEW.snapshot_id AND (
        (NEW.phase='prepared' AND c.phase='prepare' AND c.verified_outcome='proof')
        OR (NEW.phase='observed' AND c.phase='observe' AND c.verified_outcome='proof')
        OR (NEW.phase='delivering' AND c.phase='confirm' AND c.verified_outcome='proof'
          AND c.review_id=NEW.review_id AND c.closed_at <= NEW.committed_at AND NEW.committed_at < c.deadline)
        OR (NEW.phase='finishing' AND c.verified_outcome='complete'
          AND c.closed_at <= NEW.journal_complete_at AND NEW.journal_complete_at < c.deadline)
        OR (NEW.phase='finished' AND c.verified_outcome='finished'
          AND c.closed_at <= NEW.finished_at AND NEW.finished_at < c.deadline)
      )
  ) THEN
    RAISE EXCEPTION 'missing restart proof' USING ERRCODE='23514';
  END IF;
  IF NEW.phase='delivering' AND NOT EXISTS (
    SELECT FROM capybara.device_restart_reviews WHERE org_id=NEW.org_id AND snapshot_id=NEW.snapshot_id
      AND review_id=NEW.review_id AND consumed_at <= NEW.committed_at AND NEW.committed_at < deadline
      AND invalidated_at IS NULL FOR UPDATE
  ) THEN
    RAISE EXCEPTION 'missing consumed restart review' USING ERRCODE='23514';
  END IF;
  IF NEW.phase='finishing' AND NEW.tree_count <> (SELECT count(*) FROM capybara.device_restart_receipts
      WHERE org_id=NEW.org_id AND decision_id=NEW.decision_id AND acknowledged_at <= NEW.journal_complete_at) THEN
    RAISE EXCEPTION 'incomplete restart delivery' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END
$$;
CREATE OR REPLACE TRIGGER restart_attempt_guard BEFORE INSERT OR UPDATE OR DELETE ON device_restart_attempts
  FOR EACH ROW EXECUTE FUNCTION guard_restart_attempt();

CREATE OR REPLACE FUNCTION guard_restart_child() RETURNS trigger
LANGUAGE plpgsql SET search_path = capybara, pg_temp AS $$
DECLARE
  parent capybara.device_restart_attempts%ROWTYPE;
BEGIN
  IF TG_OP = 'DELETE' THEN
    SELECT * INTO STRICT parent FROM capybara.device_restart_attempts
      WHERE org_id=OLD.org_id AND snapshot_id=OLD.snapshot_id FOR UPDATE;
    IF parent.phase IN ('delivering','finishing') OR (
      parent.phase NOT IN ('expired','abandoned','finished') AND EXISTS (
        SELECT FROM capybara.device_machines WHERE org_id=OLD.org_id AND id=parent.machine_id
          AND revoked_at IS NULL
      )
    ) THEN
      RAISE EXCEPTION 'unfinished restart delivery' USING ERRCODE='23514';
    END IF;
    RETURN OLD;
  END IF;
  SELECT * INTO STRICT parent FROM capybara.device_restart_attempts
    WHERE org_id=NEW.org_id AND snapshot_id=NEW.snapshot_id FOR UPDATE;
  IF TG_TABLE_NAME='device_restart_work' THEN
    IF TG_OP='INSERT' AND parent.phase='collecting' AND NEW.ordinal <= parent.tree_count THEN
      RETURN NEW;
    END IF;
  ELSIF TG_TABLE_NAME='device_restart_receipts' THEN
    IF TG_OP='INSERT' AND parent.phase='delivering' AND NEW.acknowledged_at >= parent.committed_at
      AND EXISTS (SELECT FROM capybara.device_restart_challenges WHERE org_id=NEW.org_id
        AND snapshot_id=NEW.snapshot_id AND attempt=NEW.attempt AND verified_outcome IN ('progress','complete')
        AND closed_at <= NEW.acknowledged_at AND NEW.acknowledged_at < deadline) THEN
      RETURN NEW;
    END IF;
  ELSIF TG_TABLE_NAME='device_restart_reviews' THEN
    IF parent.phase='observed' AND NEW.observed_boot_id=parent.observed_boot_id
       AND NEW.issued_at >= parent.created_at AND NEW.deadline <= parent.expires_at THEN
      IF TG_OP='INSERT' AND NEW.consumed_at IS NULL AND NEW.invalidated_at IS NULL
        AND EXISTS (
          SELECT FROM capybara.device_restart_challenges c WHERE c.org_id=NEW.org_id
            AND c.snapshot_id=NEW.snapshot_id AND c.phase='observe' AND c.verified_outcome='proof'
            AND c.connection_id=NEW.connection_id AND c.closed_at <= NEW.issued_at
            AND NOT EXISTS (SELECT FROM capybara.device_restart_reviews r
              WHERE r.org_id=c.org_id AND r.snapshot_id=c.snapshot_id AND r.invalidated_at >= c.issued_at)
        ) THEN
        RETURN NEW;
      ELSIF TG_OP='UPDATE' AND OLD.invalidated_at IS NULL
        AND (to_jsonb(OLD)-'consumed_at'-'invalidated_at')=(to_jsonb(NEW)-'consumed_at'-'invalidated_at')
        AND ((OLD.consumed_at IS NULL AND NEW.consumed_at IS NOT NULL AND NEW.invalidated_at IS NULL)
          OR (NEW.consumed_at IS NOT DISTINCT FROM OLD.consumed_at AND NEW.invalidated_at IS NOT NULL)) THEN
        RETURN NEW;
      END IF;
    END IF;
  ELSE
    IF TG_OP='UPDATE' THEN
      IF OLD.closed_at IS NOT NULL OR NEW.closed_at IS NULL
        OR (to_jsonb(OLD)-'closed_at'-'verified_outcome')<>(to_jsonb(NEW)-'closed_at'-'verified_outcome') THEN
        RAISE EXCEPTION 'immutable restart challenge' USING ERRCODE='23514';
      END IF;
      IF NEW.verified_outcome IS NULL THEN RETURN NEW; END IF;
    ELSIF NEW.closed_at IS NOT NULL THEN
      RAISE EXCEPTION 'restart challenge already closed' USING ERRCODE='23514';
    END IF;
    IF NEW.issued_at >= parent.created_at
      AND (NEW.phase<>'deliver' OR NEW.issued_at >= parent.committed_at)
      AND (NEW.phase<>'finish' OR NEW.issued_at >= parent.journal_complete_at)
      AND NEW.observed_boot_id IS NOT DISTINCT FROM parent.observed_boot_id
      AND (NEW.phase IN ('deliver','finish') OR NEW.deadline <= parent.expires_at)
      AND (NEW.phase,parent.phase) IN (('prepare','preparing'),('observe','prepared'),('observe','observed'),
        ('confirm','observed'),('deliver','delivering'),('finish','finishing')) THEN
      IF NEW.phase <> 'confirm' OR EXISTS (SELECT FROM capybara.device_restart_reviews
        WHERE org_id=NEW.org_id AND snapshot_id=NEW.snapshot_id AND review_id=NEW.review_id
          AND connection_id=NEW.connection_id AND consumed_at <= NEW.issued_at
          AND invalidated_at IS NULL AND deadline >= NEW.deadline FOR UPDATE) THEN
        RETURN NEW;
      END IF;
    END IF;
  END IF;
  RAISE EXCEPTION 'invalid restart evidence mutation' USING ERRCODE='23514';
END
$$;
CREATE OR REPLACE TRIGGER restart_work_guard BEFORE INSERT OR UPDATE OR DELETE ON device_restart_work
  FOR EACH ROW EXECUTE FUNCTION guard_restart_child();
CREATE OR REPLACE TRIGGER restart_receipts_guard BEFORE INSERT OR UPDATE OR DELETE ON device_restart_receipts
  FOR EACH ROW EXECUTE FUNCTION guard_restart_child();
CREATE OR REPLACE TRIGGER restart_reviews_guard BEFORE INSERT OR UPDATE OR DELETE ON device_restart_reviews
  FOR EACH ROW EXECUTE FUNCTION guard_restart_child();
CREATE OR REPLACE TRIGGER restart_challenges_guard BEFORE INSERT OR UPDATE OR DELETE ON device_restart_challenges
  FOR EACH ROW EXECUTE FUNCTION guard_restart_child();

DROP POLICY IF EXISTS org_scope ON device_restart_cursors;
CREATE POLICY org_scope ON device_restart_cursors USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));
ALTER TABLE device_restart_cursors ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS org_scope ON device_restart_attempts;
CREATE POLICY org_scope ON device_restart_attempts USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));
ALTER TABLE device_restart_attempts ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS org_scope ON device_restart_work;
CREATE POLICY org_scope ON device_restart_work USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));
ALTER TABLE device_restart_work ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS org_scope ON device_restart_receipts;
CREATE POLICY org_scope ON device_restart_receipts USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));
ALTER TABLE device_restart_receipts ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS org_scope ON device_restart_reviews;
CREATE POLICY org_scope ON device_restart_reviews USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));
ALTER TABLE device_restart_reviews ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS org_scope ON device_restart_challenges;
CREATE POLICY org_scope ON device_restart_challenges USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));
ALTER TABLE device_restart_challenges ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
