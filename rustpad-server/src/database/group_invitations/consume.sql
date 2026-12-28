-- Confirms the real current recipient session, the exact boot, expiry,
-- current issuer authority, recipient eligibility and unenrolled group.
-- Declining only consumes the offer; its audit shares the transaction.
DELETE FROM group_invitation WHERE id=(
    SELECT c.id FROM group_invitation_current c
    JOIN session s ON s.user_id=c.recipient AND s.token_digest=?3 AND s.expires_at>CAST(strftime('%s','now') AS INTEGER)
    WHERE c.id=?1 AND c.boot_id=?2)
RETURNING group_id, recipient
