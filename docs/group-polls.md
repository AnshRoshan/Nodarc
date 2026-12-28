# Group polls

Use **Create group poll** beside the chat composer in a shared group. Enter
a short question and two to six distinct options, then choose **Post poll**.
Polls are conversation messages, not external integrations.

Choose an option to vote. Selecting another option replaces your existing
choice; it does not add a second vote. Use **Withdraw vote** to remove your
own choice without voting for a different option. Each option shows its exact
vote count, rounded share of votes and current lead or tie. With no votes there
is no leader or percentage. Use **Copy poll results** to copy a plain-text
snapshot of the question and aggregate totals; it excludes the viewer's choice
and voter identities. The poll displays your own choice, never a voter list.
Results update with the group's existing chat refresh. Poll creation and voting are available only to people currently
authorized to access the shared group, not direct or personal chats.

Questions and options cannot be edited after creation. The author or an
authorized group moderator can delete the message, which also removes its
options and votes. Clearing a conversation removes all its polls. An account's
choices are removed if the account is deleted or its organization or role
changes. Past votes from a former group member remain in the aggregate while
their account is still in the organization's scope, but they cannot change or
withdraw their vote unless they regain access.

Polls are stored by Nodarc and carry no credentials. Whole-instance and
organization backups preserve their options and votes. An archive containing
polls is export version 2, which prevents older archive readers from silently
discarding poll data. Those backups require a poll-capable release; old version
1 backups continue to restore normally.
