const C=47,air='air',g='grass_block',stone='stone_bricks',pale='polished_diorite',gray='polished_andesite',brick='bricks',red='red_terracotta',jade='dark_prismarine',tile='prismarine_bricks',wood='dark_oak_planks',board='spruce_planks',gold='raw_gold_block';
let groupName='';
function group(n){groupName=n}
const b=(x,y,z,m)=>voxel.block(x,y,z,'minecraft:'+m);
const box=(x,y,z,X,Y,Z,m)=>voxel.box(x,y,z,X,Y,Z,'minecraft:'+m);
const line=(x,y,z,X,Y,Z,m)=>voxel.line(x,y,z,X,Y,Z,'minecraft:'+m);
const stair=(m,f,top=false)=>m+'_stairs[facing='+f+',half='+(top?'top':'bottom')+']';
const slab=(m,top=false)=>m+'_slab[type='+(top?'top':'bottom')+']';
const round=Math.round,abs=Math.abs,max=Math.max,min=Math.min,floor=Math.floor,ceil=Math.ceil,pi=Math.PI;
function hash(x,y,z){let n=Math.sin(x*151.7+y*67.23+z*33.19)*13895.317;return n-floor(n)}
function ringBox(x,z,X,Z,y,Y,m){box(x,y,z,X,Y,z,m);box(x,y,Z,X,Y,Z,m);box(x,y,z,x,Y,Z,m);box(X,y,z,X,Y,Z,m)}
function ball(x,y,z,rx,ry,rz,m){voxel.ellipsoid(x,y,z,rx,ry,rz,'minecraft:'+m)}
function oct(x,z){return max(abs(x),abs(z),(abs(x)+abs(z))/1.4142)}
function disc(x,y,z,r,m,edge=false){for(let u=-r;u<=r;u++)for(let v=-r;v<=r;v++)if(oct(u,v)<=r+.36 && (!edge||oct(u,v)>r-1))b(x+u,y,z+v,m)}
function column(x,y,z,Y,m){box(x,y,z,x,Y,z,m)}
function row(x,X,y,z,m){box(x,y,z,X,y,z,m)}
function nameLeaf(m){return m+'_leaves[persistent=true]'}
function diamond(x,y,z,m){b(x,y+1,z,m);b(x-1,y,z,m);b(x+1,y,z,m);b(x,y-1,z,m)}
