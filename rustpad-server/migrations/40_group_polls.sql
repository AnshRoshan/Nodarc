-- A native poll is one group chat message with immutable ordered options.
-- Its author, group, timestamps and retention are those of the message.
CREATE TABLE group_poll_option (
    message_id INTEGER NOT NULL REFERENCES message(id) ON DELETE CASCADE,
    position INTEGER NOT NULL CHECK (position BETWEEN 1 AND 6),
    label TEXT NOT NULL CHECK (
        length(trim(label)) > 0 AND length(CAST(label AS BLOB)) <= 160
    ),
    PRIMARY KEY (message_id, position),
    UNIQUE (message_id, label COLLATE NOCASE)
);

-- One current choice per voter. A composite FK prevents voting for an option
-- in another poll, and all rows disappear with the message or voter account.
CREATE TABLE group_poll_vote (
    message_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    position INTEGER NOT NULL,
    PRIMARY KEY (message_id, user_id),
    FOREIGN KEY (message_id, position)
        REFERENCES group_poll_option(message_id, position) ON DELETE CASCADE
);
CREATE INDEX group_poll_vote_option ON group_poll_vote(message_id, position);

-- Votes from deleted accounts cascade. Retract old choices when the account
-- changes organizations or owner role, rather than carrying a previous
-- tenant's voter identity into future single-organization archives.
CREATE TRIGGER group_poll_voter_scope_changed
AFTER UPDATE OF org_id, role ON users
WHEN OLD.org_id IS NOT NEW.org_id OR OLD.role IS NOT NEW.role
BEGIN
    DELETE FROM group_poll_vote WHERE user_id = OLD.id;
END;
