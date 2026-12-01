"""Build static/assets/car.glb (web car) from the reel's car_master.blend.
Run: <reel>/.venv-mac/bin/python tools_web/export_car.py <car_master.blend> <out.glb>   (CAR_LOD=1 for the low-poly LOD)
Car model: "F1 - 2022" by timo74 (Sketchfab, CC BY 4.0)."""
import bpy, sys, mathutils
src, out = sys.argv[-2], sys.argv[-1]
bpy.ops.wm.open_mainfile(filepath=src)
import os
TARGET = {"body": 60000, "hub": 2500, "spin": 9000}
if os.environ.get("CAR_LOD") == "1":   # far-away version (static/assets/car_lod.glb)
    TARGET = {"body": 5000, "hub": 250, "spin": 900}
scene = bpy.context.scene
for c in list(bpy.data.collections):
    objs = [o for o in c.all_objects if o.type == "MESH"]
    if not objs:
        continue
    key = c.name.replace("CAR_", "")
    kind = "body" if key == "body" else key.split("_")[1]
    if c.name not in [x.name for x in scene.collection.children_recursive]:
        scene.collection.children.link(c)
    bpy.ops.object.select_all(action="DESELECT")
    for o in objs:
        o.hide_set(False); o.hide_viewport = False
        # make data single-user so join/modifiers work
        if o.data.users > 1:
            o.data = o.data.copy()
        o.select_set(True)
    bpy.context.view_layer.objects.active = objs[0]
    bpy.ops.object.convert(target="MESH")
    bpy.ops.object.join()
    ob = bpy.context.view_layer.objects.active
    ob.name = key
    tris = sum(len(p.vertices) - 2 for p in ob.data.polygons)
    ratio = min(1.0, TARGET[kind] / max(tris, 1))
    m = ob.modifiers.new("dec", "DECIMATE"); m.ratio = ratio; m.use_collapse_triangulate = True
    bpy.ops.object.modifier_apply(modifier="dec")
    ws = [ob.matrix_world @ mathutils.Vector(b) for b in ob.bound_box]
    ctr = sum(ws, mathutils.Vector()) / 8
    print("PART", key, tris, "->", sum(len(p.vertices) - 2 for p in ob.data.polygons), "center", [round(x, 3) for x in ctr], "parent", ob.parent.name if ob.parent else None)
    ob["part"] = key
# keep only the joined parts
keep = {o.name for o in bpy.data.objects if "part" in o.keys()}
for o in list(bpy.data.objects):
    if o.name not in keep:
        bpy.data.objects.remove(o, do_unlink=True)
for o in bpy.data.objects:
    o.parent = None
bpy.ops.object.select_all(action="SELECT")
bpy.ops.export_scene.gltf(filepath=out, export_format="GLB", use_selection=True, export_apply=True,
                          export_draco_mesh_compression_enable=True, export_draco_mesh_compression_level=7,
                          export_draco_position_quantization=14, export_draco_normal_quantization=10, export_draco_texcoord_quantization=12, export_image_format="JPEG",
                          export_extras=True, export_yup=True)
print("WROTE", out)
