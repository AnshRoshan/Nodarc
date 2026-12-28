SELECT c.id,c.recipient,c.created_at,c.expires_at
FROM group_invitation_current c
JOIN group_invitation_manager mgr ON mgr.group_id=c.group_id
JOIN session s ON s.user_id=mgr.manager AND s.token_digest=?1 AND s.expires_at>CAST(strftime('%s','now') AS INTEGER)
WHERE c.group_id=?2 AND c.boot_id=?3
ORDER BY c.created_at DESC,c.id
LIMIT 64
