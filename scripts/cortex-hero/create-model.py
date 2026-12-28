"""Cortex / Shared Surface. Original editable Blender 4.3 scene, no external assets.
Render: blender -b -t 2 -P build_scene.py -- /output/directory [proof|final]
Spatial concept: distinct, tactile peer cursors editing one file in a shared folio.
"""
import bpy, math, os, sys
from mathutils import Vector
from math import radians,sin,cos,pi
args=sys.argv[sys.argv.index('--')+1:] if '--' in sys.argv else []
out=args[0] if args else os.getcwd()
mode=args[1] if len(args)>1 else "proof"
bpy.ops.wm.read_factory_settings(use_empty=True)
S=bpy.context.scene
S.render.engine='CYCLES'; S.cycles.device='CPU'; S.cycles.samples=100 if mode=="final" else 24
S.cycles.use_denoising=False; S.cycles.use_adaptive_sampling=True; S.cycles.sample_clamp_indirect=2.0; S.cycles.noise_threshold=.020
S.cycles.max_bounces=6; S.cycles.transparent_max_bounces=3
S.render.threads_mode='FIXED'; S.render.threads=2
S.render.resolution_x=1320 if mode=="final" else 800; S.render.resolution_y=916 if mode=="final" else 555; S.render.resolution_percentage=100
S.render.image_settings.file_format='PNG'; S.render.image_settings.color_mode='RGB'
S.view_settings.view_transform='AgX'; S.view_settings.look='AgX - Medium High Contrast'
world=bpy.data.worlds.new("Graphite studio"); S.world=world;world.use_nodes=True
world.node_tree.nodes['Background'].inputs[0].default_value=(.13,.15,.20,1)
world.node_tree.nodes['Background'].inputs[1].default_value=.28
def mat(name,c,rough=.3,metal=0,trans=0,emit=0,coat=.20):
 m=bpy.data.materials.new(name);m.diffuse_color=(*c,1);m.use_nodes=True;p=m.node_tree.nodes['Principled BSDF'];p.inputs['Base Color'].default_value=(*c,1);p.inputs['Metallic'].default_value=metal;p.inputs['Roughness'].default_value=rough;p.inputs['Transmission Weight'].default_value=trans;p.inputs['IOR'].default_value=1.48;p.inputs['Coat Weight'].default_value=coat;p.inputs['Coat Roughness'].default_value=.16
 if emit:p.inputs['Emission Color'].default_value=(*c,1);p.inputs['Emission Strength'].default_value=emit
 return m
ground=mat('01 | charcoal sweep',(.010,.012,.017),.85,0,coat=0)
graph=mat('02 | anodized graphite',(.037,.044,.063),.29,.68)
ink=mat('03 | matte editor face',(.017,.023,.035),.53,.09,coat=.035)
smoke=mat('04 | laminated smoked glass',(.087,.100,.15),.19,.32,.21)
metal=mat('05 | polished titanium',(.37,.42,.52),.19,.89)
steel=mat('06 | gunmetal edge',(.145,.16,.20),.25,.77)
dim=mat('07 | etched typography',(.31,.35,.43),.38,.16,.0,.12)
white=mat('08 | porcelain type',(.77,.83,.91),.30,.12,.0,.22)
vio=mat('09 | anodized iris',(.37,.16,.90),.21,.45,0,.11,.4); cyan=mat('10 | deep cyan ceramic',(.025,.59,.72),.18,.38,0,.09,.44); orange=mat('11 | persimmon ceramic',(.94,.255,.08),.19,.32,0,.09,.4)
mint=mat('12 | mint type',(.21,.86,.74),.26,.12,0,.28); amber=mat('13 | golden type',(.91,.59,.28),.26,.1,0,.19)
lilac=mat('14 | lilac type',(.65,.47,.99),.26,.10,0,.24)
tealglass=mat('15 | teal optical edge',(.028,.285,.34),.22,.48,.12,.10)
vglass=mat('16 | violet optical edge',(.21,.115,.40),.21,.48,.16,.10)
track=mat('17 | engraved lines',(.08,.10,.14),.38,.21)
def mesh_obj(name,verts,faces,material):
 me=bpy.data.meshes.new(name);me.from_pydata(verts,[],faces);me.update()
 o=bpy.data.objects.new(name,me);bpy.context.collection.objects.link(o);o.data.materials.append(material);return o
