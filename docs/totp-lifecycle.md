# Authenticator enrollment lifecycle

Authenticator setup is available only while two-factor authentication is off.
An already-enabled factor is not replaced by setup; recovery, or password-
confirmed disable followed by a new setup, is required to change it. Reload
settings if setup or confirmation reports a conflict.

Initial enrollment can be restarted while pending. A confirmation applies only
to the exact pending seed and credential snapshot whose code was checked. A
password-confirmed disable cannot clear a newer factor or a changed password.
Every mutation also checks the current initiating session at the database
write. Setup responses carrying the enrollment secret are explicitly no-store.
Seeds continue to be sealed at rest, and are not emitted to logs or audit data.

Self-service enrollment and removal retain existing sign-in sessions, matching
the existing product workflow. Administrative recovery revokes the affected
account's sessions. Keep administrator and host-level recovery procedures
available for a lost authenticator.
