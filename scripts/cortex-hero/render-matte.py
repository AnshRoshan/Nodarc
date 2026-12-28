"""Derive exact object silhouette from native original Blender geometry.
This is a separate render pass; the original studio lighting and materials
of the independently reopenable .blend file are not changed.
"""
import bpy,os,sys
out=sys.argv[sys.argv.index('--')+1]
scene=bpy.context.scene
bpy.data.objects['Infinite graphite sweep'].hide_render=True
m=bpy.data.materials.new('Temporary silhouette emission');m.use_nodes=True
n=m.node_tree.nodes;n.clear();e=n.new('ShaderNodeEmission');e.inputs[0].default_value=(1,1,1,1);o=n.new('ShaderNodeOutputMaterial');m.node_tree.links.new(e.outputs['Emission'],o.inputs['Surface'])
for l in scene.view_layers:l.material_override=m
scene.render.film_transparent=True
scene.cycles.samples=5;scene.cycles.use_adaptive_sampling=False;scene.cycles.use_denoising=False
scene.render.threads_mode='FIXED';scene.render.threads=2
scene.render.resolution_x=1320;scene.render.resolution_y=916;scene.render.resolution_percentage=100
scene.render.image_settings.file_format='PNG';scene.render.image_settings.color_mode='RGBA'
scene.render.filepath=os.path.join(out,'silhouette.png')
bpy.ops.render.render(write_still=True)