def bevel(o,amt,segments=3):
 if amt:
  b=o.modifiers.new('Machined radii','BEVEL');b.width=amt;b.segments=segments
 n=o.modifiers.new('Weighted reflections','WEIGHTED_NORMAL');n.keep_sharp=True
 return o
def shape(name,xy,h,material,loc=(0,0,0),be=.02):
 n=len(xy);v=[(x,y,z) for z in (-h/2,h/2) for x,y in xy]
 faces=[tuple(reversed(range(n))),tuple(range(n,n*2))]+[(i,(i+1)%n,(i+1)%n+n,i+n) for i in range(n)]
 o=mesh_obj(name,v,faces,material);o.location=loc;return bevel(o,be)
def plate(name,w,d,h,material,loc,rad=.18,edge=.014):
 xy=[]
 for cx,cy,a in [(w/2-rad,d/2-rad,0),(-w/2+rad,d/2-rad,90),(-w/2+rad,-d/2+rad,180),(w/2-rad,-d/2+rad,270)]:
  for i in range(11):
   an=radians(a+90*i/10);xy.append((cx+rad*cos(an),cy+rad*sin(an)))
 return shape(name,xy,h,material,loc,edge)
def line(name,ps,material,r=.01):
 d=bpy.data.curves.new(name,'CURVE');d.dimensions='3D';d.resolution_u=2;d.bevel_depth=r;d.bevel_resolution=3
 spl=d.splines.new('POLY');spl.points.add(len(ps)-1)
 for p,co in zip(spl.points,ps):p.co=(*co,1)
 o=bpy.data.objects.new(name,d);bpy.context.collection.objects.link(o);d.materials.append(material);return o
fontpath='/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf'
font=bpy.data.fonts.load(fontpath) if os.path.isfile(fontpath) else bpy.data.fonts.get('Bfont')
boldpath='/usr/share/fonts/truetype/dejavu/DejaVuSansMono-Bold.ttf'
fontb=bpy.data.fonts.load(boldpath) if os.path.isfile(boldpath) else font
def txt(name,body,xy,z,sz,material,bold=False):
 d=bpy.data.curves.new(name,'FONT');d.body=body;d.font=fontb if bold else font;d.size=sz;d.extrude=.0006;d.resolution_u=3;d.align_x='LEFT'
 o=bpy.data.objects.new(name,d);bpy.context.collection.objects.link(o);o.location=(*xy,z);d.materials.append(material);return o
def disc(name,x,y,z,r,depth,material):
 bpy.ops.mesh.primitive_cylinder_add(vertices=32,radius=r,depth=depth,location=(x,y,z));o=bpy.context.object;o.name=name;o.data.materials.append(material);return bevel(o,.006,2)
def parent_to(o,par):
 o.parent=par;return o
def empty(name,loc=(0,0,0)):
 o=bpy.data.objects.new(name,None);bpy.context.collection.objects.link(o);o.location=loc;return o
def seam(name,x,y,z,w,material):
 return plate(name,w,.024,.006,material,(x,y,z),.01,.001)
# A layered workspace folio, not a stack of servers: each lower leaf has a visible index tab.
bpy.ops.mesh.primitive_plane_add(size=200,location=(0,0,-.006));o=bpy.context.object;o.name='Infinite graphite sweep';o.data.materials.append(ground)
for i,(x,y,z,rot,accent,tab,title) in enumerate([(-.40,.83,.26,-7.3,vglass,-1.84,'notes.md'),(-.22,.45,.56,-3.3,tealglass,.15,'theme.css')]):
 grp=empty('FILE %d / %s'%(i+1,title),(x,y,z));grp.rotation_euler.z=radians(rot)
 for o in [plate('Leaf frame',6.7,4.20,.17,steel,(0,0,0),.22,.035),plate('Colored laminated edge',6.64,4.15,.075,accent,(0,0,.084),.21,.018),plate('Smoked file leaf',6.58,4.10,.066,smoke,(0,0,.145),.2,.019),plate('File tab / '+title,1.62,.54,.088,accent,(tab,2.19,.093),.09,.021),txt('Indexed file name',title,(tab-.62,2.22),.151,.23,white,True)]:parent_to(o,grp)
