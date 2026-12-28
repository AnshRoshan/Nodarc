-- Ephemeral, explicitly enrolled external agent sessions; never user accounts.
-- Each group can pair one runner and retain its latest explicit request.
-- Group/user deletion and portable import cascade rather than resurrect credentials.
CREATE TABLE group_agent_bridge (
    group_id INTEGER PRIMARY KEY REFERENCES groups(id) ON DELETE CASCADE,
    manager_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    boot_id TEXT NOT NULL,
    pairing_hash TEXT UNIQUE,
    runner_hash TEXT UNIQUE,
    expires_at INTEGER NOT NULL,
    CHECK ((pairing_hash IS NULL) <> (runner_hash IS NULL))
);
CREATE INDEX group_agent_bridge_expiry ON group_agent_bridge(expires_at);

CREATE TABLE group_agent_turn (
    group_id INTEGER PRIMARY KEY REFERENCES group_agent_bridge(group_id) ON DELETE CASCADE,
    id TEXT NOT NULL UNIQUE,
    requester_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    state TEXT NOT NULL CHECK (state IN ('queued', 'claimed', 'completed', 'cancelled')),
    prompt TEXT NOT NULL,
    response TEXT,
    expires_at INTEGER NOT NULL,
    CHECK ((response IS NOT NULL) = (state = 'completed'))
);
CREATE INDEX group_agent_turn_expiry ON group_agent_turn(expires_at);

-- Permission loss invalidates rather than temporarily suspends a grant. An
-- invitee who is later re-added cannot resurrect an earlier request.
CREATE TRIGGER group_agent_member_removed AFTER DELETE ON group_member BEGIN
    DELETE FROM group_agent_bridge WHERE group_id=OLD.group_id AND manager_id=OLD.user_id;
    DELETE FROM group_agent_turn WHERE group_id=OLD.group_id AND requester_id=OLD.user_id;
END;
CREATE TRIGGER group_agent_user_scope_changed AFTER UPDATE OF org_id, role ON users
WHEN OLD.org_id IS NOT NEW.org_id OR OLD.role IS NOT NEW.role BEGIN
    DELETE FROM group_agent_bridge WHERE manager_id=OLD.id;
    DELETE FROM group_agent_turn WHERE requester_id=OLD.id;
END;
CREATE TRIGGER group_agent_group_scope_changed AFTER UPDATE OF org_id, scope, created_by ON groups
WHEN OLD.org_id IS NOT NEW.org_id OR OLD.scope IS NOT NEW.scope OR OLD.created_by IS NOT NEW.created_by BEGIN
    DELETE FROM group_agent_bridge WHERE group_id=OLD.id;
END;
