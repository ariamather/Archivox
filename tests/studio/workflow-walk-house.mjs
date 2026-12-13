// Two enclosed landings connected by a single three-rise staircase. The beam crosses the stairwell.
export const houseSize = { width: 7, height: 8, length: 11 };
export const houseDelivery = { kind: "walkable", entry: [2, 1, 2], targets: [
  { id: "study", name: "书房", feet: [4, 1, 3] }, { id: "attic", name: "阁楼", feet: [4, 4, 9] },
] };
export const houseMacro = { front: "-z", storeys: [], guides: [{ kind: "mass", guideId: "house", name: "House",
  boxes: [{ min: { x: 0, y: 0, z: 0 }, max: { x: 6, y: 7, z: 10 } }] }] };
const lintel = 'voxel.block(1,1,4,"oak_planks");';
export const stairBeam = { partId: "lintel", guideId: "house", replacePart: true,
  code: lintel + 'voxel.block(2,4,6,"oak_planks");' };
export const repairedLintel = { ...stairBeam, code: lintel };
export const houseJobs = [
  { partId: "floors", code: 'voxel.box(0,0,1,6,0,10,"stone"); voxel.box(1,3,8,5,3,9,"oak_planks");' },
  { partId: "shell", code: [
    'voxel.box(0,1,1,0,6,10,"bricks"); voxel.box(6,1,1,6,6,10,"bricks");',
    'voxel.box(1,1,10,5,6,10,"bricks"); voxel.box(0,7,1,6,7,10,"oak_planks");',
    'voxel.box(1,1,1,1,6,1,"bricks"); voxel.box(3,1,1,5,6,1,"bricks"); voxel.box(2,3,1,2,6,1,"bricks");',
    'voxel.box(1,1,5,1,6,7,"bricks"); voxel.box(3,1,5,5,6,7,"bricks");',
  ].join("\n") },
  { partId: "stairs", code: [
    'for (let i=0; i<3; i++) {',
    '  if (i>0) voxel.box(2,1,i+5,2,i,i+5,"stone");',
    '  voxel.block(2,i+1,i+5,"oak_stairs[facing=south,half=bottom,shape=straight]");',
    '}',
  ].join("\n") },
  repairedLintel,
].map(job => ({ guideId: "house", ...job }));
