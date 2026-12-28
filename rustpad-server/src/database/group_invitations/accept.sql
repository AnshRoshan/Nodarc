-- A single DB statement is the consent boundary. The AFTER INSERT trigger
-- consumes the offer; grant, consume and audit share the caller's transaction.
INSERT INTO group_member(group_id,user_id,role)
SELECT c.group_id,c.recipient,'member' FROM group_invitation_current c
JOIN session s ON s.user_id=c.recipient AND s.token_digest=?3 AND s.expires_at>CAST(strftime('%s','now') AS INTEGER)
WHERE c.id=?1 AND c.boot_id=?2
RETURNING group_id, user_id
