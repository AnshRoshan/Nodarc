/* Cortex / Shared Surface. Browser presentation of the author's original
 * Blender geometry, not a still image. All assets and rendering are local. */
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { motionPose } from './motion.js';

const names = ['Peer 01 / iris', 'Peer 02 / lagoon', 'Peer 03 / ember'];
const fileNames = ['FILE 1 / notes.md','FILE 2 / theme.css'];
const target = new THREE.Vector3(-.12,.83,-.18);
const cameraStart = new THREE.Vector3(3.7,11.2,10).sub(target);
const sphericalStart = new THREE.Spherical().setFromVector3(cameraStart);
const modelUrl = new URL('./scene.glb.gz',import.meta.url);

function disposeObjects(root) {
  const geometries=new Set(),materials=new Set(),textures=new Set();
  root.traverse(o=>{
    if(o.geometry)geometries.add(o.geometry);
    if(o.material)for(const m of (Array.isArray(o.material)?o.material:[o.material]))materials.add(m);
  });
  for(const m of materials){
    for(const v of Object.values(m))if(v?.isTexture)textures.add(v);
    m.dispose();
  }
  for(const g of geometries)g.dispose();
  for(const t of textures)t.dispose();
}

export async function createSharedSurface(host, options={}) {
  if(options.signal?.aborted)throw new DOMException('Aborted','AbortError');
  const signal=options.signal;
  let renderer,pmrem,environment,studio,scene,model,ro,io;
  let disposed=false, raf=0, last=0, lastFrame=0, elapsed=0;
  let paused=!!options.paused, visible=true, contextLost=false, rendered=false;
  let pointerX=0,pointerY=0,smoothX=0,smoothY=0;
  const camera=new THREE.OrthographicCamera(-4.8,4.8,3.35,-3.35,.1,100);
  const frame=()=> {
    if(disposed||contextLost||!model)return;
    const width=host.clientWidth,height=host.clientHeight;
    if(!width||!height)return;
    const aspect=width/height,w=Math.max(9.65,6.70*aspect);
    camera.left=-w/2;camera.right=w/2;camera.bottom=-w/(2*aspect);camera.top=-camera.bottom;
    const {yaw,tilt,leaves:leafPoses,peers:peerPoses}=motionPose(elapsed,smoothX,smoothY);
    camera.position.setFromSpherical(new THREE.Spherical(sphericalStart.radius,sphericalStart.phi+tilt,sphericalStart.theta+yaw)).add(target);
    camera.lookAt(target);camera.updateProjectionMatrix();
    for(const [i,p] of leaves.entries()){
      const pose=leafPoses[i];
      p.node.position.copy(p.base);
      p.node.position.x+=pose.x;p.node.position.z+=pose.z;
      p.node.rotation.y=p.yaw+pose.yaw;
    }
    for(const [i,p] of peers.entries()){
      const pose=peerPoses[i];
      p.node.position.copy(p.base);
      p.node.position.x+=pose.x;p.node.position.y+=pose.lift;p.node.position.z+=pose.z;
      // The insertion mark is part of the page, not the raised cursor. Keep
      // its horizontal movement aligned with the peer and its height fixed.
      for(const mark of p.marks){
        mark.node.position.copy(mark.base);mark.node.position.x+=pose.x;mark.node.position.z+=pose.z;
      }
      p.shadow.position.x=p.node.position.x+.27;
      p.shadow.position.z=p.node.position.z+.29;
      p.shadow.material.opacity=pose.shadow;
    }
    renderer.render(scene,camera);
    if(!rendered){rendered=true;options.onReady?.()}
  };
  const canRun=()=>!disposed&&!contextLost&&!paused&&visible&&!document.hidden;
  function tick(now){
    raf=0;if(!canRun())return;
    // 30 fps cap; still responsive to pointer motion, reduced GPU cost.
    if(!lastFrame||now-lastFrame>=1000/30){
      let dt=last?Math.min(.35,(now-last)/1000):0;
      elapsed+=dt;last=now;lastFrame=now;
      smoothX+=(pointerX-smoothX)*.13;smoothY+=(pointerY-smoothY)*.13;
      try{frame()}catch(error){fail(error);return}
    }
    if(canRun())raf=requestAnimationFrame(tick);
  }
  function schedule(){
    if(!canRun()){if(raf)cancelAnimationFrame(raf);raf=0;last=0;lastFrame=0;return}
    if(!raf){last=0;lastFrame=0;raf=requestAnimationFrame(tick)}
  }
  function resize(){
    if(disposed||contextLost||!renderer)return;
    const w=host.clientWidth,h=host.clientHeight;if(!w||!h)return;
    renderer.setPixelRatio(Math.min(window.devicePixelRatio||1,w<520?1.25:1.5,800/w));
    renderer.setSize(w,h,false);
    try{frame()}catch(error){fail(error);return}
    schedule();
  }
  function move(e){
    if(e.pointerType==='touch'||paused)return;
    const box=host.getBoundingClientRect();if(!box.width||!box.height)return;
    pointerX=(e.clientX-box.left)/box.width*2-1;
    pointerY=(e.clientY-box.top)/box.height*2-1;
  }
  function leave(){pointerX=0;pointerY=0}
  function visibility(){schedule()}
  function lost(e){
    e.preventDefault();contextLost=true;fail(new Error('WebGL context lost'));
  }
  function cleanup(){
    if(disposed)return;disposed=true;
    if(raf)cancelAnimationFrame(raf);
    ro?.disconnect();io?.disconnect();
    host.removeEventListener('pointermove',move);host.removeEventListener('pointerleave',leave);
    document.removeEventListener('visibilitychange',visibility);
    signal?.removeEventListener('abort',cleanup);
    renderer?.domElement.removeEventListener('webglcontextlost',lost);
    if(scene)disposeObjects(scene);studio?.dispose?.();environment?.dispose?.();pmrem?.dispose?.();
    if(renderer){
      renderer.domElement.remove();renderer.dispose();
      if(!contextLost)renderer.forceContextLoss();
    }
  }
  function fail(error){
    if(disposed)return;cleanup();options.onFailure?.(error);
  }
  const peers=[],leaves=[];
  try{
    renderer=new THREE.WebGLRenderer({alpha:true,antialias:true,powerPreference:'low-power'});
    if(!renderer.getContext())throw Error('WebGL is unavailable');
    renderer.setClearColor(0,0);
    renderer.outputColorSpace=THREE.SRGBColorSpace;
    renderer.toneMapping=THREE.ACESFilmicToneMapping;renderer.toneMappingExposure=.86;
    renderer.domElement.setAttribute('aria-hidden','true');
    renderer.domElement.style.cssText='width:100%;height:100%;display:block';
    renderer.domElement.addEventListener('webglcontextlost',lost);
    host.append(renderer.domElement);
    signal?.addEventListener('abort',cleanup,{once:true});
    scene=new THREE.Scene();
    studio=new RoomEnvironment();pmrem=new THREE.PMREMGenerator(renderer);
    environment=pmrem.fromScene(studio,.06);
    scene.environment=environment.texture;scene.environmentIntensity=.37;
    // Neutral studio key preserves the dark graphite material; cyan and violet
    // directional rims give moving facets and glass genuine depth cues.
    scene.add(new THREE.HemisphereLight(0xccdbff,0x09090e,.28));
    function light(color,intensity,x,y,z){
      const l=new THREE.DirectionalLight(color,intensity);l.position.set(x,y,z);scene.add(l);return l;
    }
    light(0xe9efff,1.8,-3,7,5);
    function point(color,intensity,x,y,z){const l=new THREE.PointLight(color,intensity,0,2);l.position.set(x,y,z);scene.add(l)}
    point(0x9985ff,22,-4.5,3,-1);
    point(0x58d8ed,26,5,3,-2);
    point(0xffc6ac,4,1,2,5);
    // A compact, transparent studio spill grounds the floating file leaves
    // while the enclosing page remains exactly black in dark appearance.
    const c=document.createElement('canvas');c.width=c.height=128;
    const ctx=c.getContext('2d');const radial=(x,y,r,color)=>{
      const g=ctx.createRadialGradient(x,y,0,x,y,r);
      g.addColorStop(0,color);g.addColorStop(1,'transparent');
      ctx.fillStyle=g;ctx.fillRect(0,0,128,128);
    };
    radial(48,64,42,'rgba(81,47,137,0.26)');radial(87,62,41,'rgba(34,110,127,0.20)');
    const spill=new THREE.CanvasTexture(c);spill.colorSpace=THREE.SRGBColorSpace;
    const ground=new THREE.Mesh(new THREE.PlaneGeometry(10,8),new THREE.MeshBasicMaterial({map:spill,transparent:true,depthWrite:false,toneMapped:false}));
    ground.rotation.x=-Math.PI/2;ground.position.y=-.02;scene.add(ground);
    const response=await fetch(modelUrl,{credentials:'same-origin',signal});
    if(!response.ok)throw Error('3D illustration unavailable');
    let bytes=await response.arrayBuffer();
    const magic=new Uint8Array(bytes,0,2);
    // ServeDir handles .gz as an ordinary gzip asset. Also accept already
    // decoded bytes from servers that transparently apply Content-Encoding.
    if(magic[0]===31&&magic[1]===139){
      if(!('DecompressionStream' in window))throw Error('Compressed model unsupported');
      bytes=await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
    }
    if(disposed||signal?.aborted)throw new DOMException('Aborted','AbortError');
    const gltf=await new GLTFLoader().parseAsync(bytes,modelUrl.href);
    if(disposed||signal?.aborted){disposeObjects(gltf.scene);throw new DOMException('Aborted','AbortError')}
    model=gltf.scene;scene.add(model);
    const find=n=>model.getObjectByName(THREE.PropertyBinding.sanitizeNodeName(n));
    for(const name of fileNames){const node=find(name);if(!node)throw Error('Missing native file geometry');leaves.push({node,base:node.position.clone(),yaw:node.rotation.y});}
    // Keep exact modeled material: the glTF has no textures or network URLs.
    const sc=document.createElement('canvas');sc.width=sc.height=64;
    const sx=sc.getContext('2d'),sg=sx.createRadialGradient(32,32,4,32,32,32);
    sg.addColorStop(0,'rgba(0,0,0,.85)');sg.addColorStop(1,'transparent');sx.fillStyle=sg;sx.fillRect(0,0,64,64);
    const shadowTexture=new THREE.CanvasTexture(sc);
    for(const [i,n] of names.entries()){
      const node=find(n);if(!node)throw Error('Missing native peer geometry');
      const marks=['text caret','insertion tick'].map(part=>{const mark=find(n+' / '+part);if(!mark)throw Error('Missing native caret geometry');return {node:mark,base:mark.position.clone()}});
      const shadow=new THREE.Mesh(new THREE.PlaneGeometry(.92-i*.13,.66-i*.08),new THREE.MeshBasicMaterial({map:shadowTexture,transparent:true,opacity:.46,depthWrite:false,toneMapped:false}));
      shadow.rotation.x=-Math.PI/2;shadow.position.set(node.position.x+.27,1.161,node.position.z+.29);
      scene.add(shadow);peers.push({node,base:node.position.clone(),marks,shadow});
    }
    model.traverse(o=>{
      if(o.isMesh&&o.material?.isMeshPhysicalMaterial){
        // Browser-rendered transparency is expensive and can wash out tiny
        // labels. The native scene tint remains; clamp only transmission.
        o.material.transmission=0;
      }
    });
    document.addEventListener('visibilitychange',visibility);
    host.addEventListener('pointermove',move,{passive:true});host.addEventListener('pointerleave',leave);
    ro=new ResizeObserver(resize);ro.observe(host);
    if('IntersectionObserver' in window){
      io=new IntersectionObserver(entries=>{visible=entries.some(e=>e.isIntersecting);schedule()},{rootMargin:'0px'});
      io.observe(host);
    }
    resize();
    if(disposed)throw Error('Scene could not render');
    return {setPaused(value){paused=!!value;schedule()},dispose:cleanup};
  }catch(error){
    cleanup();throw error;
  }
}
