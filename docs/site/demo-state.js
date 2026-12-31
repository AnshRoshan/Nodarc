// Fictional fixtures only. No API, account, persistence, background activity,
// or simulated teammate impersonation; this model lives in one browser tab.
export const PEOPLE = Object.freeze({
  mira: { name:"Mira Chen", initial:"M", color:"violet" },
  sam: { name:"Sam Patel", initial:"S", color:"blue" },
  ari: { name:"Ari · You", initial:"A", color:"coral" },
});
export const ROUTES = Object.freeze({
  launch:{kind:"group",title:"# Launch planning",description:"A shared room for the next studio project."},
  general:{kind:"group",title:"# General",description:"Everyday conversations at Field Studio."},
  mira:{kind:"dm",title:"Mira Chen",description:"A private conversation with a fictional teammate."},
  brief:{kind:"document",title:"Launch brief",description:"Sample Markdown document · local editing only"},
  board:{kind:"board",title:"Idea board",description:"Sample whiteboard · simplified local notes"},
});
export const MAX_MESSAGES=100;
export const MAX_NOTES=12;
export const MAX_PINS=20;
const initialBrief="# Launch brief\n\nGoal: Make the first week feel welcoming.\n\n## Friday review\n- [x] Draft the opening flow\n- [ ] Review the handoff checklist\n- [ ] Agree on launch notes\n\n## Open question\nWhat should a new teammate see first?\n";
const message=(id,author,body,time,replyTo=null)=>({id,author,body,time,replyTo});
export function createDemo(){
  return {
    route:"launch",nextMessage:11,nextNote:4,
    threads:{
      launch:[
        {...message(1,"mira","The launch brief is ready. Let’s agree on the first-week plan before Friday.","10:02"),file:"brief"},
        message(2,"sam","I added the handoff checklist to the brief. The key question is what a new teammate sees first.","10:06"),
        message(3,"mira","Good call. Start with a welcome message and let the team find its own rhythm.","10:10",2),
        message(9,"ari","I can draft that welcome. Is there anything we should point people to first?","10:14"),
        message(10,"sam","The idea board. Everyone can leave a note before we meet on Friday.","10:16"),
      ],
      general:[
        message(4,"sam","Morning! Coffee is on, and the studio board is open.","09:05"),
        message(5,"mira","Bring your sketches to the idea board. We can compare them after lunch.","09:12"),
      ],
      mira:[
        message(6,"mira","Could you take a look at the Friday review notes when you have a minute?","09:48"),
        message(7,"ari","Of course. I’ll mark anything that needs a decision.","09:50",6),
        message(8,"mira","Thanks! No rush. The brief is in the shared files.","09:54"),
      ],
    },
    pins:{launch:[1],general:[]},drafts:{},replies:{},brief:initialBrief,briefDraft:initialBrief,
    notes:[{id:1,body:"Welcome: a clear first conversation"},{id:2,body:"Make the handoff checklist easy to find"},{id:3,body:"Friday: review the open questions"}],
  };
}
export function room(state,key){return Object.hasOwn(state.threads,key)?state.threads[key]:null}
export function findMessage(state,key,id){return room(state,key)?.find(m=>m.id===id)??null}
export function searchMessages(state,key,query){
  const rows=room(state,key)??[];
  const normalized=String(query).trim().slice(0,160).toLowerCase();
  return normalized?rows.filter(m=>m.body.toLowerCase().includes(normalized)):[...rows];
}
export function sendMessage(state,key,value,replyTo=null){
  const rows=room(state,key),body=String(value).trim();
  if(!rows||!body||body.length>800||rows.length>=MAX_MESSAGES||
    (replyTo!==null&&!findMessage(state,key,replyTo)))return null;
  const row=message(state.nextMessage++,"ari",body,"Now",replyTo);
  rows.push(row);return row;
}
export function togglePin(state,key,id){
  if(!Object.hasOwn(state.pins,key)||!findMessage(state,key,id))return null;
  const list=state.pins[key],index=list.indexOf(id);
  if(index!==-1){list.splice(index,1);return false}
  if(list.length>=MAX_PINS)return null;
  list.push(id);return true;
}
export function saveBrief(state,value){
  const text=String(value);if(text.length>4000)return false;
  state.brief=text;state.briefDraft=text;return true;
}
export function addNote(state,value){
  const body=String(value).trim();
  if(!body||body.length>100||state.notes.length>=MAX_NOTES)return null;
  const note={id:state.nextNote++,body};state.notes.push(note);return note;
}
export function removeNote(state,id){
  const index=state.notes.findIndex(note=>note.id===id);
  if(index===-1)return false;
  state.notes.splice(index,1);return true;
}
