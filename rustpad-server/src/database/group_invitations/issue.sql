-- ?1=id, ?2=boot, ?3=group, ?4=recipient, ?5=issuer session.
-- Single guarded insert; no membership is added. Stale or previous-boot
-- rows in this pair/group/recipient are reclaimed by the caller first.
INSERT INTO group_invitation(id,boot_id,group_id,issued_by,recipient,created_at,expires_at)
SELECT ?1,?2,mgr.group_id,mgr.manager,r.id,clock.now,clock.now+259200
FROM (SELECT CAST(strftime('%s','now') AS INTEGER) AS now) clock
JOIN session s ON s.token_digest=?5 AND s.expires_at>clock.now
JOIN group_invitation_manager mgr ON mgr.manager=s.user_id AND mgr.group_id=?3
JOIN users r ON r.id=?4 AND r.org_id=mgr.org_id AND r.role='user'
WHERE r.id<>mgr.manager
  AND NOT EXISTS(SELECT 1 FROM group_member gm WHERE gm.group_id=mgr.group_id AND gm.user_id=r.id)
  AND (SELECT count(*) FROM group_invitation WHERE group_id=?3 AND boot_id=?2 AND expires_at>clock.now)<64
  AND (SELECT count(*) FROM group_invitation WHERE recipient=?4 AND boot_id=?2 AND expires_at>clock.now)<20
ON CONFLICT DO NOTHING
