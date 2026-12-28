import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { test } from 'node:test';
import { motionPose, ORBIT_SECONDS } from './motion.js';

const asset = p => new URL('../../public/cortex-hero/'+p,import.meta.url);
const raw = p => readFileSync(asset(p));
const size = p => statSync(asset(p)).size;

test('portable native model has bounded local-only GLB geometry and peer rigs', () => {
  const glb = gunzipSync(raw('scene.glb.gz'),{maxOutputLength:3_500_000});
  assert.equal(glb.subarray(0,4).toString(),'glTF');
  assert.equal(glb.readUInt32LE(4),2);
  assert.equal(glb.readUInt32LE(8),glb.length);
  const chunk = glb.readUInt32LE(12);
  assert.equal(glb.subarray(16,20).toString(),'JSON');
  const model=JSON.parse(glb.subarray(20,20+chunk).toString());
  assert.ok(model.meshes.length>=30 && model.meshes.length<150);
  for(const name of ['Peer 01 / iris','Peer 02 / lagoon','Peer 03 / ember']){
    const node = model.nodes.find(n=>n.name===name);
    assert.ok(node?.children?.length >= 2, name+' must remain a moving native parent rig');
    for(const part of ['text caret','insertion tick'])assert.ok(model.nodes.some(n=>n.name===name+' / '+part),name+' / '+part+' must stay aligned to its cursor');
  }
  for(const name of ['FILE 1 / notes.md','FILE 2 / theme.css'])assert.ok(model.nodes.find(n=>n.name===name)?.children?.length>=2);
  for(const item of [...(model.buffers??[]),...(model.images??[])])assert.equal(item.uri,undefined,'no network URI in model');
  assert.ok(size('scene.glb.gz')<600_000);
});

test('optional 3D bundle and both local still fallbacks are under budget',()=>{
  assert.ok(size('scene.js')<650_000);
  for(const name of ['fallback-dark.webp','fallback-light.webp']){
    assert.equal(raw(name).subarray(8,12).toString(),'WEBP');
    assert.ok(size(name)<170_000);
  }
  assert.ok(size('three-LICENSE.txt')>500);
  assert.ok(size('font-notice.txt')>1000);
});

test('native choreography is periodic, gently reveals layers, and keeps offsets bounded',()=>{
  const first=motionPose(0),end=motionPose(ORBIT_SECONDS),mid=motionPose(ORBIT_SECONDS/2);
  assert.deepEqual(first,end);
  assert.ok(Math.abs(first.leaves[0].x)<1e-12);
  assert.ok(mid.leaves[0].x<-.2&&mid.leaves[0].z<-.2);
  assert.ok(motionPose(ORBIT_SECONDS/4).yaw>.25);
  for(let t=0;t<ORBIT_SECONDS;t+=.025){
    const pose=motionPose(t,1,-1);assert.ok(Math.abs(pose.yaw)<=.361&&Math.abs(pose.tilt)<=.126);
    for(const item of pose.peers){assert.ok(Math.abs(item.x)<=.421&&Math.abs(item.z)<=.221&&item.lift>=0&&item.lift<=.096);assert.ok(item.shadow>=.339&&item.shadow<=.461);}
    for(const item of pose.leaves){assert.ok(Math.abs(item.x)<=.241&&Math.abs(item.z)<=.221&&Math.abs(item.yaw)<=.036);}
  }
});
