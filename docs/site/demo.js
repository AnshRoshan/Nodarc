import { PEOPLE, ROUTES, MAX_MESSAGES, MAX_NOTES, MAX_PINS, createDemo, room, findMessage, searchMessages, sendMessage, togglePin, saveBrief, addNote, removeNote } from "./demo-state.js";

const $=id=>document.getElementById(id);
let state=createDemo();
let query="";
function el(tag,className,text){
  const node=document.createElement(tag);
  if(className)node.className=className;
  if(text!=null)node.textContent=text;
  return node;
}
function action(text,className,handler){
  const button=el("button",className,text);button.type="button";
  button.addEventListener("click",handler);return button;
}
function avatar(id){
  const p=PEOPLE[id],node=el("span","avatar "+p.color,p.initial);
  node.setAttribute("aria-hidden","true");return node;
}
function announce(text){$("announcement").textContent=text}
function updateSend(){
  const rows=room(state,state.route);
  $("send").disabled=!rows||!$("message").value.trim()||rows.length>=MAX_MESSAGES;
}
function renderReply(){
  const parent=findMessage(state,state.route,state.replies[state.route]);
  $("reply-strip").hidden=!parent;
  $("reply-author").textContent=parent?PEOPLE[parent.author].name:"";
  $("reply-preview").textContent=parent?.body??"";
}
function clearSearch(){
  query="";$("search").value="";renderMessages();
}
function jump(id){
  if(!findMessage(state,state.route,id))return;
  clearSearch();
  const row=$("messages").querySelector('[data-message-id="'+id+'"]');
  row?.focus({preventScroll:true});row?.scrollIntoView({block:"nearest"});
}
function renderMessages(focusPin=null){
  const list=$("messages"),key=state.route;
  const rows=searchMessages(state,key,query);
  const pinned=state.pins[key]??[];
  $("search-status").textContent=query?rows.length+" matching "+(rows.length===1?"message":"messages"):"";
  $("clear-search").hidden=!query;
  list.replaceChildren();
  if(!rows.length){list.append(el("li","empty","No matching messages."));return}
  for(const m of rows){
    const article=el("li","message-row");article.dataset.messageId=String(m.id);article.tabIndex=-1;
    const content=el("div","message-content"),heading=el("div","msg-heading");
    heading.append(el("strong","",PEOPLE[m.author].name),el("time","",m.time));
    content.append(heading);
    const parent=findMessage(state,key,m.replyTo);
    if(parent){
      const quoted=el("div","quote");
      quoted.append(el("strong","",PEOPLE[parent.author].name),document.createTextNode(parent.body));
      content.append(quoted);
    }
    content.append(el("p","message-body",m.body));
    const controls=el("div","message-actions");
    const reply=action("Reply","message-action",()=>{
      state.replies[key]=m.id;renderReply();$("message").focus();
    });
    reply.setAttribute("aria-label","Reply to message from "+PEOPLE[m.author].name);
    controls.append(reply);
    if(Object.hasOwn(state.pins,key)){
      const current=pinned.includes(m.id);
      const button=action(current?"Unpin":"Pin","message-action",()=>{
        const result=togglePin(state,key,m.id);
        if(result===null){announce("The demo pin limit is reached.");return}
        renderMessages(m.id);renderPins();
        announce(result?"Message pinned.":"Message unpinned.");
      });
      button.dataset.pinFor=String(m.id);button.setAttribute("aria-pressed",String(current));
      button.setAttribute("aria-label",(current?"Unpin":"Pin")+" message from "+PEOPLE[m.author].name);
      controls.append(button);
    }
    content.append(controls);article.append(avatar(m.author),content);list.append(article);
  }
  if(focusPin!==null)list.querySelector('[data-pin-for="'+focusPin+'"]')?.focus();
}
function renderPins(){
  const key=state.route,ids=state.pins[key],box=$("pins");
  $("pins-section").hidden=!ids;
  box.replaceChildren();
  $("pin-count").textContent=ids?ids.length+" / "+MAX_PINS:"";
  if(!ids)return;
  if(!ids.length)box.append(el("p","empty","No pinned messages yet."));
  for(const id of ids){
    const msg=findMessage(state,key,id);if(!msg)continue;
    const button=action("","pin-card",()=>jump(id));
    button.append(el("strong","",PEOPLE[msg.author].name),el("span","",msg.body));
    box.append(button);
  }
}
function renderBoard(){
  const board=$("board");board.replaceChildren();
  for(const note of state.notes){
    const card=el("article","note");
    const remove=action("Remove note","",()=>{
      if(removeNote(state,note.id)){renderBoard();$("board-note").focus();announce("Note removed.")}
    });
    remove.setAttribute("aria-label","Remove note: "+note.body);
    card.append(el("p","",note.body),remove);
    board.append(card);
  }
  if(!state.notes.length)board.append(el("p","empty","Add an idea to start your board."));
  $("add-note").disabled=!$("board-note").value.trim()||state.notes.length>=MAX_NOTES;
}
function refreshDocument(){
  $("document").value=state.briefDraft;
  $("doc-status").textContent=state.briefDraft===state.brief?"Sample file · local editor":"Unsaved local changes";
}
function renderRoute(route,focus=true){
  if(!Object.hasOwn(ROUTES,route))return;
  const previous=state.route;
  if(room(state,previous))state.drafts[previous]=$("message").value;
  state.route=route;
  const view=ROUTES[route];
  document.querySelectorAll("[data-route]").forEach(node=>{
    if(node.dataset.route===route)node.setAttribute("aria-current","true");
    else node.removeAttribute("aria-current");
  });
  $("panel-kind").textContent=view.kind==="group"?"Group conversation":view.kind==="dm"?"Direct message":"Shared file";
  $("panel-title").textContent=view.title;$("panel-description").textContent=view.description;
  const chat=!!room(state,route);
  $("chat-view").hidden=!chat;$("brief-view").hidden=view.kind!=="document";$("board-view").hidden=view.kind!=="board";
  if(chat){
    query="";$("search").value="";$("message").value=state.drafts[route]??"";
    renderMessages();renderReply();updateSend();
  }else if(view.kind==="document")refreshDocument();else renderBoard();
  renderPins();
  if(focus)$("panel-title").focus();
}
function submit(){
  const key=state.route;
  const msg=sendMessage(state,key,$("message").value,state.replies[key]??null);
  if(!msg)return;
  delete state.replies[key];state.drafts[key]="";$("message").value="";
  clearSearch();renderReply();updateSend();
  $("messages").lastElementChild?.scrollIntoView({block:"nearest"});
  $("message").focus();announce("Sample message added.");
}
function search(){
  query=$("search").value.trim();renderMessages();
  announce(query?"Search complete.":"Showing all messages.");
}
document.querySelectorAll("[data-route]").forEach(node=>node.addEventListener("click",()=>renderRoute(node.dataset.route)));
$("search-button").addEventListener("click",search);
$("search").addEventListener("keydown",event=>{if(event.key==="Enter"){event.preventDefault();search()}});
$("clear-search").addEventListener("click",()=>{clearSearch();$("search").focus()});
$("message").addEventListener("input",()=>{state.drafts[state.route]=$("message").value;updateSend()});
$("message").addEventListener("keydown",event=>{if(event.key==="Enter"&&(event.ctrlKey||event.metaKey)&&!event.isComposing){event.preventDefault();submit()}});
$("send").addEventListener("click",submit);
$("cancel-reply").addEventListener("click",()=>{delete state.replies[state.route];renderReply();$("message").focus()});
$("document").addEventListener("input",()=>{state.briefDraft=$("document").value;$("doc-status").textContent="Unsaved local changes"});
$("save-document").addEventListener("click",()=>{
  if(saveBrief(state,$("document").value))$("doc-status").textContent="Sample changes saved in this tab";
});
$("board-note").addEventListener("input",()=>{$("add-note").disabled=!$("board-note").value.trim()||state.notes.length>=MAX_NOTES});
function submitNote(){
  if(!addNote(state,$("board-note").value))return;
  $("board-note").value="";renderBoard();$("board-note").focus();announce("Sample note added.");
}
$("add-note").addEventListener("click",submitNote);
$("board-note").addEventListener("keydown",event=>{if(event.key==="Enter"&&!event.isComposing){event.preventDefault();submitNote()}});
$("reset").addEventListener("click",()=>{
  state=createDemo();query="";
  $("message").value="";$("search").value="";$("document").value=state.brief;$("board-note").value="";
  $("board").replaceChildren();$("messages").replaceChildren();renderRoute("launch",false);
  announce("The fictional workspace has been reset.");
});
renderRoute("launch",false);
