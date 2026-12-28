-- An invitation is a revocable offer to an existing ordinary member, not a
-- capability. Even its opaque ID is useless without the recipient's session.
CREATE TABLE group_invitation (
    id TEXT PRIMARY KEY NOT NULL CHECK(length(id)=64 AND id NOT GLOB '*[^0-9a-f]*'),
    boot_id TEXT NOT NULL CHECK(length(boot_id)=64 AND boot_id NOT GLOB '*[^0-9a-f]*'),
    group_id INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
    issued_by INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    recipient INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL CHECK(expires_at>created_at AND expires_at-created_at<=259200),
    CHECK(issued_by<>recipient),
    UNIQUE(group_id, recipient)
);
CREATE INDEX group_invitation_recipient ON group_invitation(recipient, expires_at);
CREATE INDEX group_invitation_expiry ON group_invitation(expires_at);

-- Materialize neither group names nor identities in pending records. A stale
-- or accidentally inconsistent owner membership never authorizes an offer.
CREATE VIEW group_invitation_manager AS
SELECT g.id AS group_id, g.org_id, u.id AS manager
FROM groups g JOIN users u
ON u.role='root' OR (u.org_id=g.org_id AND (
    u.role='admin' OR (u.role='user' AND g.created_by=u.id AND
        EXISTS(SELECT 1 FROM group_member gm WHERE gm.group_id=g.id AND gm.user_id=u.id))))
WHERE g.scope='group';

CREATE VIEW group_invitation_current AS
SELECT i.id, i.boot_id, i.group_id, g.org_id, g.name AS group_name,
       i.issued_by, i.recipient, i.created_at, i.expires_at
FROM group_invitation i
JOIN groups g ON g.id=i.group_id
JOIN group_invitation_manager mgr ON mgr.group_id=i.group_id AND mgr.manager=i.issued_by
JOIN users recipient ON recipient.id=i.recipient AND recipient.org_id=g.org_id AND recipient.role='user'
WHERE i.expires_at>CAST(strftime('%s','now') AS INTEGER)
  AND NOT EXISTS(SELECT 1 FROM group_member gm WHERE gm.group_id=i.group_id AND gm.user_id=i.recipient);

-- Invalidate permanently, rather than allowing authority/membership changes
-- that are later undone to revive an old invitation.
CREATE TRIGGER group_invitation_account_scope AFTER UPDATE OF role,org_id ON users
WHEN OLD.role IS NOT NEW.role OR OLD.org_id IS NOT NEW.org_id
BEGIN DELETE FROM group_invitation WHERE issued_by=OLD.id OR recipient=OLD.id; END;
CREATE TRIGGER group_invitation_group_scope AFTER UPDATE OF created_by,org_id,scope ON groups
WHEN OLD.created_by IS NOT NEW.created_by OR OLD.org_id IS NOT NEW.org_id OR OLD.scope IS NOT NEW.scope
BEGIN DELETE FROM group_invitation WHERE group_id=OLD.id; END;
CREATE TRIGGER group_invitation_member_added AFTER INSERT ON group_member
BEGIN DELETE FROM group_invitation WHERE group_id=NEW.group_id AND recipient=NEW.user_id; END;
CREATE TRIGGER group_invitation_member_removed AFTER DELETE ON group_member
BEGIN DELETE FROM group_invitation WHERE group_id=OLD.group_id AND (issued_by=OLD.user_id OR recipient=OLD.user_id); END;
CREATE INDEX group_invitation_issuer ON group_invitation(issued_by);
-- Cover a membership reassignment even if a maintenance import uses UPDATE.
CREATE TRIGGER group_invitation_member_reassigned AFTER UPDATE OF group_id,user_id ON group_member
WHEN OLD.group_id IS NOT NEW.group_id OR OLD.user_id IS NOT NEW.user_id
BEGIN
    DELETE FROM group_invitation WHERE
        (group_id=OLD.group_id AND (issued_by=OLD.user_id OR recipient=OLD.user_id))
        OR (group_id=NEW.group_id AND recipient=NEW.user_id);
END;