# Main edited page: bevelled dark metal frame, graphite screen, shadow line, brushed spine.
z=.96
plate('03 / active collaborative file',6.75,4.28,.26,graph,(0,0,z),.255,.057)
plate('Translucent glass rim',6.66,4.20,.062,smoke,(0,0,z+.133),.235,.018)
plate('Readable matte edit surface',6.47,4.01,.035,ink,(0,0,z+.175),.17,.009)
F=z+.198
# Isolated spacers ground the stacked leaves and form legible shadow gaps.
for nx in [-2.55,2.55]:
 for ny in [-1.32,1.32]:
  disc('Black nylon spacer',nx,ny,.710,.11,.31,graph)
  disc('Folio foot',nx,ny,.10,.13,.18,graph)
# Silver mechanical hinge lower-left and lower-right, machined micro-joints and rails.
for side in [-1,1]:
 x=side*2.64
 plate('Machined corner insert',.49,.065,.026,steel,(x,-2.103,z+.098),.025,.007)
for j in range(5):
 seam('Front index cut',-2.93+j*.10,-2.11,z+.010,.042,steel)
# Header, product peer sigil is original extruded geometry corresponding to two endpoints and an S-like trace.
bx,by=-2.78,1.52
def local_mark(u,v):return (bx+(u-32)*.0115,by-(v-32)*.0115,F+.026)
pts=[]
for a,b,c,d in [((18,23),(18,19),(21.2,16),(25,16)),((25,16),(28.8,16),(32,19),(32,23)),((32,23),(32,29),(32,35),(32,41)),((32,41),(32,45),(35.2,48),(39,48)),((39,48),(42.8,48),(46,45),(46,41))]:
 for j in range(10):
  t=j/9;u=1-t;pts.append(local_mark(*[u**3*a[k]+3*u*u*t*b[k]+3*u*t*t*c[k]+t**3*d[k] for k in range(2)]))
line('Cortex / inter-peer signal path',pts,lilac,.022)
for u,v in [(18,23),(46,41),(32,32)]:
 px,py,pz=local_mark(u,v);disc('Signal terminal',px,py,pz,.041,.023,white)
for u,v,y0 in [(18,46,26),(46,18,38)]:
 px,py,pz=local_mark(u,v);disc('Secondary peer terminal',px,py,pz,.019,.014,dim)
 line('Peer signal axis',[local_mark(u,v),local_mark(u,y0)],dim,.007)
txt('Workspace title','CORTEX',(-2.40,1.43),F+.006,.27,white,True)
txt('Header file path','workspace / editor.ts',(-.76,1.43),F+.007,.235,dim)
for i,m in enumerate([vio,cyan,orange]):disc('Colored peer indicator %d'%i,2.44+i*.20,1.54,F+.010,.061,.020,m)
seam('Header rule',0,1.18,F+.005,5.85,track)
# Syntax-accurate illustrative code, no fictional customer data or claims on a live connection.
rows=[('01','// one shared document',dim),('02','const workspace = {',lilac),('03','  entry: "editor.ts",',white),('04','  files: [',mint),('05','    "theme.css",',mint),('06','    "notes.md"',amber),('07','  ]',white),('08','};',lilac)]
for idx,(num,code,m) in enumerate(rows):
 y=.86-idx*.305
 txt('Line no. '+num,num,(-2.94,y),F+.006,.19,dim)
 txt('Code / line '+num,code,(-2.33,y-.011),F+.010,.31,m)
