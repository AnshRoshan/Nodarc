-- Optional activity metadata, never carried by portable archives. An absent
-- preference means off; deleting it removes all the account's reports.
CREATE TABLE group_view_sharing (
    user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE CHECK (user_id > 0)
);
CREATE TABLE group_message_view (
    message_id INTEGER NOT NULL REFERENCES message(id) ON DELETE CASCADE CHECK (message_id > 0),
    viewer_id INTEGER NOT NULL REFERENCES group_view_sharing(user_id) ON DELETE CASCADE CHECK (viewer_id > 0),
    PRIMARY KEY (message_id, viewer_id)
);
CREATE INDEX group_message_view_viewer ON group_message_view(viewer_id, message_id);

-- Only eligible current non-sender organization accounts may be recorded.
-- Root/instance-owner access is policy, not participation in receipts.
CREATE TRIGGER group_message_view_scope BEFORE INSERT ON group_message_view
WHEN NOT EXISTS (
    SELECT 1 FROM message m JOIN groups g ON g.id=m.group_id AND g.org_id=m.org_id
    JOIN users u ON u.id=NEW.viewer_id AND u.org_id=g.org_id
    JOIN group_view_sharing s ON s.user_id=u.id
    WHERE m.id=NEW.message_id AND m.user_id<>u.id AND g.scope IN ('group','org')
      AND (u.role='admin' OR (u.role='user' AND (g.scope='org' OR EXISTS (
          SELECT 1 FROM group_member gm WHERE gm.group_id=g.id AND gm.user_id=u.id))))
)
BEGIN
    SELECT RAISE(ABORT, 'invalid group message view');
END;

-- Losing membership, changing account scope, or moving a room/message must
-- not leave old participation receipts to reappear on a subsequent rejoin.
CREATE TRIGGER group_message_view_member_left AFTER DELETE ON group_member
BEGIN
    DELETE FROM group_message_view WHERE viewer_id=OLD.user_id
      AND message_id IN (SELECT id FROM message WHERE group_id=OLD.group_id);
END;
CREATE TRIGGER group_message_view_member_moved AFTER UPDATE OF group_id,user_id ON group_member
WHEN OLD.group_id IS NOT NEW.group_id OR OLD.user_id IS NOT NEW.user_id
BEGIN
    DELETE FROM group_message_view WHERE viewer_id=OLD.user_id
      AND message_id IN (SELECT id FROM message WHERE group_id=OLD.group_id);
END;
CREATE TRIGGER group_message_view_account_changed AFTER UPDATE OF org_id,role ON users
WHEN OLD.org_id IS NOT NEW.org_id OR OLD.role IS NOT NEW.role
BEGIN
    DELETE FROM group_view_sharing WHERE user_id=OLD.id;
END;
CREATE TRIGGER group_message_view_group_changed AFTER UPDATE OF org_id,scope ON groups
WHEN OLD.org_id IS NOT NEW.org_id OR OLD.scope IS NOT NEW.scope
BEGIN
    DELETE FROM group_message_view WHERE message_id IN (SELECT id FROM message WHERE group_id=OLD.id);
END;
CREATE TRIGGER group_message_view_message_moved AFTER UPDATE OF group_id,org_id,user_id ON message
WHEN OLD.group_id IS NOT NEW.group_id OR OLD.org_id IS NOT NEW.org_id OR OLD.user_id IS NOT NEW.user_id
BEGIN
    DELETE FROM group_message_view WHERE message_id=OLD.id;
END;
