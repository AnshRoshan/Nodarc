# Referencing GitHub in chat

In a channel or direct message, write `repo:example/project` for a repository,
`pr:example/project#42` for a pull request, or
`issue:example/project#42` for an issue. The reference becomes a link when the
message is displayed. Use backticks to show an example without linking it.

The adjacent GitHub shortcuts menu opens relevant pages in a new tab: the PR
conversation, files, commits or checks; the issue discussion; or repository
issues, pull requests and Actions. Copy the canonical link from the same menu.
No request to GitHub is made by opening the menu or copying a link. Only
choosing an external page navigates there, without a Nodarc referrer.

Nodarc does not fetch GitHub status, check that a repository exists, or connect
a GitHub account. This is intentional: authenticated GitHub access happens in
your own browser on GitHub, and Nodarc keeps its same-origin connection policy.
GitHub controls whether you may view the page; private repositories may require
sign-in. The reference itself is visible to the people who can read the chat,
so do not paste credentials or private repository names into an inappropriate
conversation.
