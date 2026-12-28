DELETE FROM group_invitation WHERE id=?1 AND group_id=?2 AND boot_id=?3
  AND expires_at>CAST(strftime('%s','now') AS INTEGER)
  AND EXISTS(SELECT 1 FROM session s JOIN group_invitation_manager m
    ON m.manager=s.user_id AND m.group_id=group_invitation.group_id
    WHERE s.token_digest=?4 AND s.expires_at>CAST(strftime('%s','now') AS INTEGER))
RETURNING group_id
