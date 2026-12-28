import { BRAND } from "../src/brand.ts";
import test from "node:test";
import assert from "node:assert/strict";
import {
  advanceNotificationWatermark, appInBackground, desktopPreferenceKey,
  notificationMention, shouldDeliverDesktop, showPrivateDesktopAlert,
} from "../src/desktopNotifications.ts";

test("legacy desktop defaults cannot opt in a different viewer or organization", () => {
  const a = desktopPreferenceKey('cortex-chat-read-v2:["user:3",7]');
  const b = desktopPreferenceKey('cortex-chat-read-v2:["user:3",8]');
  const c = desktopPreferenceKey('cortex-chat-read-v2:["user:4",7]');
  assert.equal(new Set([a,b,c,desktopPreferenceKey()]).size,4);
  assert.ok(![a,b,c].includes("cortex-notif-prefs"));
});

test("background includes hidden and unfocused, never a focused visible page", () => {
  assert.equal(appInBackground(false,true),false);
  assert.equal(appInBackground(false,false),true);
  assert.equal(appInBackground(true,true),true);
});

test("watermarks seed first sighting, advance through suppressed rows, and refuse duplicates/old reads", () => {
  const seen = {};
  assert.equal(advanceNotificationWatermark(seen,"g:1",8),false);
  assert.equal(advanceNotificationWatermark(seen,"g:1",9),true); // silent, read or self still advances
  assert.equal(advanceNotificationWatermark(seen,"g:1",9),false);
  assert.equal(advanceNotificationWatermark(seen,"g:1",7),false);
  assert.equal(advanceNotificationWatermark(seen,"g:2",100),false);
  delete seen["g:1"];
  assert.equal(advanceNotificationWatermark(seen,"g:1",12),false); // newly visible room re-seeds
});

test("desktop delivery fails closed for unavailable permission, old/read traffic, unknown identities or silent mode", () => {
  const good={enabled:true,permission:"granted",hidden:false,focused:false,seeded:true,viewerKnown:true,mode:"all",mention:false,unread:1,id:12,readThrough:11};
  assert.equal(shouldDeliverDesktop(good),true);
  const reject=[{focused:true},{enabled:false},{permission:"denied"},{permission:"default"},{permission:"unavailable"},
    {seeded:false},{viewerKnown:false},{mode:"mentions"},{mode:"silent"},{unread:0},{readThrough:12},{readThrough:13}];
  for (const change of reject) assert.equal(shouldDeliverDesktop({...good,...change}),false,JSON.stringify(change));
  assert.equal(shouldDeliverDesktop({...good,mode:"mentions",mention:true}),true);
});

test("mention detection is standalone, case-insensitive, unique, and scoped", () => {
  const me={id:1,name:"Ann",email:"ann@example.invalid"}, duplicate={id:2,name:"Ann",email:"other@example.invalid"}, longer={id:3,name:"Ann Lee",email:"lee@example.invalid"};
  const roster=[me,longer];
  for (const value of ["@Ann","hello @ANN,","(@ann)","Message @ann."]) assert.equal(notificationMention(value,me,roster,true),true,value);
  for (const value of ["@annabelle","@ann.example","foo@ann","@ann@example.invalid","@Ann Lee","`@ann`","[link](https://example.invalid/@ann)","https://example.invalid/@ann"]) assert.equal(notificationMention(value,me,roster,true),false,value);
  assert.equal(notificationMention("@Ann",me,[me,duplicate],true),false);
  assert.equal(notificationMention("@everyone",me,roster,true),true);
  assert.equal(notificationMention("@everyone",me,roster,false),false);
  assert.equal(notificationMention("@everyone_else",me,roster,true),false);
});

test("OS notification payload never accepts private content or identifiers; unsupported constructors fail safely", () => {
  const previous=globalThis.Notification;
  const calls=[];
  globalThis.Notification=class {constructor(title,options){calls.push({title,options})}};
  try {
    assert.ok(showPrivateDesktopAlert());
    assert.deepEqual(calls,[{title:BRAND.name,options:{body:`New unread activity. Open ${BRAND.name} to view it.`}}]);
    globalThis.Notification=class {constructor(){throw new Error("blocked")}};
    assert.equal(showPrivateDesktopAlert(),null);
  } finally { if (previous===undefined) delete globalThis.Notification; else globalThis.Notification=previous; }
});
