// New scene only. For edits, open a workspace copy instead of resetting.
await ba.session.reset({width: 320, height: 240, fps: 24});
const scene = C.scene;
scene.render.engine = "CYCLES";
scene.cycles.device = "CPU";
scene.cycles.samples = 8;

bpy.ops.mesh.primitive_cube_add({size: 2});
const model = C.object;
model.name = "Block";
const bevel = model.modifiers.new("Rounded edges", "BEVEL");
bevel.width = 0.16;
bevel.segments = 6;
const clay = D.materials.new("Clay");
clay.node_tree.nodes.get("Principled BSDF").inputs.get("Base Color").default_value = [0.8, 0.19, 0.04, 1];
model.data.materials.append(clay);

function aim(object) {
  object.rotation_euler = Vector([0, 0, 0]).sub(object.location).to_track_quat("-Z", "Y").to_euler();
}
bpy.ops.object.camera_add({location: [4, -6, 4]});
scene.camera = C.object;
aim(scene.camera);
bpy.ops.object.light_add({type: "AREA", location: [-2, -4, 5]});
C.object.data.energy = 800;
C.object.data.size = 4;
aim(C.object);

await ba.session.save({path: "block.blend"});
const mesh = await ba.export.glb({path: "block.glb", objects: [model.name]});
const frame = await ba.render.frame({path: "block.png", engine: "CYCLES", device: "CPU", attach: "none"});
return {triangles: mesh.triangles, width: frame.width, height: frame.height};
