"""Bake the "F1 NOVA" Blender model into the web car: static/assets/car_nova_l0/l1/l2.glb, car_nova_inside.glb, car_nova_mask.png.

Run (Blender 5.1 as a Python module: python3.13 -m venv v && v/bin/pip install bpy==5.1.2 pillow):
    v/bin/python tools_web/export_nova.py -- "f1 nova v1.blend" static/assets ["F1 Nova Livery/NOVA_Livery_Mask.png"]

What it does (the model's own guide, F1_NOVA_Technical_Guide_v1.md, sections 4, 8 and 12):
- groups every mesh by the rig bone that carries it (Wheel_* spin, Steer_* steer, Hub_* unsprung, DRS, SteeringWheel,
  else the sprung body); the carbon tub (IN_SurvivalCell) is its own part so X-ray mode can turn it to glass
- drops the hangar, the reveal rig, the under-panel foil and the model's own "27" race numbers
- applies modifiers (subdivision at 0, a Decimate put first so solidified shells stay closed), puts every part in the
  car frame (origin at the rig, x - 0.25 so mid-wheelbase sits where the old car had it), keeps LiveryUV on paint only
- wing elements get "LIVW_<material>" names, so a player's livery is painted on the wings as well
- three LODs (~265 k / 58 k / 8 k triangles) + the internals (power unit, gearbox, tanks, wiring: ~62 k), Draco
The game rig that animates the parts is static/js/three/nova.js.
"""
import bpy, sys, math, json, mathutils
args = sys.argv[sys.argv.index("--")+1:]
src, outdir = args[:2]
bpy.ops.wm.open_mainfile(filepath=src, load_ui=False, use_scripts=False)
rig = bpy.data.objects["F1_Rig"]
VL = bpy.context.view_layer
ORIGIN = rig.matrix_world.translation.copy()
XOFF = -0.25          # game frame: old car's mid-wheelbase sat at x = -0.25
BONE = {"Wheel_FL":"spin_FL","Wheel_FR":"spin_FR","Wheel_RL":"spin_RL","Wheel_RR":"spin_RR",
        "Steer_FL":"steer_FL","Steer_FR":"steer_FR","TRO_FL":"steer_FL","TRO_FR":"steer_FR",
        "Hub_RL":"hub_RL","Hub_RR":"hub_RR","Susp_FL":"hub_FL","Susp_FR":"hub_FR",
        "DRS":"drs","SteeringWheel":"swheel"}
def colls(c, out):
    out.append(c)
    for ch in c.children: colls(ch, out)
    return out
car_colls = colls(bpy.data.collections["F1 Car"], [])
cname = {}
for c in car_colls:
    for o in c.objects: cname[o.name] = c.name
def part_of(o):
    p = o
    while p:
        if p.parent and p.parent.name == "F1_Rig" and p.parent_type == "BONE":
            return BONE.get(p.parent_bone, "body")
        p = p.parent
    return "body"
deps = bpy.context.evaluated_depsgraph_get()
objs = [o for o in bpy.data.objects if o.type in ("MESH","CURVE") and o.name in cname and not o.hide_render]
info = {}
for o in objs:
    c = cname[o.name]
    if c in ("Foil Silver", "Foil Gold"): continue
    if o.name.startswith("F1_Number.") or o.name == "HLM_Decal27": continue   # the model's own "27": every car would carry it
    for m in o.modifiers:
        if m.type == "SUBSURF": m.levels = 0; m.render_levels = 0
    info[o.name] = dict(coll=c, part=("tub" if o.name == "IN_SurvivalCell" else "inside" if c == "Inside" else part_of(o)))
bpy.context.view_layer.update()
deps = bpy.context.evaluated_depsgraph_get()
for o in objs:
    if o.name not in info: continue
    e = o.evaluated_get(deps)
    me = e.to_mesh(); me.calc_loop_triangles(); T = len(me.loop_triangles)
    bb = [e.matrix_world @ mathutils.Vector(v) for v in o.bound_box]
    info[o.name]["tris"] = T
    info[o.name]["size"] = max((max(v[i] for v in bb) - min(v[i] for v in bb)) for i in range(3))
    e.to_mesh_clear()

CAT = {"Shell":1.0,"Halo":0.8,"Floor & Diffuser":0.7,"Wheels":0.3,"Brakes & Ducts":0.25,"Driver":0.6,"Inside":0.6}
BIG = ("Shell","Halo","Floor & Diffuser","Front Wing","Rear Wing","Wheels","Driver")
def target(n, i, lod):
    T, c, sz = i["tris"], i["coll"], i["size"]
    if lod == 0: s = 0.75; keep = sz > 0.0
    elif lod == 1: s = 0.16; keep = sz > 0.10 and c not in ("Numbers, Seams & Bolts","Cameras & Antennas")
    else: s = 0.03; keep = sz > 0.30 and (c in BIG or c == "Cockpit" and "Seat" in n) and "Text" not in n and "Human" != n
    if not keep or T == 0: return 0
    t = 3000 * (T / 3000) ** 0.35 * CAT.get(c, 1.0) if T > 3000 else T
    t = min(T, max(t * s, 12 if lod == 2 else 24))
    return int(t)

