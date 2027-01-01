# Nodarc — product information

This repository document describes the reviewed source and intended responsible use; it is not a signed agreement, an approved deployment-specific privacy notice, or a compliance certification. Product features and processing depend on the exact build and operator configuration.

## About

Nodarc is a self-hosted team workspace with scoped chat, file sharing and real-time collaboration. Accounts belong to a server operated by the installation owner; it is trusted infrastructure, not an end-to-end encrypted messaging service.

## Privacy and data handling

The server stores organization/workspace membership, account/session data, messages, collaborative document/spreadsheet/whiteboard data, attachments and associated metadata. Application ZIP exports and whole-volume snapshots contain sensitive material and must be protected. The existing deployment documentation distinguishes workspace/organization deletion from backup and data-key handling; deletion from the control database is not a guarantee of backup erasure. Local PWA/browser caches coexist with server data. Optional peer/media capabilities depend on actual version and configuration; review endpoints, permissions, source data and retention before enabling. Operators decide membership access, retention and incident handling.

## Cookies and browser storage

Operators should configure approved HTTPS session cookies (`COOKIE_SECURE=1` documented for internet use) and inventory actual browser storage and PWA cache behavior. Avoid treating a shared-device browser as a confidentiality boundary. The static showcase uses sample data, separate from real collaboration.

## Terms and responsible use (draft guidance)

Only use workspaces, documents and uploads that you are authorized to access or share. Respect organization permissions, verify destinations before sending or exporting, and do not rely on simulated showcase state as a live collaboration result. This guidance does not modify the MIT grant.

## Software licensing and notices

Preserve [MIT license](LICENSE), [source provenance](PROVENANCE.md) and existing notices (including fonts and other bundled assets); upstream source and content rights remain separate.

## Security

See [SECURITY.md](SECURITY.md) and [DEPLOY.md](DEPLOY.md) for HTTPS, first-run owner controls, scoped access, data key limits, backups and disclosure. Treat trusted administrators and storage as capable of accessing retained materials; do not claim end-to-end encryption.

## Accessibility

Qualify chat, composer, collaborative editors, switching/navigation and consent dialogs with keyboard and assistive devices on supported browsers; individual accessibility checks do not establish full conformance.

## Help, support and contact

Use the issue tracker for synthetic bug reports and feature requests; follow the private vulnerability route in SECURITY.md. Each self-host operator must publish an actual local support/security and privacy contact, retention and deletion process.

## Before real-user collection or distribution

For the exact installation, record the responsible operator and publisher, approved contact and request/escalation process, audience and jurisdiction, itemized data and purpose, access and transfers, applicable lawful basis and notices, retention and backup/deletion processes, approved third-party notices and project distribution terms as applicable. Verify actual behavior and obtain suitable legal review before publishing binding terms or collecting personal data. If no live service exists, do not invent one.

References: [GitHub repository licensing guidance](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/customizing-your-repository/licensing-a-repository), [Open Source Definition](https://opensource.org/osd), and [India's DPDP Rules 2025 official Gazette (staged commencement; check applicability)](https://www.meity.gov.in/static/uploads/2025/11/53450e6e5dc0bfa85ebd78686cadad39.pdf).
