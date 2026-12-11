-- A temporary block and its deadline are committed by the same UPDATE.
ALTER TABLE users ADD COLUMN limiter_restore_at timestamptz;
CREATE INDEX users_limiter_restore_at_idx ON users (limiter_restore_at)
    WHERE limiter_restore_at IS NOT NULL;
ALTER TABLE limiter_settings ADD COLUMN restore_queue_imported boolean NOT NULL DEFAULT false;

-- An administrator or a bulk job may change the user's status outside Limiter.
-- Never carry an old deadline into a later, unrelated suspension.
CREATE FUNCTION clear_limiter_deadline() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    NEW.limiter_restore_at := NULL;
    RETURN NEW;
END;
$$;
CREATE TRIGGER clear_limiter_deadline BEFORE UPDATE OF status ON users
    FOR EACH ROW WHEN (NEW.status <> 'DISABLED' AND NEW.limiter_restore_at IS NOT NULL)
    EXECUTE FUNCTION clear_limiter_deadline();