import re
WING = re.compile(r"^F1_(FW_(Main|Flap\d|Endplate|Diveplane)|RW_(MainPlane|DRSFlap|Gurney)|BeamWing\.(Upper|Lower))")
def bake(lod, which):
    scene_objs = []
    total = 0
    for o in objs:
        i = info.get(o.name)
        if not i or (i["part"] == "inside") != (which == "inside"): continue
        t = target(o.name, i, lod if which != "inside" else 0)
        if t <= 0: continue
        dec = None
        if t < i["tris"]:
            dec = o.modifiers.new("lod_dec", "DECIMATE"); dec.ratio = t / i["tris"]
            dec.use_collapse_triangulate = True
            if o.modifiers and o.modifiers[0].type != "ARMATURE":   # before solidify/bevel: keeps shells closed
                o.modifiers.move(len(o.modifiers) - 1, 0)
        VL.update()
        d = VL.depsgraph
        e = o.evaluated_get(d)
        me = bpy.data.meshes.new_from_object(e, preserve_all_data_layers=False, depsgraph=d)
        mw = e.matrix_world.copy()
        if dec: o.modifiers.remove(dec)
        me.transform(mw)
        me.transform(mathutils.Matrix.Translation(-ORIGIN + mathutils.Vector((XOFF, 0, 0))))
        if WING.match(o.name):   # wings take the player's livery too: own material names so the game can tell
            for k, m in enumerate(me.materials):
                if m and m.name != "F1_Livery" and not m.name.startswith("LIVW_"):
                    me.materials[k] = bpy.data.materials.get("LIVW_" + m.name) or m.copy()
                    me.materials[k].name = "LIVW_" + m.name
        livery = any(m and m.name == "F1_Livery" for m in me.materials)
        for uv in list(me.uv_layers):
            if not (livery and uv.name == "LiveryUV"): me.uv_layers.remove(uv)
        for a in list(me.attributes):
            if not a.name.startswith(".") and a.name not in ("position","sharp_face","sharp_edge","material_index") and a.domain != "CORNER":
                try: me.attributes.remove(a)
                except Exception: pass
        me.calc_loop_triangles(); total += len(me.loop_triangles)
        ob = bpy.data.objects.new(f"{i['part']}__{o.name}", me)
        scene_objs.append((i["part"], ob))
    return scene_objs, total

out = {}
for lod, which in ((0,"car"),(1,"car"),(2,"car"),(0,"inside")):
    sc = bpy.data.scenes.new(f"export_{which}{lod}")
    col = sc.collection
    built, total = bake(lod, which)
    parts = {}
    for p, ob in built: parts.setdefault(p, []).append(ob)
    for p, obs in parts.items():
        for ob in obs: col.objects.link(ob)
        with bpy.context.temp_override(scene=sc, view_layer=sc.view_layers[0], active_object=obs[0], selected_editable_objects=obs, selected_objects=obs):
            if len(obs) > 1: bpy.ops.object.join()
        obs[0].name = (f"L{lod}_{p}" if which == "car" else f"IN_{p}")
        obs[0].data.name = obs[0].name
    print(which, lod, "tris", total, {p: len(v) for p, v in parts.items()}, flush=True)
    fn = f"{outdir}/{'car_nova' if which == 'car' else 'car_nova_inside'}{'' if which != 'car' else '_l'+str(lod)}.glb"
    with bpy.context.temp_override(scene=sc, view_layer=sc.view_layers[0]):
        bpy.ops.export_scene.gltf(filepath=fn, export_format="GLB", use_active_scene=True, export_yup=True,
            export_apply=True, export_texcoords=True, export_normals=True, export_materials="EXPORT",
            export_image_format="NONE", export_draco_mesh_compression_enable=True, export_draco_mesh_compression_level=7,
            export_draco_position_quantization=14, export_draco_normal_quantization=8, export_draco_texcoord_quantization=12,
            export_extras=False, export_cameras=False, export_lights=False, export_animations=False, export_skins=False)
    out[fn] = total
print(json.dumps(out))

if len(args) > 2:   # the livery mask (R secondary, G bare carbon, B tertiary) at 1024 for the web
    from PIL import Image
    Image.open(args[2]).convert("RGB").resize((1024, 1024), Image.LANCZOS).save(f"{outdir}/car_nova_mask.png", optimize=True)
