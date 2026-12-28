-- No group directory, group ID, chat content, usernames or emails.
SELECT c.id,
       CASE WHEN length(c.group_name)>160 THEN substr(c.group_name,1,159)||'…' ELSE c.group_name END AS group_name,
       c.created_at,c.expires_at
FROM group_invitation_current c
JOIN session s ON s.user_id=c.recipient AND s.token_digest=?1 AND s.expires_at>CAST(strftime('%s','now') AS INTEGER)
WHERE c.boot_id=?2
ORDER BY c.created_at DESC,c.id
LIMIT 20
