// Real browser controller and WebRTC data channel; only the mailbox is synthetic.
import { DirectDmController, DIRECT_IP_CONSENT, directDmRequests } from "../src/directDmSignaling.ts";
import * as transport from "../src/directDmTransfer.ts";
let controller, lifetime, peers, selected, progress, active;
const fixtureBytes = () => Uint8Array.from({length: 512 * 1024}, (_, i) => (i * 31 + (i >> 8)) & 255);
const fixtureFile = () => new File([fixtureBytes()], "fixture.bin");
const shaHex = bytes => Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
async function sample(peer) {
  try {
    const reports = await peer.getStats();
    for (const t of reports.values()) {
      if (t.type !== "transport" || !t.selectedCandidatePairId) continue;
      const pair = reports.get(t.selectedCandidatePairId);
      const local = reports.get(pair?.localCandidateId), remote = reports.get(pair?.remoteCandidateId);
      if (pair?.state === "succeeded" && local?.candidateType && remote?.candidateType)
        selected = [local.candidateType, remote.candidateType];
    }
  } catch { /* a closed connection has no usable stats */ }
}
function reset({actor, generation}) {
  controller?.dispose();
  lifetime?.abort();
  lifetime = new AbortController();
  peers = []; selected = null; progress = false; active = true;
  let observed = 0;
  const wrapped = {
    ...transport,
    openDirectFilePeer(grant, scope) {
      const result = transport.openDirectFilePeer(grant, scope);
      const peer = result.peer;
      peers.push(peer);
      if (peer.getConfiguration().iceServers.length !== 0) {
        result.close(); throw new Error("External ICE configuration refused");
      }
      const observe = () => { void sample(peer); };
      peer.addEventListener("icecandidate", event => { if (event.candidate?.type === "host") observed++; });
      peer.addEventListener("connectionstatechange", observe);
      const timer = setInterval(observe, 25);
      return { peer, close() { clearInterval(timer); peer.removeEventListener("connectionstatechange", observe); result.close(); } };
    },
    async sendDirectFile(...args) {
      await transport.sendDirectFile(...args);
      if (peers[0]) await sample(peers[0]);
    },
    async receiveDirectFile(...args) {
      const receipt = await transport.receiveDirectFile(...args);
      if (peers[0]) await sample(peers[0]);
      return receipt;
    },
  };
  const scope = {
    viewerId: actor, peerId: actor === 1 ? 2 : 1, orgId: 7,
    signal: lifetime.signal, isCurrent: () => active,
  };
  const request = directDmRequests(scope, (path, options) => {
    if (options.signal.aborted) throw new Error("Fixture request aborted");
    return window.fixtureMailbox(generation, path, options.method, options.headers ?? {}, options.body ?? null);
  });
  controller = new DirectDmController(scope, request, wrapped, view => {
    if (view.state === "transferring" && (view.progress ?? 0) > 0) progress = true;
  });
  window.peerDiagnostic = () => ({
    state: controller.current.state, peers: peers.length, candidates: observed, selected,
    allClosed: peers.every(peer => peer.connectionState === "closed"), progress,
    receiptExposed: "blob" in controller.current,
  });
  return controller.start();
}
window.peerFixture = {
  reset,
  invite: consent => controller.invite(fixtureFile(), consent),
  accept: consent => controller.accept(controller.current.transfer?.id, consent),
  refresh: () => controller.refresh(),
  decline: () => controller.cancel(controller.current.transfer?.id, "decline"),
  loseScope: () => { active = false; lifetime.abort(); },
  async saveFixture() {
    const receipt = controller.takeReceipt();
    if (!receipt) return null;
    const bytes = new Uint8Array(await receipt.blob.arrayBuffer());
    const expected = fixtureBytes();
    const digest = shaHex(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));
    return { name: receipt.name, type: receipt.blob.type, size: receipt.size,
      exact: bytes.length === expected.length && bytes.every((b, i) => b === expected[i]),
      verified: digest === receipt.sha256, consumed: controller.takeReceipt() === undefined };
  },
  consent: DIRECT_IP_CONSENT,
};
