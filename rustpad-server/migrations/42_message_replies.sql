-- One ordinary message may refer to one strictly older message in the same
-- conversation. Neither side carries a copy of the parent's text or profile.
-- Deleting either endpoint removes the link, not the remaining message.
CREATE TABLE group_message_reply (
    message_id INTEGER PRIMARY KEY REFERENCES message(id) ON DELETE CASCADE,
    parent_id INTEGER NOT NULL REFERENCES message(id) ON DELETE CASCADE,
    CHECK (parent_id > 0 AND parent_id < message_id)
);
CREATE INDEX group_message_reply_parent ON group_message_reply(parent_id);

CREATE TRIGGER group_message_reply_same_scope
BEFORE INSERT ON group_message_reply
WHEN EXISTS (SELECT 1 FROM group_message_reply WHERE message_id=NEW.message_id)
  OR NOT EXISTS (
    SELECT 1 FROM message c JOIN message p
      ON p.id=NEW.parent_id AND p.group_id=c.group_id AND p.org_id=c.org_id
    JOIN groups g ON g.id=c.group_id AND g.org_id=c.org_id
    WHERE c.id=NEW.message_id
)
BEGIN
    SELECT RAISE(ABORT, 'invalid group reply relationship');
END;
CREATE TRIGGER group_message_reply_immutable
BEFORE UPDATE ON group_message_reply
BEGIN
    SELECT RAISE(ABORT, 'reply relationship is immutable');
END;

CREATE TABLE dm_message_reply (
    message_id INTEGER PRIMARY KEY REFERENCES dm(id) ON DELETE CASCADE,
    parent_id INTEGER NOT NULL REFERENCES dm(id) ON DELETE CASCADE,
    CHECK (parent_id > 0 AND parent_id < message_id)
);
CREATE INDEX dm_message_reply_parent ON dm_message_reply(parent_id);

CREATE TRIGGER dm_message_reply_same_scope
BEFORE INSERT ON dm_message_reply
WHEN EXISTS (SELECT 1 FROM dm_message_reply WHERE message_id=NEW.message_id)
  OR NOT EXISTS (
    SELECT 1 FROM dm c JOIN dm p ON p.id=NEW.parent_id AND p.org_id=c.org_id
    JOIN org o ON o.id=c.org_id
    WHERE c.id=NEW.message_id AND c.sender_id<>c.recipient_id
      AND ((p.sender_id=c.sender_id AND p.recipient_id=c.recipient_id)
        OR (p.sender_id=c.recipient_id AND p.recipient_id=c.sender_id))
)
BEGIN
    SELECT RAISE(ABORT, 'invalid direct reply relationship');
END;
CREATE TRIGGER dm_message_reply_immutable
BEFORE UPDATE ON dm_message_reply
BEGIN
    SELECT RAISE(ABORT, 'reply relationship is immutable');
END;