line('Gutter',[(-2.55,1.02,F+.012),(-2.55,-1.45,F+.012)],track,.008)
seam('Status line',0,-1.58,F+.008,5.85,track)
txt('Footer mode','REPLICA   /   OT',(-2.89,-1.849),F+.010,.185,dim)
txt('Footer selection','LIVE CURSORS',(1.55,-1.849),F+.012,.185,dim)
# Three polished, visibly extruded arrow cursors, each pointing to a small upright selection caret.
# Camera sees the top markings, sidewalls and distinct contact lights/shadows.
def cursor(name,x,y,size,rot,material,lite):
 z0=F+.10
 e=empty(name,(x,y,z0));e.rotation_euler.z=radians(rot)
 # Pointer apex on upper left, a distinctive stepped mouse-arrow outline; in local xy, CCW.
 raw=[(0,0),(.13,-.92),(.34,-.71),(.55,-1.01),(.75,-.87),(.55,-.58),(.86,-.49)]
 raw=[(a*size,b*size) for a,b in raw]
 if sum(raw[i][0]*raw[(i+1)%len(raw)][1]-raw[(i+1)%len(raw)][0]*raw[i][1] for i in range(len(raw)))<0:raw.reverse()
 body=shape(name+' / ceramic body',raw,.145*size,material,(0,0,.08),.055*size);parent_to(body,e)
 # Delicate lighter inlay on face follows the silhouette, not a generic floating ball.
 cx=sum(a for a,b in raw)/len(raw);cy=sum(b for a,b in raw)/len(raw)
 inset=[(cx+(a-cx)*.82,cy+(b-cy)*.82,.08+.073*size+.002) for a,b in raw]
 parent_to(line(name+' / perimeter inlay',inset+[inset[0]],lite,.009*size),e)
 # Each pupil has a short dotted edit selection and a line, part of the shared surface.
 line(name+' / text caret',[(x-.075,y-.12,F+.02),(x-.075,y+.15,F+.02)],lite,.022)
 # Short underline gives row association without a third cartoon label.
 line(name+' / insertion tick',[(x-.08,y+.143,F+.018),(x-.155,y+.143,F+.018)],lite,.017)
 # A folded name flag attached to the cursor echoes the real-time editor UI.
 label={'Peer 01 / iris':'MIRA','Peer 02 / lagoon':'ARI','Peer 03 / ember':'SAM'}[name]
 # Keep the flag oriented with its file rather than spinning its typography with the pointer.
 tag=empty(name+' / live nametag');parent_to(tag,e);tag.rotation_euler.z=-radians(rot)
 tx=1.04*size;ty=-.70*size
 badge=plate(name+' / enameled flag',.59,.24,.075,material,(tx+.21,ty,.06),.050,.012);parent_to(badge,tag)
 word=txt(name+' / participant',label,(tx-.031,ty-.061),.102,.16,white,True);parent_to(word,tag)
 # Two very subtle keyframes for future animation; render delivered is a still.
 orig=e.location.copy()
 for f,offset in [(1,(0,0)),(42,(-.095,.045)),(80,(0,0))]:
  e.location=(orig.x+offset[0],orig.y+offset[1],orig.z+(0 if f!=42 else .026));e.keyframe_insert(data_path='location',frame=f)
 return e
cursor('Peer 01 / iris',1.32,.55,.93,-12,vio,lilac)
cursor('Peer 02 / lagoon',.34,-.32,.81,12,cyan,mint)
cursor('Peer 03 / ember',-1.02,-1.09,.57,20,orange,amber)
S.frame_start=1;S.frame_end=80;S.frame_set(1)
# A broad neutral studio key and color accents kept to material edges.
def area(name,pos,target,power,color,size,size_y=None):
 d=bpy.data.lights.new(name,'AREA');d.energy=power;d.color=color;d.shape='RECTANGLE' if size_y else 'DISK';d.size=size
 if size_y:d.size_y=size_y
 o=bpy.data.objects.new(name,d);bpy.context.collection.objects.link(o);o.location=pos;o.rotation_euler=(Vector(target)-o.location).to_track_quat('-Z','Y').to_euler();return o
area('01 | silk key',(-3,-5,7),(0,0,.5),680,(.88,.92,1),6.5,4)
area('02 | white strip',(-5,5,2.0),(0,0,1),210,(.73,.78,1),6.5,.56)
area('03 | violet edge',(-6,1,2),(-1,0,1),190,(.48,.24,1),3.6,2.6)
area('04 | mint edge',(5,2,3),(1,0,.8),310,(.26,.82,1),5,.55)
area('05 | amber bounce',(1,-5,3),(0,0,.8),100,(1,.64,.47),3.6,1.2)
# Camera: a compact three-quarter view. A modest tilt preserves readable synthetic code.
d=bpy.data.cameras.new('Product lens');cam=bpy.data.objects.new('Camera / main',d);bpy.context.collection.objects.link(cam);S.camera=cam
cam.location=(3.7,-10.0,11.20);target=Vector((-.12,.18,.83));cam.rotation_euler=(target-cam.location).to_track_quat('-Z','Y').to_euler();d.type='ORTHO';d.ortho_scale=9.05
# Source is self-contained (font packed); built-in denoising only, no imported models/textures/HDRI.
if mode in ('final','source'):
 bpy.ops.file.pack_all(); bpy.ops.wm.save_as_mainfile(filepath=os.path.join(out,'Cortex-Shared-Surface.blend'))
 if mode=='source':sys.exit(0)
S.render.filepath=os.path.join(out,'Cortex-Shared-Surface'+('-Proof' if mode!='final' else '')+'.png')
bpy.ops.render.render(write_still=True)
