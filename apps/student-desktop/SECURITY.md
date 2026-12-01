# Security policy

This public repository has no released supported version yet. Report vulnerabilities privately through GitHub Security Advisories when enabled, or contact repository owners using an established private channel. Do not publish exploit details in an issue. Include affected revision, impact and reproducible steps; never include user data, credentials or private backend implementation details.

Revoke and rotate exposed credentials immediately. Never commit API/OCI/database credentials, signing keys, private tests, backend source or confidential organization configuration. Security scanning and push protection depend on GitHub plan/settings and are not enabled merely by workflow files.

## Local data and shared computers

The desktop app keeps each signed-in student's drafts, notes, attempts and buffers in a per-user scope inside a local SQLite database, and binds the active user to the stored auth session in Rust so the webview cannot switch the database owner to an arbitrary id without a matching credential.

That isolation is enforced by the application, not by the operating system. A local SQLite file is readable by any process running under the same OS account, so this does **not** protect a student's work from a determined attacker who has the same Windows/macOS/Linux account. It protects against one student using the app as a different student on a shared PC (the app scopes reads/writes to the signed-in user and refuses mismatches); it is not a defense against same-account tampering or file copying. Encrypting private rows per user is a possible future hardening step, not a current guarantee. Do not claim it isolates students who share a single OS account from a determined attacker.
