import { PEOPLE, ROUTES, MAX_MESSAGES, MAX_NOTES, MAX_PINS, createDemo, room, findMessage, searchMessages, sendMessage, togglePin, saveBrief, addNote, removeNote } from "./demo-state.js";

const $ = id => document.getElementById(id);
const compact = window.matchMedia("(max-width:740px)");
const SVG = "http://www.w3.org/2000/svg";
let state = createDemo();
let query = "";
let selection = null;
let outsideRestore = null;
let section = "chat";
let lastRoute = { chat:"launch", files:"brief" };
let chatViews = new Map();
let fileReturn = null;

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}
function icon(name) {
  const svg = document.createElementNS(SVG, "svg"), use = document.createElementNS(SVG, "use");
  svg.setAttribute("class", "icon");
  svg.setAttribute("aria-hidden", "true");
  use.setAttribute("href", "#i-" + name);
  svg.append(use);
  return svg;
}
function action(text, className, handler) {
  const button = el("button", className, text);
  button.type = "button";
  button.addEventListener("click", handler);
  return button;
}
function avatar(id) {
  const person = PEOPLE[id], node = el("span", "avatar " + person.color, person.initial);
  node.setAttribute("aria-hidden", "true");
  return node;
}
function announce(text) { $("announcement").textContent = text; }
function updateSend() {
  const rows = room(state, state.route);
  $("send").disabled = !rows || !$("message").value.trim() || rows.length >= MAX_MESSAGES;
}
function renderReply() {
  const parent = findMessage(state, state.route, state.replies[state.route]);
  $("reply-strip").hidden = !parent;
  $("reply-author").textContent = parent ? PEOPLE[parent.author].name : "";
  $("reply-preview").textContent = parent?.body ?? "";
}
function clearSearch() {
  query = ""; $("search").value = ""; renderMessages();
}
function toggleSearch(open) {
  $("search-line").hidden = !open;
  $("toggle-search").setAttribute("aria-expanded", String(open));
  if (open) $("search").focus();
  else { clearSearch(); $("toggle-search").focus(); }
}
function jump(id) {
  if (!findMessage(state, state.route, id)) return;
  if ($("detail-sheet").open) $("detail-sheet").close();
  clearSearch();
  const row = $("messages").querySelector('[data-message-id="' + id + '"]');
  row?.focus({ preventScroll:true });
  row?.scrollIntoView({ block:"nearest" });
}
function positionActions(trigger) {
  const menu = $("action-sheet"), anchor = trigger.getBoundingClientRect(), rect = menu.getBoundingClientRect();
  const gap = 4, edge = 8;
  const left = Math.max(edge, Math.min(anchor.right - rect.width, window.innerWidth - rect.width - edge));
  const below = anchor.bottom + gap;
  const top = Math.max(edge, Math.min(below + rect.height <= innerHeight - edge ? below : anchor.top - rect.height - gap, innerHeight - rect.height - edge));
  // CSSOM properties, not HTML style strings; compatible with the strict static CSP.
  menu.style.left = left + "px"; menu.style.top = top + "px";
}
function openActions(id, trigger) {
  if (selection?.trigger === trigger) { dismissActions(); return; }
  if (selection) dismissActions(false);
  const key = state.route, msg = findMessage(state, key, id);
  if (!msg) return;
  selection = { key, id, trigger };
  trigger.setAttribute("aria-expanded", "true");
  $("action-pin").hidden = !Object.hasOwn(state.pins, key);
  $("pin-action-label").textContent = state.pins[key]?.includes(id) ? "Unpin message" : "Pin message";
  const menu = $("action-sheet");
  menu.hidden = false;
  if (typeof menu.showPopover === "function") menu.showPopover();
  positionActions(trigger);
  $("action-reply").focus({ preventScroll:true });
}
function dismissActions(restore = true) {
  const previous = selection; selection = null;
  if (!previous) return null;
  const menu = $("action-sheet");
  if (typeof menu.hidePopover === "function" && menu.matches(":popover-open")) menu.hidePopover();
  menu.hidden = true;
  previous.trigger.setAttribute("aria-expanded", "false");
  if (restore && previous.trigger.isConnected) previous.trigger.focus({ preventScroll:true });
  return previous;
}
// The nonmodal menu closes on normal outside interactions without trapping focus.
document.addEventListener("pointerdown", event => {
  outsideRestore = null;
  if (selection && !$("action-sheet").contains(event.target) && !selection.trigger.contains(event.target)) {
    const previous = dismissActions();
    // A blank-area press may blur the newly focused opener after pointerdown.
    // Restore it on click, without stealing focus from the next actual control.
    if (!event.target.closest("button,a[href],input,textarea,select")) outsideRestore = previous.trigger;
  }
}, true);
document.addEventListener("click", event => {
  const trigger = outsideRestore; outsideRestore = null;
  if (trigger?.isConnected && !selection && !event.target.closest("button,a[href],input,textarea,select"))
    trigger.focus({ preventScroll:true });
}, true);
document.addEventListener("focusin", event => {
  if (selection && !$("action-sheet").contains(event.target) && !selection.trigger.contains(event.target)) dismissActions(false);
});
$("timeline").addEventListener("scroll", () => { if (selection) dismissActions(); }, { passive:true });
window.addEventListener("resize", () => { if (selection) dismissActions(); });
$("action-sheet").addEventListener("keydown", event => {
  if (!selection || event.isComposing) return;
  const items = [...$("action-sheet").querySelectorAll("button:not([hidden])")];
  if (event.key === "Tab") { dismissActions(); return; }
  if (!["ArrowUp","ArrowDown","Home","End"].includes(event.key)) return;
  event.preventDefault();
  const index = items.indexOf(document.activeElement);
  const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1
    : (index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
  items[next]?.focus({ preventScroll:true });
});
$("action-reply").addEventListener("click", () => {
  const selected = dismissActions(false);
  if (!selected || state.route !== selected.key) return;
  state.replies[state.route] = selected.id; renderReply(); $("message").focus();
});
$("action-pin").addEventListener("click", () => {
  const selected = dismissActions();
  if (!selected || state.route !== selected.key) return;
  const result = togglePin(state, selected.key, selected.id);
  renderPins();
  selected.trigger.focus({ preventScroll:true });
  announce(result === null ? "The demo pin limit is reached." : result ? "Message pinned." : "Message unpinned.");
});
function renderMessages() {
  if (selection) dismissActions(false);
  const list = $("messages"), key = state.route, rows = searchMessages(state, key, query);
  $("search-status").textContent = query ? rows.length + " matching " + (rows.length === 1 ? "message" : "messages") : "";
  $("clear-search").hidden = !query;
  $("day-marker").hidden = Boolean(query);
  list.replaceChildren();
  if (!rows.length) { list.append(el("li", "empty", "No matching messages.")); return; }
  for (const msg of rows) {
    const mine = msg.author === "ari", person = PEOPLE[msg.author];
    const row = el("li", "message-row " + (mine ? "mine " : "") + person.color);
    row.dataset.messageId = String(msg.id); row.tabIndex = -1;
    const content = el("div", "message-content"), heading = el("div", "msg-heading");
    heading.append(el("strong", "", mine ? "You" : person.name), el("time", "", msg.time));
    const bubble = el("div", "bubble"), parent = findMessage(state, key, msg.replyTo);
    if (parent) {
      const quote = el("div", "quote");
      quote.append(el("strong", "", PEOPLE[parent.author].name), document.createTextNode(parent.body));
      bubble.append(quote);
    }
    bubble.append(el("p", "message-body", msg.body));
    if (msg.file === "brief") {
      const file = action("", "room-file", () => openFile("brief", msg.id));
      file.append(icon("doc"), document.createTextNode("Launch brief.md"));
      bubble.append(file);
    }
    content.append(heading, bubble);
    const more = action("", "icon-btn more", () => openActions(msg.id, more));
    more.append(icon("more")); more.title = "Message actions";
    more.setAttribute("aria-label", "More actions for " + person.name + "’s message at " + msg.time);
    more.setAttribute("aria-haspopup", "menu");
    more.setAttribute("aria-expanded", "false");
    more.setAttribute("aria-controls", "action-sheet");
    // Native context actions (secondary click/long press when supplied by the browser).
    // Touch also has a visible tap target: neither gestures nor hover are required.
    bubble.addEventListener("contextmenu", event => {
      if (event.target.closest("button") || window.getSelection()?.toString()) return;
      event.preventDefault(); more.focus({ preventScroll:true }); openActions(msg.id, more);
    });
    if (mine) row.append(more, content); else row.append(avatar(msg.author), content, more);
    list.append(row);
  }
}
function renderPins() {
  const key = state.route, ids = state.pins[key], box = $("pins");
  $("pins-section").hidden = !ids;
  $("pin-bar").hidden = !ids?.length;
  const first = ids?.length ? findMessage(state, key, ids[0]) : null;
  $("pin-preview").textContent = first ? first.body : "";
  $("pin-count").textContent = ids ? ids.length + " / " + MAX_PINS : "";
  box.replaceChildren();
  if (!ids) return;
  if (!ids.length) box.append(el("p", "empty", "No pinned messages yet."));
  for (const id of ids) {
    const msg = findMessage(state, key, id); if (!msg) continue;
    const button = action("", "pin-card", () => jump(id));
    button.append(el("strong", "", PEOPLE[msg.author].name), el("span", "", msg.body));
    box.append(button);
  }
}
function renderBoard() {
  const board = $("board"); board.replaceChildren();
  for (const note of state.notes) {
    const card = el("article", "note");
    const remove = action("Remove", "", () => {
      if (removeNote(state, note.id)) { renderBoard(); $("board-note").focus(); announce("Note removed."); }
    });
    remove.setAttribute("aria-label", "Remove note: " + note.body);
    card.append(el("p", "", note.body), remove); board.append(card);
  }
  if (!state.notes.length) board.append(el("p", "empty", "Add an idea to start your board."));
  $("add-note").disabled = !$("board-note").value.trim() || state.notes.length >= MAX_NOTES;
}
function updateSidebar(next) {
  section = next;
  $("side-title").textContent = next === "chat" ? "Conversations" : "Shared files";
  $("chat-nav").hidden = next !== "chat"; $("files-nav").hidden = next !== "files";
  document.querySelectorAll("[data-section]").forEach(btn => {
    if (btn.dataset.section === next) btn.setAttribute("aria-current", "true");
    else btn.removeAttribute("aria-current");
  });
}
function rememberChat() {
  if (!room(state, state.route)) return;
  state.drafts[state.route] = $("message").value;
  if (!compact.matches || $("panes").dataset.mobile === "detail")
    chatViews.set(state.route, { query, open:!$("search-line").hidden, scroll:$("timeline").scrollTop });
}
function showList() {
  if (selection) dismissActions(false);
  rememberChat();
  $("panes").dataset.mobile = "list";
  $("side-title").focus();
}
function openFile(route, messageId = null, fromList = false) {
  const origin = room(state, state.route) ? state.route : lastRoute.chat;
  if (messageId !== null) fileReturn = { kind:"chat", route:origin, messageId };
  else if (compact.matches && fromList) fileReturn = { kind:"files", route:origin };
  else if (room(state, state.route) || !fileReturn) fileReturn = { kind:"chat", route:origin };
  renderRoute(route);
}
function backFromFile() {
  const back = fileReturn ?? { kind:"chat", route:lastRoute.chat };
  if (back.kind === "files" && compact.matches) {
    updateSidebar("files"); showList();
    $("files-nav").querySelector('[aria-current="true"]')?.focus();
    return;
  }
  fileReturn = null;
  renderRoute(back.route);
  if (back.messageId !== undefined) {
    const opener = $("messages").querySelector('[data-message-id="' + back.messageId + '"] .room-file');
    opener?.focus({preventScroll:true}); opener?.scrollIntoView({block:"nearest"});
  }
}
function updateBack(chat) {
  $("back-list").hidden = !chat;
  $("back-conversation").hidden = chat;
  const label = fileReturn?.kind === "files" && compact.matches ? "Back to files" : "Back to conversation";
  $("back-conversation").setAttribute("aria-label", label);
  $("back-conversation").title = label;
}
function renderRoute(route, focus = true, remember = true) {
  if (!Object.hasOwn(ROUTES, route)) return;
  if (selection) dismissActions(false);
  if (remember) rememberChat();
  state.route = route;
  const view = ROUTES[route], chat = Boolean(room(state, route));
  if (chat) fileReturn = null;
  updateSidebar(chat ? "chat" : "files");
  lastRoute[section] = route;
  $("panes").dataset.mobile = "detail";
  document.querySelectorAll("[data-route]").forEach(node => {
    if (node.dataset.route === route) node.setAttribute("aria-current", "true");
    else node.removeAttribute("aria-current");
  });
  $("panel-title").textContent = view.title.replace(/^# /, "");
  $("panel-description").textContent = view.kind === "group" ? "Group · 3 members" : view.kind === "dm" ? "Direct message" : view.description;
  $("panel-symbol").replaceChildren(view.kind === "dm" ? avatar("mira") : icon(chat ? "hash" : view.kind === "document" ? "doc" : "board"));
  $("chat-view").hidden = !chat; $("brief-view").hidden = view.kind !== "document"; $("board-view").hidden = view.kind !== "board";
  updateBack(chat);
  $("toggle-search").hidden = !chat; $("toggle-search").setAttribute("aria-expanded", "false"); $("search-line").hidden = true;
  if (chat) {
    const saved = chatViews.get(route);
    query = saved?.query ?? ""; $("search").value = query; $("message").value = state.drafts[route] ?? "";
    $("search-line").hidden = !saved?.open;
    $("toggle-search").setAttribute("aria-expanded", String(Boolean(saved?.open)));
    $("message").placeholder = view.kind === "group" ? "Message #" + $("panel-title").textContent.toLowerCase() + "…" : "Message Mira…";
    renderMessages(); renderReply(); updateSend();
    $("timeline").scrollTop = saved?.scroll ?? $("timeline").scrollHeight;
  } else if (view.kind === "document") {
    $("document").value = state.briefDraft;
    $("doc-status").textContent = state.briefDraft === state.brief ? "Local sample file" : "Unsaved local changes";
  } else renderBoard();
  renderPins();
  if (focus) $("panel-title").focus({ preventScroll:true });
}
document.querySelectorAll("[data-route]").forEach(node => node.addEventListener("click", () => {
  const route = node.dataset.route;
  if (room(state, route)) renderRoute(route);
  else openFile(route, null, true);
}));
document.querySelectorAll("[data-section]").forEach(node => node.addEventListener("click", () => {
  if (compact.matches) { updateSidebar(node.dataset.section); showList(); }
  else if (node.dataset.section === "files") openFile(lastRoute.files);
  else renderRoute(lastRoute.chat);
}));
$("back-list").addEventListener("click", showList);
$("back-conversation").addEventListener("click", backFromFile);
compact.addEventListener("change", () => {
  if (!compact.matches && $("panes").dataset.mobile === "list") {
    if (section === "files") openFile(lastRoute.files);
    else renderRoute(lastRoute.chat, false);
  } else updateBack(Boolean(room(state, state.route)));
});
$("toggle-search").addEventListener("click", () => toggleSearch($("search-line").hidden));
$("search").addEventListener("input", () => { query = $("search").value.trim(); renderMessages(); });
$("clear-search").addEventListener("click", () => { clearSearch(); $("search").focus(); });
$("close-search").addEventListener("click", () => toggleSearch(false));
function openDetails() { if (selection) dismissActions(false); $("detail-sheet").showModal(); }
$("details").addEventListener("click", openDetails);
$("pin-bar").addEventListener("click", () => { openDetails(); $("pins").querySelector("button")?.focus(); });
document.querySelectorAll("[data-close]").forEach(button => button.addEventListener("click", () => button.closest("dialog").close()));
document.querySelectorAll("dialog").forEach(dialog => dialog.addEventListener("click", event => {
  if (event.target !== dialog) return;
  const r = dialog.getBoundingClientRect();
  if (event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom) dialog.close();
}));
document.addEventListener("keydown", event => {
  if (event.key !== "Escape" || event.isComposing || document.querySelector("dialog[open]")) return;
  if (selection) { event.preventDefault(); dismissActions(); return; }
  // The compact list hides the current room. Do not consume its hidden controls.
  if (compact.matches && $("panes").dataset.mobile === "list") { $("exit-demo").focus(); return; }
  if (!room(state, state.route)) { event.preventDefault(); backFromFile(); }
  else if (!$("search-line").hidden) { event.preventDefault(); toggleSearch(false); }
  else if (!$("reply-strip").hidden && !$("chat-view").hidden) { event.preventDefault(); cancelReply(); }
  else if (compact.matches && $("panes").dataset.mobile === "detail") { event.preventDefault(); showList(); }
  else { $("exit-demo").focus(); }
});
function submit() {
  const key = state.route;
  if (!sendMessage(state, key, $("message").value, state.replies[key] ?? null)) return;
  delete state.replies[key]; state.drafts[key] = ""; $("message").value = "";
  clearSearch(); renderReply(); updateSend();
  $("timeline").scrollTop = $("timeline").scrollHeight;
  $("message").focus(); announce("Sample message added.");
}
$("message").addEventListener("input", () => { state.drafts[state.route] = $("message").value; updateSend(); });
$("message").addEventListener("keydown", event => {
  if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && !event.isComposing) { event.preventDefault(); submit(); }
});
$("send").addEventListener("click", submit);
function cancelReply() { delete state.replies[state.route]; renderReply(); $("message").focus(); }
$("cancel-reply").addEventListener("click", cancelReply);
$("document").addEventListener("input", () => { state.briefDraft = $("document").value; $("doc-status").textContent = "Unsaved local changes"; });
$("save-document").addEventListener("click", () => {
  if (saveBrief(state, $("document").value)) $("doc-status").textContent = "Changes saved in this tab";
});
$("board-note").addEventListener("input", () => { $("add-note").disabled = !$("board-note").value.trim() || state.notes.length >= MAX_NOTES; });
function submitNote() {
  if (!addNote(state, $("board-note").value)) return;
  $("board-note").value = ""; renderBoard(); $("board-note").focus(); announce("Sample note added.");
}
$("add-note").addEventListener("click", submitNote);
$("board-note").addEventListener("keydown", event => { if (event.key === "Enter" && !event.isComposing) { event.preventDefault(); submitNote(); } });
$("reset").addEventListener("click", () => {
  $("detail-sheet").close(); state = createDemo(); query = ""; lastRoute = { chat:"launch", files:"brief" };
  chatViews.clear(); fileReturn = null;
  $("message").value = ""; $("search").value = ""; $("document").value = state.brief; $("board-note").value = "";
  $("board").replaceChildren(); $("messages").replaceChildren(); renderRoute("launch", true, false); announce("The fictional workspace has been reset.");
});
renderRoute("launch", false, false);
