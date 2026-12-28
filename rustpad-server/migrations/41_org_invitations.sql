-- One-time ordinary-member account invitations. Store only a token digest;
-- the independently generated management id is never a redeem credential.
-- This is deliberately transient and is excluded from portable archives.
CREATE TABLE org_invitation (
    id TEXT PRIMARY KEY NOT NULL CHECK (length(id)=64 AND id NOT GLOB '*[^0-9a-f]*'),
    token_hash TEXT NOT NULL UNIQUE CHECK (length(token_hash)=64 AND token_hash NOT GLOB '*[^0-9a-f]*'),
    boot_id TEXT NOT NULL CHECK (length(boot_id)=64 AND boot_id NOT GLOB '*[^0-9a-f]*'),
    org_id INTEGER NOT NULL REFERENCES org(id) ON DELETE CASCADE,
    issued_by INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    issuer_role TEXT NOT NULL CHECK (issuer_role IN ('root','admin')),
    username TEXT NOT NULL UNIQUE CHECK (length(CAST(username AS BLOB)) BETWEEN 1 AND 120),
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL CHECK (expires_at>created_at AND expires_at-created_at<=86400)
);
CREATE INDEX org_invitation_org_expiry ON org_invitation(org_id, expires_at);
CREATE INDEX org_invitation_expiry ON org_invitation(expires_at);

-- Revocation on a scope change is permanent, including demote/re-promote ABA.
CREATE TRIGGER org_invitation_issuer_scope_changed
AFTER UPDATE OF role, org_id ON users
WHEN OLD.role IS NOT NEW.role OR OLD.org_id IS NOT NEW.org_id
BEGIN
    DELETE FROM org_invitation WHERE issued_by=OLD.id;
END;

-- A separately provisioned or renamed account wins the username. Its old
-- pending link must not become valid again if that account later disappears.
CREATE TRIGGER org_invitation_username_taken_after_insert AFTER INSERT ON users
BEGIN
    DELETE FROM org_invitation WHERE username=NEW.email;
END;
CREATE TRIGGER org_invitation_username_taken_after_update AFTER UPDATE OF email ON users
WHEN OLD.email IS NOT NEW.email
BEGIN
    DELETE FROM org_invitation WHERE username=NEW.email;
END;
