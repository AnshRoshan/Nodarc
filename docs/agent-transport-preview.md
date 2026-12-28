# External agent transport (preview)

This is the first, intentionally limited bring-your-own-agent transport. It is
not a GitHub connector, remote shell, local file browser, hosted model, or agent
execution engine. The room panel is opt-in: no agent sees or acts on ordinary
chat messages, and no runner starts automatically.

## Try a fixed demonstration reply

1. In a group conversation, open **External agent** in the header. A group
   manager chooses **Create pairing token**. Copy the one-time token.
2. From a source checkout, run the dependency-free reference client with Node.js
   22 or newer. For a trusted local installation, the default address is
   loopback:

   ```sh
   node scripts/agent-runner-preview.mjs
   ```

   For a deployed installation, pass its HTTPS origin (not a URL containing a
   token). The client asks for the pairing token in a hidden terminal prompt;
   paste it there, then press Enter. Never put tokens into command arguments,
   shell history, URLs, or group chat.
3. When the room panel reports **Paired**, type a request in **Ask the external
   agent** and select **Ask agent**. The reference runner waits up to two
   minutes for one explicit request, returns a fixed transport confirmation,
   and exits. It ignores the prompt's meaning: there is no model, provider,
   repository, file, shell, or AI execution in this demo.
4. The latest request and reply appear in the panel. A requester or manager
   can cancel a pending request. Revoke the pairing to enroll a different
   runner. Pairing is not a live indicator that the process is still running.

The panel never persists or logs pairing tokens. Closing it, changing groups,
or expiry removes the one-time token from the view. The current turn is
transient, visible to authorized group members, and is not ordinary chat
history.

## API contract

An authorized group manager can create a pairing token, valid for five
minutes and usable once. A runner exchanges it for a one-hour group-bound
bearer. Pair using HTTPS (or trusted local loopback for development). Keep all
bearers in process memory; do not paste them into room chat, logs, URLs, or
shell history.

All human requests require an existing authenticated session and follow the
same group access checks as ordinary chat. For mutations, set
`X-Cortex-Agent-Action: 1` and send JSON; the existing `X-Cortex-EPK` chat
encryption is supported. Data responses are not cacheable. API paths below are
relative to `/api`.

* `GET /group-agents/{group_id}` returns the group-specific status and its
  latest transient turn. "Paired" indicates an enrollment, not runner liveness.
* `POST /group-agents/{group_id}`, action `enroll` or `revoke`: manager-only.
  Enrollment returns the pairing token once; explicitly revoke before renewing
  a live enrollment.
* Same POST, action `ask` with `prompt` (max 4,000 UTF-8 bytes): a member
  explicitly requests one group-visible reply. All authorized readers of that
  room can read the request/result; share no unexpected sensitive context.
* Same POST, action `cancel` with `turn_id`: the requester or authorized room
  manager can cancel a pending turn.
* `POST /agent-runner`, action `pair` with the pairing token in the
  Authorization Bearer header: returns the runner token once.
* Same POST, action `claim` with the runner bearer: returns a single pending
  turn's ID, explicit prompt, and expiry, or a null turn. No room history,
  repository metadata, identities or files are exposed to the runner.
* Same POST, action `reply` with `turn_id` and `response` (max 8,000 UTF-8
  bytes): accepts one response for a still-claimed request in this group.

No automatic retries: if a claim acknowledgement is lost, the request is still
claimed; cancel it explicitly or wait for expiry. Revocation, membership loss,
scope change, and expiry deny late replies. An enrollment cannot survive a
process restart. Request/result records expire after at most ten minutes (or
sooner if the enrollment expires), and are replaced by the next explicit
request; these are not durable chat records and are omitted from portable
instance/organization exports. Maintenance removes expired database rows;
operators should still protect raw SQLite backups.

A later step can add a real ACP adapter. Adding an adapter does not grant the
agent access to files, history, GitHub or a human's account. The reference
client demonstrates transport, not an ACP integration.
