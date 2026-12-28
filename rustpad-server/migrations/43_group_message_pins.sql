-- An explicit reference to an existing group message, never a copy of its body.
CREATE TABLE group_message_pin (
    message_id INTEGER PRIMARY KEY REFERENCES message(id) ON DELETE CASCADE CHECK (message_id > 0),
    group_id INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE CHECK (group_id > 0),
    pinned_at INTEGER NOT NULL CHECK (typeof(pinned_at) = 'integer' AND pinned_at >= 0)
);
CREATE INDEX group_message_pin_list ON group_message_pin(group_id, pinned_at DESC, message_id DESC);

-- Archive restore uses the same storage rules as ordinary requests.
CREATE TRIGGER group_message_pin_scope_capacity
BEFORE INSERT ON group_message_pin
WHEN NOT EXISTS (
    SELECT 1 FROM message m JOIN groups g ON g.id=m.group_id AND g.org_id=m.org_id
    WHERE m.id=NEW.message_id AND g.id=NEW.group_id AND g.scope IN ('group','org')
) OR (SELECT COUNT(*) FROM group_message_pin WHERE group_id=NEW.group_id) >= 20
BEGIN
    SELECT RAISE(ABORT, 'invalid or full group pin collection');
END;
CREATE TRIGGER group_message_pin_immutable
BEFORE UPDATE ON group_message_pin
BEGIN
    SELECT RAISE(ABORT, 'remove and add pins explicitly');
END;
CREATE TRIGGER group_message_pin_message_moved
AFTER UPDATE OF group_id, org_id ON message
WHEN OLD.group_id IS NOT NEW.group_id OR OLD.org_id IS NOT NEW.org_id
BEGIN
    DELETE FROM group_message_pin WHERE message_id=NEW.id;
END;
CREATE TRIGGER group_message_pin_group_changed
AFTER UPDATE OF scope, org_id ON groups
WHEN OLD.scope IS NOT NEW.scope OR OLD.org_id IS NOT NEW.org_id
BEGIN
    DELETE FROM group_message_pin WHERE group_id=NEW.id;
END;
