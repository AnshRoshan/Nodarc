-- A database snapshot must not itself contain replayable session credentials.
-- Invalidate every existing session rather than keeping a legacy raw-token
-- lookup path. Session cookies remain unchanged for newly issued credentials.
-- This does not securely erase historic disk pages, archives or stolen cookies;
-- those older sessions are no longer recognized by the migrated instance.
DROP TABLE session;
CREATE TABLE session (
    token_digest TEXT PRIMARY KEY NOT NULL
        CHECK (length(token_digest) = 64 AND token_digest NOT GLOB '*[^0-9a-f]*'),
    user_id INTEGER NOT NULL REFERENCES users(id),
    expires_at INTEGER NOT NULL
);
CREATE INDEX idx_session_expires ON session(expires_at);
