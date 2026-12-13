group('monument');
const cz=82;
for(let i=0;i<3;i++){disc(C,3+i,cz,10-i,i===2?'polished_granite':i===1?'smooth_stone':gray);}
for(let u=-8;u<=8;u++)for(let v=-8;v<=8;v++)if(oct(u,v)<=8.3 && oct(u,v)>7.2&&abs(u)>2&&abs(v)>2)b(C+u,6,cz+v,'polished_diorite_slab');
for(let u of [-6,6])for(let v of [-6,6]){column(C+u,5,cz+v,7,pale);b(C+u,8,cz+v,slab('smooth_stone'))}
for(let d=-1;d<=1;d+=2)for(let i=0;i<3;i++)for(let u=-2;u<=2;u++){
 b(C+u,3+i,cz+d*(10-i),stair('polished_andesite',d<0?'south':'north'));
}
box(43,6,78,51,6,86,'polished_granite');box(44,7,79,50,7,85,'smooth_sandstone');
box(45,8,80,49,10,84,'polished_granite');box(44,11,79,50,11,85,'cut_sandstone');
b(47,9,80,'chiseled_sandstone');
const bronze='weathered_copper',shade='dark_prismarine',light='exposed_cut_copper';
for(let xx of [46,48]){box(xx,12,81,xx,12,83,shade);column(xx,13,82,14,bronze)}
box(46,15,82,48,17,83,bronze);row(46,48,17,81,bronze);
b(45,17,82,bronze);b(45,16,81,bronze);b(45,15,80,'weathered_cut_copper_slab');
b(49,17,82,shade);b(49,16,82,bronze);b(49,15,81,'weathered_cut_copper_slab');
b(47,18,82,bronze);b(47,19,82,'weathered_cut_copper');b(47,19,81,'weathered_cut_copper_slab');
b(47,20,82,slab('dark_prismarine'));
for(let s of [-1,1])for(let t of [-1,1]){
 let x=C+11*s,z=cz+8*t;
 ball(x,4,z,2.7,1.7,2.3,nameLeaf('azalea'));b(x,3,z,'oak_log');
}
group('pbase');
const pz=21;
for(let i=0;i<3;i++)disc(C,3+i,pz,11,i===2?pale:gray);
for(let d of [-1,1])for(let i=0;i<3;i++)for(let u=-2;u<=2;u++){
 let k=14-i;
 b(C+u,3+i,pz+k*d,stair('polished_andesite',d<0?'south':'north'));
 b(C+k*d,3+i,pz+u,stair('polished_andesite',d<0?'east':'west'));
 for(let h of [-3,3]){column(C+h,3,pz+k*d,4+i,'smooth_stone');column(C+k*d,3,pz+h,4+i,'smooth_stone')}
}
for(let u=-11;u<=11;u++)for(let v=-11;v<=11;v++){
 let d=oct(u,v);if(d>11.36||d<=10.35||abs(u)<3||abs(v)<3)continue;
 b(C+u,6,pz+v,(u+v)%3===0?pale:'diorite_wall');
 b(C+u,7,pz+v,slab('polished_diorite'));
 if(min(abs(u),abs(v))===4||min(abs(u),abs(v))===3)b(C+u,8,pz+v,slab('smooth_stone'));
}
group('pavilion');
// The vertices face diagonally to the walk, leaving all four cardinal entrances open.
let vertices=[];
for(let i=0;i<8;i++){let a=(i+.5)*pi/4;vertices.push([round(6.7*Math.cos(a)),round(6.7*Math.sin(a))])}
for(let i=0;i<8;i++){
 let [u,v]=vertices[i],[U,V]=vertices[(i+1)%8],x=C+u,z=pz+v;
 b(x,6,z,'chiseled_stone_bricks');column(x,7,z,14,'red_terracotta');
 b(x,14,z,'stripped_mangrove_log');line(x,15,z,C+U,15,pz+V,'mangrove_planks');
 line(x,14,z,C+round((u*2+U)/3),14,pz+round((v*2+V)/3),'stripped_mangrove_log');
 line(x,15,z,C+round(u*1.35),16,pz+round(v*1.35),'stripped_spruce_log');
}
line(C-6,15,pz,C+6,15,pz,'dark_oak_log[axis=x]');column(C,13,pz,14,'chain');
// Suspended bell with a shoulder, spreading skirt, lip and isolated clapper.
b(C,13,pz,'exposed_copper');disc(C,12,pz,1,'raw_iron_block');
for(let y of [10,11])disc(C,y,pz,1,'exposed_copper');
disc(C,9,pz,2,'exposed_cut_copper',true);b(C,9,pz,'bell');b(C,8,pz,'exposed_cut_copper_slab');
for(let s of [-1,1]){row(C-2,C+2,14,pz+s*6,wood);for(let u of [-1,1])b(C+u,14,pz+s*7,'raw_gold_block')}
// Tiled roof rings, lifted hips and projecting red-and-ochre bracket ends.
function pavilionRoof(r,base,height){
 for(let u=-r;u<=r;u++)for(let v=-r;v<=r;v++){
 let d=oct(u,v);if(d>r+.35)continue;
 let ang=Math.atan2(v,u),vertex=(1+Math.cos(8*(ang-pi/8)))/2,t=min(1,d/r);
 let center=height*(1-t)**1.48, lift=1.75*(t**4)*(vertex**3);
 let h=base+center+lift,y=floor(h);
 let hip=vertex>.86;
 let m=hip?'dark_prismarine':(abs(u)+abs(v))%5===0?'prismarine_bricks':'oxidized_cut_copper';
 b(C+u,y-1,pz+v,d>r-1?'stripped_spruce_log':'dark_prismarine');b(C+u,y,pz+v,h-y>.48?m:slab(m==='oxidized_cut_copper'?'oxidized_cut_copper':m==='prismarine_bricks'?'prismarine_brick':'dark_prismarine'));
 if(hip&&d>r-.8)b(C+u,y+1,pz+v,slab('prismarine_brick'));
 }
}
pavilionRoof(10,16,4);
for(let [u,v] of vertices){column(C+round(u*.52),19,pz+round(v*.52),21,'red_terracotta')}
pavilionRoof(6,21,5);
b(C,26,pz,'dark_prismarine');b(C,27,pz,'polished_blackstone_wall');b(C,28,pz,'lightning_rod');
