"""Export the native Cortex Shared Surface Blender model to portable glTF 2.0."""
import bpy,sys,os
from mathutils import Vector
dest=sys.argv[sys.argv.index('--')+1]
bpy.ops.object.select_all(action='DESELECT')
for o in bpy.context.scene.objects:
 if o.type in {'MESH','CURVE','FONT','EMPTY'} and o.name!='Infinite graphite sweep':
  o.select_set(True)
# glTF conversion keeps nodes, curves/font-derived meshes, beveled geometry,
# material properties and cursor parent transforms; animation done in browser.
bpy.ops.export_scene.gltf(filepath=dest,export_format='GLB',use_selection=True,export_apply=True,export_cameras=False,export_lights=False,export_animations=False,export_yup=True)
print("Exported",dest,os.stat(dest).st_size)
