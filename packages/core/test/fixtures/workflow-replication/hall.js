group('shell');
function skin(x,y,z){
 let h=hash(x,y,z);
 return h<0.045?'granite':h<0.084?'polished_granite':h<0.113?red:brick;
}
function wall(x,z,X,Z,y,Y){for(let v=y;v<=Y;v++)for(let u=x;u<=X;u++)for(let t=z;t<=Z;t++)b(u,v,t,skin(u,v,t))}
function rectwalls(x,z,X,Z,y,Y){wall(x,z,X,z,y,Y);wall(x,Z,X,Z,y,Y);wall(x,z,x,Z,y,Y);wall(X,z,X,Z,y,Y)}
function frontWindow(cx,z,base,h,r=2){
 for(let dx=-r;dx<=r;dx++){
 let top=base+h-(abs(dx)===r?1:0);
 for(let y=base;y<=top;y++)b(cx+dx,y,z,(dx===0&&r>1||y===base+2&&h>=5)?'stripped_dark_oak_log':'gray_stained_glass');
 b(cx+dx,top+1,z,dx===0?pale:'polished_granite');
 }
 row(cx-r-1,cx+r+1,base-1,z-1,slab('polished_granite',true));
}
function hallWidth(z){return z<=164?20:max(0,round(20*(181-z)/17))}
for(let z=137;z<=181;z++){
 let w=hallWidth(z);
 box(C-w,3,z,C+w,5,z,stone);row(C-w,C+w,6,z,board);
 let wp=hallWidth(z+1);
 if(z===137){wall(C-w,z,C+w,z,7,22)}
 else {for(let a of [-1,1]){let x=C+a*w;let X=C+a*min(w,wp+1);wall(min(x,X),z,max(x,X),z,7,22);}}
}
for(let s of [-1,1]){
 for(let z of [143,151,159,167,173]){
 let w=hallWidth(z);let x=C+s*w;
 for(let dz=-2;dz<=2;dz++){
 let xx=C+s*hallWidth(z+dz);for(let y=9;y<=18-(abs(dz)===2?1:0);y++)b(xx,y,z+dz,(dz===0||y===13)?'stripped_dark_oak_log':'light_gray_stained_glass');
 b(xx,19-(abs(dz)===2?1:0),z+dz,'polished_granite');
 }
 }
}
// Axial vestibule and tower foundations, limestone datum and corner piers.
box(19,3,122,75,5,138,stone);box(19,6,122,75,6,138,gray);
for(const tx of [25,69]){
 let x=tx-6,X=tx+6;
 rectwalls(x,122,X,138,7,30);box(x-1,6,121,X+1,6,139,gray);
 for(let z of [122,138])for(let xx of [x,X]){column(xx,7,z,30,'polished_granite');column(xx,9,z-1,28,brick)}
 for(let xx of [tx-4,tx+4]){
 column(xx,8,121,28,'polished_granite');
 for(let y of [11,20,26])column(xx,y-1,121,y+1,jade);
 }
 for(let y of [8,18,25])frontWindow(tx,122,y,y===18?3:4);
 for(let y of [15,23]){diamond(tx,y,121,pale);b(tx,y,121,gray)}
 for(let xx=x;xx<=X;xx++){let rise=round((6-abs(xx-tx))*.85);column(xx,30,122,30+rise,brick);column(xx,30,138,30+rise,brick)}
 for(let z of [126,133])for(let y of [9,19,25])for(let dz=-1;dz<=1;dz++){
 b(tx+(tx<C?-6:6),y,z+dz,'gray_stained_glass');b(tx+(tx<C?-6:6),y+1,z+dz,'gray_stained_glass');
 }
}
for(let [x,X] of [[7,18],[76,87]]){
 box(x,3,125,X,6,138,stone);rectwalls(x,125,X,138,7,14);box(x,15,125,X,15,138,'polished_granite');
 ringBox(x,125,X,138,16,16,slab('brick'));
 for(let xx of [x+3,X-3])frontWindow(xx,125,8,4,1);
}
// Two-storey vestibule behind the three open bays. A carved tall brick arch spans both levels.
wall(32,133,62,133,7,23);box(44,7,133,50,13,133,air);
for(let xx of [37,57])frontWindow(xx,133,8,5,2);
for(let xx of [37,47,57])frontWindow(xx,133,17,5,2);
box(44,7,137,50,13,137,air);
group('arcade');
for(let z=117;z<=122;z++){
 let y=min(6,3+floor((z-117)*.8));box(33,3,z,61,y-1<3?3:y-1,z,gray);
 row(33,61,y,z,stair('polished_andesite','south'));
 for(let x of [32,62])column(x,3,z,y+1,'polished_granite');
}
for(let px of [32,42,52,62]){
 box(px-1,7,122,px+1,8,124,'polished_granite');
 box(px,9,122,px,19,124,brick);column(px,10,121,18,'polished_granite');
 box(px-1,19,121,px+1,20,124,'polished_granite');
}
for(let cx of [37,47,57])for(let dx=-4;dx<=4;dx++){
 let h=19+round(3.2*Math.sqrt(max(0,1-(dx/4.5)**2)));
 for(let z=122;z<=124;z++){b(cx+dx,h,z,dx===0?pale:'polished_granite');column(cx+dx,h+1,z,24,brick)}
}
box(32,25,122,62,25,133,'polished_granite');for(let x=32;x<=62;x++){
 b(x,26,122,x%3===0?brick:slab('brick'));if(x%3===0)b(x,27,122,slab('polished_granite'));
}
group('interior');
// Side aisles, paired ranks of raised pews, transverse balcony with two staircases.
box(33,6,134,61,6,137,board);
for(let z of [149,152,155,158,161,164]){
 for(let [x,X] of [[32,37],[39,44],[50,55],[57,62]]){
 for(let xx=x;xx<=X;xx++)b(xx,7,z,stair('spruce','north'));
 b(x,7,z-1,slab('dark_oak'));b(X,7,z-1,slab('dark_oak'));
 }
}
box(39,7,169,55,7,174,'dark_oak_planks');box(42,8,170,52,8,175,board);
row(43,51,7,168,stair('spruce','south'));row(44,50,8,169,stair('spruce','south'));
box(46,9,171,48,9,172,'dark_oak_planks');b(47,10,171,'lectern[facing=north]');
for(let x of [42,52]){column(x,9,173,15,'stripped_spruce_log');b(x,16,173,'lantern')}
box(42,12,175,52,16,175,'red_terracotta');box(44,13,174,50,15,174,'smooth_sandstone');
box(30,13,138,64,13,144,wood);row(30,64,14,144,'spruce_fence');
for(let x of [30,39,55,64]){column(x,7,144,12,'stripped_spruce_log');b(x,12,143,stair('spruce','south',true))}
for(let x of [30,61]){
 for(let i=0;i<7;i++){let z=151-i;box(x,7,z,x+2,7+i,z,wood);row(x,x+2,7+i,z,stair('spruce','north'))}
}
for(let x of [33,51])for(let z of [139,142])row(x,x+9,14,z,stair('spruce','north'));
for(let z of [146,156,164]){
 let width=hallWidth(z);
 for(let s of [-1,1]){let x=C+s*(width-1);column(x,7,z,22,'stripped_spruce_log');line(x,22,z,C,31,z,'dark_oak_log');}
 row(C-width+1,C+width-1,22,z,'dark_oak_log[axis=x]');
 column(C,18,z,21,'chain');row(C-2,C+2,17,z,'dark_oak_fence');
 for(let dx of [-2,0,2])b(C+dx,16,z,'lantern[hanging=true]');
}
group('roof');
// Long tiled gables over both towers; tiled ridge caps and restrained eave lifts.
for(let tx of [25,69])for(let z=120;z<=140;z++)for(let dx=-8;dx<=8;dx++){
 let y=31+floor((8-abs(dx))*.83);
 let m=dx===0?jade:stair((z===120||z===140)?'dark_prismarine':'prismarine_brick',dx<0?'east':'west');
 b(tx+dx,y,z,m);b(tx+dx,y-1,z,(z===120||z===140)?'stripped_spruce_log':jade);
 if(dx===0)b(tx,y+1,z,slab('dark_prismarine'));
}
for(let x=31;x<=63;x++)for(let z=126;z<=139;z++){
 let dep=min(z-126,139-z),y=25+floor(dep*.62);
 b(x,y,z,stair('dark_prismarine',z<133?'south':'north'));
 if(z===132||z===133)b(x,y+1,z,slab('prismarine_brick'));
}
// Five-sided hip roof with diagonal ridges over the angled southern end.
function roofw(z){return z<165?22:max(0,round(22*(184-z)/19))}
function hy(x,z){let w=roofw(z);let d=min(w-abs(x-C),z-135,(184-z)*.8);return 23+floor(max(0,d)*.52)}
for(let z=135;z<=184;z++)for(let x=C-roofw(z);x<=C+roofw(z);x++){
 let y=hy(x,z),w=roofw(z),side=w-abs(x-C),north=z-135;
 let f=north<side?'south':(x<C?'east':'west');
 let ridge=abs(north-side)<=1||abs(x-C)<=1&&z>=153||z>=165&&abs(abs(x-C)-round((184-z)*.58))<1;
 let m=ridge?jade:stair((x+2*z)%13===0?'prismarine_brick':'dark_prismarine',f);
 b(x,y-1,z,jade);b(x,y,z,m);
 if(ridge)b(x,y+1,z,slab('dark_prismarine'));
}
for(let [x,z,r] of [[47,158,3],[35,165,2],[59,165,2]]){
 let y=hy(x,z);for(let yy=y-2;yy<=y+1;yy++)disc(x,yy,z,r,'polished_andesite');
 for(let u=-r;u<=r;u++)for(let v=-r;v<=r;v++)if(oct(u,v)<=r+.36&&oct(u,v)>r-1)column(x+u,y+2,z+v,y+3,(abs(u)===r&&v===0||abs(v)===r&&u===0)?'stripped_dark_oak_log':'gray_stained_glass');
 for(let a=0;a<=r;a++)disc(x,y+4+a,z,r+1-a,a%2?tile:jade);
 b(x,y+5+r,z,'polished_blackstone_wall');
}
