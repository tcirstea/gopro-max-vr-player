import {test} from 'node:test';
import {createXRControls} from '../src/xr-controls.js';
import assert from 'node:assert/strict';
import {quaternionMatrix,multiplyMatrix3} from '../src/quaternion.js';
import {placePanel,panelHit,panelTarget,createPanelTimer,createXRPanel} from '../src/xr-panel.js';
const identity=()=>[1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1];
test('panel is placed along controller ray and stays world anchored',()=>{
 const ray=identity(),viewer=identity();ray[12]=.3;const panel=placePanel(ray,viewer);
 assert.deepEqual(panel.center,[.3,0,-1.6]);const hit=panelHit(panel,ray);assert.ok(Math.abs(hit.u-.5)<1e-8);assert.ok(Math.abs(hit.v-.5)<1e-8);
 ray[12]=10;assert.equal(panelHit(panel,ray),null);assert.deepEqual(panel.center,[.3,0,-1.6]);
 const behind=identity();behind[10]=-1;assert.equal(panelHit(panel,behind),null);
 const overhead=identity();overhead[9]=-1;overhead[10]=0;assert.ok(placePanel(overhead,viewer).right.every(Number.isFinite));
});
test('panel summoned near the floor or ceiling is upright for the viewer, whichever way they face',()=>{
 const turn=(axis,degrees)=>quaternionMatrix([Math.cos(degrees*Math.PI/360),...axis.map(v=>v*Math.sin(degrees*Math.PI/360))]);
 const rigid=(r,p=[0,0,0])=>[r[0],r[1],r[2],0,r[3],r[4],r[5],0,r[6],r[7],r[8],0,...p,1];
 const dot=(a,b)=>a.reduce((n,v,i)=>n+v*b[i],0);
 for(const heading of [0,45,90,180,-90])for(const [aim,hand] of [[-90,[0,0,0]],[-80,[0,-.45,-.15]],[-85,[.25,-.7,.05]],[-105,[.25,-.7,.05]],[90,[0,0,0]],[85,[.25,.1,-.1]]]){
  const body=turn([0,1,0],heading),at=[0,1,2].map(i=>body[i]*hand[0]+body[3+i]*hand[1]+body[6+i]*hand[2]);
  const panel=placePanel(rigid(multiplyMatrix3(body,turn([1,0,0],aim)),at),rigid(body)),label=`heading ${heading}, aim ${aim}`;
  // Looking down, the top of the text is away from the feet; looking up, it is behind the head.
  const forward=[-body[6],0,-body[8]],side=[body[0],0,body[2]];
  assert.ok(dot(panel.up,forward)*Math.sign(panel.normal[1])>.95,`${label}: up ${panel.up}`);assert.ok(dot(panel.right,side)>.95,`${label}: right ${panel.right}`);
  for(const v of [panel.normal,panel.right,panel.up])assert.ok(Math.abs(Math.hypot(...v)-1)<1e-6,label);
 }
 // Lying on one side with the panel below: the top of the head is the only useful up.
 for(const heading of [0,90,200])for(const lean of [-90,-85,90]){
  const lying=multiplyMatrix3(turn([0,1,0],heading),turn([0,0,1],lean)),panel=placePanel(rigid(turn([1,0,0],-90)),rigid(lying));
  assert.ok(dot(panel.up,[lying[3],lying[4],lying[5]])>.99,`lying ${heading}/${lean}: up ${panel.up}`);
 }
});
test('buttons and broad progress target respect capabilities',()=>{
 const state={canMute:true,canPrevious:true,canPlay:true,canNext:true,canSeek:true};
 for(const [u,action] of [[.12,'previous'],[.312,'play'],[.504,'next'],[.696,'mute'],[.888,'exit']])assert.equal(panelTarget({u,v:.25},state),action);
 assert.equal(panelTarget({u:.1,v:.6},state),'seek');assert.equal(panelTarget({u:.1,v:.6},{}),null);
 assert.equal(panelTarget({u:.312,v:.25},{}),null);assert.equal(panelTarget({u:.888,v:.25},{}),'exit');
});
test('auto-hide counts two seconds only while playing, holds during interaction and resets cleanly',()=>{
 const timer=createPanelTimer();for(let t=0;t<=5000;t+=100)assert.equal(timer.update(t,false),false);
 for(let t=5100;t<7000;t+=100)assert.equal(timer.update(t,true),false);assert.equal(timer.update(7000,true),true);
 timer.reset();for(let t=0;t<=5000;t+=100)assert.equal(timer.update(t,true,true),false);
 for(let t=5100;t<7000;t+=100)assert.equal(timer.update(t,true),false);assert.equal(timer.update(7000,true),true);
});
function harness(t){
 const descriptor=Object.getOwnPropertyDescriptor(globalThis,'document');t.after(()=>descriptor?Object.defineProperty(globalThis,'document',descriptor):delete globalThis.document);
 const context=()=>new Proxy({measureText:text=>({width:Array.from(text).length*14})},{get:(obj,key)=>key in obj?obj[key]:()=>{}});
 const ctx=context(),captionCtx=context(),canvases=[];globalThis.document={createElement:()=>{const canvas={getContext:()=>canvases.indexOf(canvas)===0?ctx:captionCtx};canvases.push(canvas);return canvas;}};
 const gl=new Proxy({getShaderParameter:()=>true,getProgramParameter:()=>true},{get:(obj,key)=>key in obj?obj[key]:/^[A-Z_0-9]+$/.test(key)?key:()=>({})});
 const actions=[],state={mediaId:1,canPlay:true,canSeek:true,canPrevious:true,canNext:true,canMute:true,muted:true,playing:false,duration:100,currentTime:20};
 const left={handedness:'left',targetRaySpace:{},gamepad:{mapping:'xr-standard',buttons:[{pressed:false}]}};
 const right={handedness:'right',targetRaySpace:{},gamepad:{mapping:'xr-standard',buttons:[{pressed:false}]}};
 const rays=new Map([[left.targetRaySpace,identity()],[right.targetRaySpace,identity()]]);
 const session={inputSources:[left,right],visibilityState:'visible'};const frame={getPose:space=>rays.get(space)?{transform:{matrix:rays.get(space)}}:null};
 const panel=createXRPanel(gl,{getState:()=>state,onAction:(...args)=>actions.push(args)});let time=0;
 const tick=()=>panel.update(session,time+=16,frame,{},identity());
 const aim=(source,u,v)=>{const ray=identity();ray[12]=(u-.5)*1.2;ray[13]=(.5-v)*.375;rays.set(source.targetRaySpace,ray);};
 const trigger=(source,down)=>{source.gamepad.buttons[0].pressed=down;tick();};
 panel.toggle(right);tick();return {panel,tick,aim,trigger,left,right,session,state,actions,rays,gl,ctx,captionCtx,canvases};
}
test('either hand can activate transport with trigger press/release; held button never repeats',t=>{
 const h=harness(t);h.aim(h.left,.312,.25);h.trigger(h.left,true);h.tick();assert.deepEqual(h.actions,[]);h.trigger(h.left,false);assert.deepEqual(h.actions,[['play',undefined]]);
 h.aim(h.right,.888,.25);h.trigger(h.right,true);h.trigger(h.right,false);assert.equal(h.actions.at(-1)[0],'exit');
});
test('scrub previews throughout drag and commits once on release',t=>{
 const h=harness(t);h.aim(h.right,.28,.65);h.trigger(h.right,true);h.aim(h.right,.72,.65);h.tick();assert.deepEqual(h.actions,[]);h.trigger(h.right,false);assert.equal(h.actions.length,1);assert.equal(h.actions[0][0],'seek');assert.ok(Math.abs(h.actions[0][1]-.75)<1e-6);
});
test('toggle, focus loss, tracking loss, disconnect and clip change cancel captured seeks',t=>{
 const h=harness(t);
 for(const interruption of ['toggle','focus','tracking','disconnect','media']){
  h.panel.reset();h.session.inputSources=[h.left,h.right];h.session.visibilityState='visible';h.right.gamepad.buttons[0].pressed=false;h.rays.set(h.right.targetRaySpace,identity());h.panel.toggle(h.right);h.tick();h.aim(h.right,.5,.65);h.trigger(h.right,true);
  if(interruption==='toggle')h.panel.toggle(h.left);
  if(interruption==='focus')h.session.visibilityState='hidden';
  if(interruption==='tracking')h.rays.delete(h.right.targetRaySpace);
  if(interruption==='disconnect')h.session.inputSources=[h.left];
  if(interruption==='media')h.state.mediaId++;
  h.tick();h.trigger(h.right,false);assert.deepEqual(h.actions,[],interruption);
 }
});
test('holding trigger on initial appearance requires release before selection',t=>{
 const h=harness(t);h.panel.reset();h.right.gamepad.buttons[0].pressed=true;h.panel.toggle(h.right);h.tick();h.aim(h.right,.312,.25);h.trigger(h.right,false);assert.deepEqual(h.actions,[]);
 h.trigger(h.right,true);h.trigger(h.right,false);assert.equal(h.actions.length,1);
});

test('panel draw restores panorama GPU bindings even if texture painting fails',t=>{
 const h=harness(t),g=h.gl;
 const parameters={CURRENT_PROGRAM:'panorama',ARRAY_BUFFER_BINDING:'quad',ACTIVE_TEXTURE:'TEXTURE1',UNPACK_FLIP_Y_WEBGL:true,UNPACK_PREMULTIPLY_ALPHA_WEBGL:true,TEXTURE_BINDING_2D:'video'};
 g.getParameter=name=>parameters[name];g.getVertexAttrib=(index,name)=>({VERTEX_ATTRIB_ARRAY_ENABLED:true,VERTEX_ATTRIB_ARRAY_BUFFER_BINDING:'quad',VERTEX_ATTRIB_ARRAY_SIZE:2,VERTEX_ATTRIB_ARRAY_TYPE:'FLOAT',VERTEX_ATTRIB_ARRAY_NORMALIZED:false,VERTEX_ATTRIB_ARRAY_STRIDE:0}[name]);g.getVertexAttribOffset=()=>0;g.isEnabled=()=>true;
 g.activeTexture=value=>parameters.ACTIVE_TEXTURE=value;g.bindTexture=(target,value)=>parameters.TEXTURE_BINDING_2D=value;g.bindBuffer=(target,value)=>parameters.ARRAY_BUFFER_BINDING=value;g.useProgram=value=>parameters.CURRENT_PROGRAM=value;g.pixelStorei=(name,value)=>parameters[name]=value;
 const original={...parameters};h.panel.draw({projectionMatrix:identity(),transform:{inverse:{matrix:identity()}}});assert.deepEqual(parameters,original);
 h.state.currentTime++;g.texImage2D=()=>{throw Error('GPU upload failed');};assert.throws(()=>h.panel.draw({projectionMatrix:identity(),transform:{inverse:{matrix:identity()}}}),/GPU upload failed/);assert.deepEqual(parameters,original);
});

test('mute is selected once per index-trigger click by either hand, but never when unavailable',t=>{
 const h=harness(t);
 for(const hand of [h.left,h.right]){
  h.aim(hand,.696,.25);h.trigger(hand,true);h.tick();assert.equal(h.actions.length,hand===h.left?0:1);h.trigger(hand,false);
 }
 assert.deepEqual(h.actions,[['mute',undefined],['mute',undefined]]);
 h.state.canMute=false;h.trigger(h.right,true);h.trigger(h.right,false);assert.equal(h.actions.length,2);
 assert.equal(panelTarget({u:.696,v:.25},{}),null);
});
test('mute label repaints immediately after browser state changes, without exposing audio styles',t=>{
 const h=harness(t),labels=[];h.ctx.fillText=text=>labels.push(text);
 const view={projectionMatrix:identity(),transform:{inverse:{matrix:identity()}}};h.panel.draw(view);
 assert.ok(labels.includes('Unmute'));assert.ok(!labels.some(x=>/stereo|ambisonic|spatial/i.test(x)));
 labels.length=0;h.state.muted=false;h.panel.draw(view);assert.ok(labels.includes('Mute'));assert.ok(!labels.includes('Unmute'));
 labels.length=0;h.state.canMute=false;h.panel.draw(view);assert.ok(labels.includes('Mute'));
});

test('trigger reveal does not toggle a visible panel and opening press cannot select',t=>{
 const h=harness(t);h.panel.reset();h.right.gamepad.buttons[0].pressed=true;h.panel.show(h.right);h.tick();h.aim(h.right,.312,.25);h.trigger(h.right,false);assert.deepEqual(h.actions,[]);
 h.panel.show(h.left);h.trigger(h.right,true);h.trigger(h.right,false);assert.deepEqual(h.actions,[['play',undefined]]);
});
function openPlaylist(h){
 h.aim(h.right,.78,.9);h.trigger(h.right,true);h.trigger(h.right,false);
 // The playlist window is taller, while retaining the same world-space center.
 return (u,v)=>{h.aim(h.right,u,.5+(v-.5)*.9/.375);h.trigger(h.right,true);h.trigger(h.right,false);};
}
test('playlist supports five sorts, direction, grid/list, paging and selection hides before action',t=>{
 const h=harness(t);h.state.playlist={items:Array.from({length:13},(_,i)=>({id:i,name:`clip ${i}`,thumbnail:null})),sort:'added',version:0};
 const click=openPlaylist(h);
 for(const [i,key] of ['added','name','size','dateTaken','fileCreated'].entries())click(.10+i*.186,.21);
 assert.deepEqual(h.actions.map(a=>a.slice(0,2)),['added','name','size','dateTaken','fileCreated'].map(key=>['playlist-sort',key]));
 click(.75,.11);assert.equal(h.actions.at(-1)[0],'playlist-direction');
 click(.4,.11); // grid, six per page
 click(.8,.94); // page two
 click(.15,.4);assert.deepEqual(h.actions.at(-1),['playlist-select',6]);
 let draws=0;h.gl.drawArrays=()=>draws++;h.panel.draw({});assert.equal(draws,0,'all VR controls hidden after selecting');
 h.rays.set(h.right.targetRaySpace,identity());h.panel.show(h.right);h.tick();const clickAgain=openPlaylist(h); // grid preference retained
 clickAgain(.4,.11); // list, five per page
 clickAgain(.8,.94);clickAgain(.1,.32);assert.deepEqual(h.actions.at(-1),['playlist-select',5]);
});
test('playlist remains open during playback and shows thumbnails, selected item and empty state',t=>{
 const h=harness(t);h.state.playlist={items:[{id:'a',name:'a.mp4',thumbnail:{width:320,height:180}}],selectedId:'a',version:1};h.state.playing=true;
 const click=openPlaylist(h);for(let i=0;i<300;i++)h.tick();
 const labels=[],images=[];h.ctx.fillText=text=>labels.push(text);h.ctx.drawImage=(...args)=>images.push(args);
 const view={projectionMatrix:identity(),transform:{inverse:{matrix:identity()}}};h.panel.draw(view);assert.ok(labels.includes('a.mp4'));assert.equal(images.length,1);
 h.state.playlist={items:[],version:2};h.panel.draw(view);assert.ok(labels.some(text=>text.includes('Add videos')));
 click(.1,.11);h.aim(h.right,.312,.25);h.trigger(h.right,true);h.trigger(h.right,false);assert.equal(h.actions.at(-1)[0],'play');
});
test('playlist hit rectangles stay within bounds, page indices clamp and missing metadata stays selectable',async()=>{
 const {playlistLayout,playlistTarget}=await import('../src/xr-panel.js');
 for(const mode of ['list','grid']){
  const layout=playlistLayout({items:Array.from({length:15},(_,id)=>({id}))},mode,999);
  assert.ok(layout.page<layout.pages);assert.ok(!layout.targets.some(t=>t.action==='page-next'));
  for(const r of layout.targets){assert.ok(r.x>=0&&r.y>=0&&r.x+r.w<=1&&r.y+r.h<=1);assert.equal(playlistTarget({u:r.x+r.w/2,v:r.y+r.h/2},layout),r.action);}
 }
 assert.equal(playlistLayout({},'list',-2).page,0);
});

test('large VR rows double height, halve thumbnail density and preserve ray targets and paging',async()=>{
 const {playlistLayout,playlistTarget}=await import('../src/xr-panel.js');
 const items=Array.from({length:11},(_,id)=>({id})),normal=playlistLayout({items}),large=playlistLayout({items,doubleHeightRows:true});
 const rows=l=>l.targets.filter(t=>t.item);
 assert.equal(rows(normal).length,5);assert.equal(rows(large).length,2);assert.equal(rows(large)[0].h,rows(normal)[0].h*2);
 assert.equal(large.pages,6);assert.equal(rows(playlistLayout({items,doubleHeightRows:true},'list',5))[0].item.id,10);
 for(const mode of ['list','grid']){
  const layout=playlistLayout({items,doubleHeightRows:true},mode,999);
  for(const r of layout.targets){assert.ok(r.x>=0&&r.y>=0&&r.x+r.w<=1&&r.y+r.h<=1);assert.equal(playlistTarget({u:r.x+r.w/2,v:r.y+r.h/2},layout),r.action);}
 }
 assert.deepEqual(playlistLayout({items,doubleHeightRows:true},'grid'),playlistLayout({items},'grid'));
});
test('wide VR previews use twice the previous large width without stretching and density repaints',t=>{
 const h=harness(t),images=[],labels=[];h.ctx.drawImage=(...args)=>images.push(args);h.ctx.fillText=text=>labels.push(text);
 h.state.playlist={items:Array.from({length:6},(_,id)=>({id,name:`clip ${id}`,thumbnail:{width:320,height:105}})),version:1};
 const click=openPlaylist(h),view={projectionMatrix:identity(),transform:{inverse:{matrix:identity()}}};
 h.panel.draw(view);const normal=images[0];assert.equal(images.length,5);
 images.length=0;h.state.playlist.doubleHeightRows=true;h.panel.draw(view);assert.equal(images.length,2);
 assert.equal(images[0][3],normal[3]*4);assert.equal(images[0][4],normal[4]*4);assert.equal(images[0][3]/images[0][4],320/105);
 click(.8,.94);h.panel.draw(view);assert.ok(labels.includes('Page 2 / 3'));
 click(.1,.33);assert.deepEqual(h.actions.at(-1),['playlist-select',2]);
});
test('VR density change cancels held item capture before a moved row can be selected',t=>{
 const h=harness(t);h.state.playlist={items:Array.from({length:10},(_,id)=>({id,name:`clip ${id}`})),version:1};
 openPlaylist(h);h.aim(h.right,.1,.5+(.32-.5)*.9/.375);h.trigger(h.right,true);
 h.state.playlist.doubleHeightRows=true;h.trigger(h.right,false);assert.deepEqual(h.actions,[]);
 h.trigger(h.right,true);h.trigger(h.right,false);assert.deepEqual(h.actions,[['playlist-select',0]]);
});


test('VR filename, size and plain date occupy separate bounded lines in normal, large and grid views',t=>{
 const h=harness(t),labels=[],images=[];h.ctx.fillText=(...args)=>labels.push(args);h.ctx.drawImage=(...args)=>images.push(args);
 h.state.playlist={items:[{id:'a',name:'A very long filename '.repeat(20),added:1,size:2*1048576,dateTaken:Date.UTC(2024,3,15,12),thumbnail:{width:320,height:180}}],version:1};
 const click=openPlaylist(h),view={projectionMatrix:identity(),transform:{inverse:{matrix:identity()}}};
 for(const mode of ['normal','large','grid']){
  if(mode==='large')h.state.playlist.doubleHeightRows=true;
  if(mode==='grid')click(.4,.11);
  labels.length=0;images.length=0;h.panel.draw(view);
  const title=labels.find(a=>a[0].startsWith('1. A very')),size=labels.find(a=>a[0]==='2.0 MiB'),date=labels.find(a=>a[0]==='2024-04-15 12:00:00');
  assert.ok(title&&size&&date,mode);assert.ok(title[0].endsWith('…'));
  assert.equal(title[1],size[1]);assert.equal(size[1],date[1]);assert.ok(title[2]<size[2]&&size[2]<date[2]);
  const right=(mode==='grid'?.04+.294:.96)*1024,bottom=(.28+(mode==='grid'?.27:mode==='large'?.21:.105))*768;
  for(const label of [title,size,date]){assert.ok(label[1]+label[3]<=right);assert.ok(label[2]<bottom);}
  assert.equal(images.length,1);assert.ok(Math.abs(images[0][3]/images[0][4]-320/180)<1e-10);
  if(mode==='grid')assert.ok(images[0][2]+images[0][4]<title[2]-20);
  else assert.ok(images[0][1]+images[0][3]<title[1]);
  assert.ok(!labels.some(a=>/Embedded|Firmware|codec|unstitched/.test(a[0])));
 }
 labels.length=0;h.state.playlist.items[0].dateTaken=null;h.state.playlist.version++;h.panel.draw(view);assert.ok(labels.some(a=>a[0]==='Date unavailable'));
});

function panelVisible(h){
 let draws=0;h.gl.drawArrays=()=>draws++;
 h.panel.draw({projectionMatrix:identity(),transform:{inverse:{matrix:identity()}}});return draws>0;
}
function withControls(h){
 let time=0;const controls=createXRControls({zoom(){},seek(){},togglePlayback(){},showPanel:source=>h.panel.show(source),togglePanel:source=>h.panel.toggle(source)});
 const tick=()=>{controls.update(h.session,time+=16);h.tick();};
 tick();return {controls,tick,press(source,down){source.gamepad.buttons[0].pressed=down;tick();}};
}
test('bumper opens, selects on-panel and dismisses away for either hand without held or duplicate polling reopens',t=>{
 const h=harness(t),input=withControls(h);
 for(const source of [h.left,h.right]){
  h.panel.reset();h.rays.set(source.targetRaySpace,identity());
  input.press(source,true);assert.equal(panelVisible(h),true);
  h.aim(source,.312,.25);input.press(source,false);assert.equal(h.actions.length,source===h.left?0:1,'opening press cannot select');
  input.press(source,true);input.press(source,false);assert.equal(h.actions.at(-1)[0],'play');
  h.aim(source,2,.5);input.press(source,true);assert.equal(panelVisible(h),false);
  input.tick();input.tick();assert.equal(panelVisible(h),false,'held dismissal must not reveal again');
  input.press(source,false);input.press(source,true);assert.equal(panelVisible(h),true,'fresh press reopens');
  input.press(source,false);
 }
 assert.equal(h.actions.length,2);
});
test('bumper on blank panel space or disabled controls does not dismiss',t=>{
 const h=harness(t),input=withControls(h);h.state.canPlay=false;
 for(const [u,v] of [[.5,.5],[.312,.25],[.02,.02]]){
  h.aim(h.right,u,v);input.press(h.right,true);input.press(h.right,false);
  assert.equal(panelVisible(h),true);assert.deepEqual(h.actions,[]);
 }
});
test('away bumper dismisses the taller playlist, but blank playlist surface remains interactive',t=>{
 const h=harness(t);h.state.playlist={items:[]};openPlaylist(h);const input=withControls(h);
 h.aim(h.left,.5,.5+(.8-.5)*.9/.375);input.press(h.left,true);input.press(h.left,false);
 assert.equal(panelVisible(h),true,'playlist bounds must use its taller surface');
 h.aim(h.left,2,.5);input.press(h.left,true);assert.equal(panelVisible(h),false);assert.deepEqual(h.actions,[]);
});
test('other-hand away press cannot dismiss an active scrub and tracking loss is not an away aim',t=>{
 const h=harness(t),input=withControls(h);
 h.aim(h.right,.28,.65);input.press(h.right,true);h.aim(h.left,2,.5);input.press(h.left,true);
 assert.equal(panelVisible(h),true);input.press(h.left,false);input.press(h.right,false);assert.equal(h.actions.at(-1)[0],'seek');
 h.rays.delete(h.left.targetRaySpace);input.press(h.left,true);assert.equal(panelVisible(h),true);
 h.aim(h.left,2,.5);input.tick();assert.equal(panelVisible(h),true,'tracking recovery while held must not dismiss');
 input.press(h.left,false);input.press(h.left,true);assert.equal(panelVisible(h),false);
});
test('focus loss, reconnect and reset do not revive controls from a held dismissal press',t=>{
 const h=harness(t),input=withControls(h);h.aim(h.right,2,.5);input.press(h.right,true);assert.equal(panelVisible(h),false);
 h.session.visibilityState='hidden';input.tick();h.session.visibilityState='visible';input.tick();assert.equal(panelVisible(h),false);
 h.session.inputSources=[];input.tick();h.session.inputSources=[h.left,h.right];input.tick();assert.equal(panelVisible(h),false);
 input.controls.reset();h.panel.reset();input.tick();assert.equal(panelVisible(h),false);
 input.press(h.right,false);input.press(h.right,true);assert.equal(panelVisible(h),true);
});

function playlistPaint(h){
 const labels=[];h.ctx.fillText=text=>labels.push(text);
 h.panel.draw({projectionMatrix:identity(),transform:{inverse:{matrix:identity()}}});
 if(labels.length)h.lastPlaylistLabels=labels;return h.lastPlaylistLabels||[];
}
test('VR playlist opens on playing clip, preserves layout anchors without drift, and reopens at playback',t=>{
 const h=harness(t);h.state.playlist={items:Array.from({length:40},(_,id)=>({id,name:`clip ${id}`})),selectedId:19,version:1};
 const click=openPlaylist(h);assert.ok(playlistPaint(h).includes('clip 19'));assert.ok(playlistPaint(h).includes('Page 4 / 8'));
 // List starts at clip 15. Grid must keep 15 visible, and repeated round trips
 // must return to 15 rather than progressively moving to 10, 5 and 0.
 for(let n=0;n<3;n++){
  click(.4,.11);let labels=playlistPaint(h);assert.ok(labels.includes('clip 15'));assert.ok(labels.includes('Page 3 / 7'));
  click(.4,.11);labels=playlistPaint(h);assert.ok(labels.includes('clip 15'));assert.ok(labels.includes('Page 4 / 8'));
 }
 click(.8,.94);assert.ok(playlistPaint(h).includes('clip 20'));
 h.state.playlist.version++;assert.ok(playlistPaint(h).includes('clip 20'),'thumbnail updates preserve browsing');
 click(.1,.11); // Back to transport, then reopen on currently playing clip.
 openPlaylist(h);assert.ok(playlistPaint(h).includes('clip 19'));
 h.panel.reset();h.rays.set(h.right.targetRaySpace,identity());h.panel.show(h.right);h.tick();
 h.state.playlist.selectedId=38;openPlaylist(h);assert.ok(playlistPaint(h).includes('clip 38'));
});
test('VR double-height/grid round trips, sorting and current playback changes stay correctly paginated',t=>{
 const h=harness(t);h.state.playlist={items:Array.from({length:31},(_,id)=>({id,name:`clip ${id}`})),selectedId:10,sort:'added',doubleHeightRows:true,version:1};
 const click=openPlaylist(h);assert.ok(playlistPaint(h).includes('Page 6 / 16'));
 for(let n=0;n<3;n++){
  click(.4,.11);assert.ok(playlistPaint(h).includes('clip 10'));assert.ok(playlistPaint(h).includes('Page 2 / 6'));
  click(.4,.11);assert.ok(playlistPaint(h).includes('clip 10'));assert.ok(playlistPaint(h).includes('Page 6 / 16'));
 }
 h.state.playlist.doubleHeightRows=false;h.tick();assert.ok(playlistPaint(h).includes('clip 10'));
 h.state.playlist.doubleHeightRows=true;h.tick();assert.ok(playlistPaint(h).includes('Page 6 / 16'));
 h.state.playlist.descending=true;h.state.playlist.items.reverse();h.tick();assert.ok(playlistPaint(h).includes('clip 10'));assert.ok(playlistPaint(h).includes('Page 11 / 16'));
 h.state.playlist.selectedId=0;h.tick();assert.ok(playlistPaint(h).includes('clip 0'));assert.ok(playlistPaint(h).includes('Page 16 / 16'));
 h.state.playlist={items:[],version:2};h.tick();assert.ok(playlistPaint(h).includes('Page 1 / 1'));
 h.state.playlist={items:Array.from({length:14},(_,id)=>({id:`new:${id}`,name:`new clip ${id}`})),selectedId:'new:13',version:3};h.tick();assert.ok(playlistPaint(h).includes('new clip 13'));
});
test('VR reorder, playback changes and replacement queues cancel held item selection',t=>{
 for(const change of ['reorder','playback','replace']){
  const h=harness(t);h.state.playlist={items:Array.from({length:15},(_,id)=>({id,name:'duplicate.mp4'})),selectedId:0,version:1};
  openPlaylist(h);h.aim(h.right,.1,.5+(.32-.5)*.9/.375);h.trigger(h.right,true);
  if(change==='reorder')h.state.playlist.items.reverse();
  if(change==='playback')h.state.playlist.selectedId=14;
  if(change==='replace')h.state.playlist.items=Array.from({length:15},(_,id)=>({id:`new:${id}`,name:'duplicate.mp4'}));
  h.trigger(h.right,false);assert.deepEqual(h.actions,[],change);
  h.trigger(h.right,true);h.trigger(h.right,false);assert.equal(h.actions.length,1,change);
 }
});

const rounded=value=>JSON.parse(JSON.stringify(value,(_,item)=>typeof item==='number'?Math.round(item*1e8)/1e8:item));
const captionView={projectionMatrix:identity(),transform:{inverse:{matrix:identity()}}};
function currentCaption(h){
 const labels=[];h.captionCtx.fillText=text=>labels.push(text);h.panel.draw(captionView);return labels;
}
test('VR caption refreshes current metadata asynchronously without moving controls or reuploading each eye/frame',t=>{
 const h=harness(t),uploads=[],uniforms=[],buttons=[];
 h.gl.texImage2D=(...args)=>uploads.push(args.at(-1));h.gl.getUniformLocation=(_,name)=>name;
 h.gl.uniform3fv=(name,value)=>uniforms.push([name,Array.from(value)]);h.gl.uniform2f=(name,...value)=>uniforms.push([name,value]);
 h.ctx.fillRect=(...args)=>buttons.push(args);
 h.state.playlist={items:[{id:'a',name:'a.360',metadataDone:false},{id:'b',name:'b.360',metadataDone:false}],selectedId:'a'};
 assert.deepEqual(currentCaption(h),['a.360','Reading file date…']);
 assert.deepEqual(uploads.map(c=>[c.width,c.height]),[[1024,320],[1024,96]]);
 assert.ok(buttons.some(r=>JSON.stringify(r)===JSON.stringify([0,0,1024,320])));
 assert.deepEqual(rounded(uniforms.filter(x=>x[0]==='extent')),[['extent',[.6,.1875]],['extent',[.6,.05625]]]);
 const centers=uniforms.filter(x=>x[0]==='center');assert.deepEqual(centers[0][1],[0,0,-1.6]);assert.deepEqual(rounded(centers[1][1]),[0,.25575,-1.6]);
 h.panel.draw(captionView);h.state.currentTime++;h.panel.draw(captionView);
 assert.equal(uploads.filter(c=>c===h.canvases[1]).length,1,'stereo/time update reuse caption texture');
 h.state.playlist.items[0].dateTaken=Date.UTC(2024,3,15,12);h.state.playlist.items[0].metadataDone=true;
 assert.deepEqual(currentCaption(h),['a.360','File date: 2024-04-15 12:00:00 · timezone unverified']);
 h.state.playlist.selectedId='b';assert.deepEqual(currentCaption(h),['b.360','Reading file date…']);
 h.state.playlist.items[0].dateTaken=Date.UTC(2023,0,1);assert.deepEqual(currentCaption(h),[],'late old-clip metadata cannot replace caption');
 h.state.playlist.items[1].metadataDone=true;assert.deepEqual(currentCaption(h),['b.360','Date unavailable']);
 h.aim(h.right,.312,.25);h.trigger(h.right,true);h.trigger(h.right,false);assert.equal(h.actions.at(-1)[0],'play','original ray target unchanged');
});

test('caption follows playlist top but does not enlarge the clickable surface',t=>{
 const h=harness(t),centers=[];h.state.playlist={items:[{id:1,name:'clip.360',metadataDone:true}],selectedId:1};
 h.gl.getUniformLocation=(_,name)=>name;h.gl.uniform3fv=(name,value)=>{if(name==='center')centers.push(Array.from(value));};
 const click=openPlaylist(h);assert.deepEqual(currentCaption(h),['clip.360','Date unavailable']);
 assert.deepEqual(rounded(centers),[ [0,0,-1.6], [0,.51825,-1.6] ]);
 click(.1,.11);centers.length=0;h.panel.draw(captionView);assert.deepEqual(rounded(centers),[ [0,0,-1.6], [0,.25575,-1.6] ]);
 h.aim(h.right,.3,-.18);h.trigger(h.right,true);assert.equal(panelVisible(h),false,'caption remains non-interactive and outside the original panel');
});

test('caption disappears for demo, auto-hide, focus loss, reset, selection and disposal',t=>{
 for(const stop of ['demo','timer','focus','reset','selection','dispose']){
  const h=harness(t);h.state.playlist={items:[{id:1,name:'clip.360'}],selectedId:1};currentCaption(h);
  const draws=[];h.gl.drawArrays=()=>draws.push(1);
  if(stop==='demo')h.state.playlist={items:[]};
  if(stop==='timer'){h.state.playing=true;h.aim(h.right,2,.5);h.aim(h.left,2,.5);for(let i=0;i<150;i++)h.tick();}
  if(stop==='focus'){h.session.visibilityState='hidden';h.tick();}
  if(stop==='reset')h.panel.reset();
  if(stop==='selection'){const click=openPlaylist(h);click(.1,.32);}
  if(stop==='dispose'){
   const deleted=[];h.gl.deleteTexture=t=>deleted.push(t);h.panel.dispose();h.panel.dispose();assert.equal(deleted.length,2);assert.equal(h.canvases[1].width,0);
   h.panel.show(h.right);h.panel.toggle(h.right);h.tick();
  }
  h.panel.draw(captionView);assert.equal(draws.length,stop==='demo'?1:0,stop);
 }
});

test('transparent caption preserves GL blend/unpack state on draw, upload failure and draw failure',t=>{
 const h=harness(t),g=h.gl;h.state.playlist={items:[{id:1,name:'clip.360'}],selectedId:1};
 const parameters={CURRENT_PROGRAM:'old',ARRAY_BUFFER_BINDING:'quad',ACTIVE_TEXTURE:'TEXTURE1',TEXTURE_BINDING_2D:'video',UNPACK_FLIP_Y_WEBGL:true,UNPACK_PREMULTIPLY_ALPHA_WEBGL:true,BLEND_SRC_RGB:2,BLEND_DST_RGB:3,BLEND_SRC_ALPHA:4,BLEND_DST_ALPHA:5,BLEND_EQUATION_RGB:6,BLEND_EQUATION_ALPHA:7};
 const enabled={BLEND:false,DEPTH_TEST:true};g.getParameter=name=>parameters[name];g.isEnabled=name=>enabled[name];
 g.enable=name=>enabled[name]=true;g.disable=name=>enabled[name]=false;
 g.activeTexture=value=>parameters.ACTIVE_TEXTURE=value;g.bindTexture=(_,value)=>parameters.TEXTURE_BINDING_2D=value;g.bindBuffer=(_,value)=>parameters.ARRAY_BUFFER_BINDING=value;g.useProgram=value=>parameters.CURRENT_PROGRAM=value;g.pixelStorei=(name,value)=>parameters[name]=value;
 g.blendFuncSeparate=(...values)=>['BLEND_SRC_RGB','BLEND_DST_RGB','BLEND_SRC_ALPHA','BLEND_DST_ALPHA'].forEach((key,i)=>parameters[key]=values[i]);
 g.blendEquationSeparate=(rgb,alpha)=>{parameters.BLEND_EQUATION_RGB=rgb;parameters.BLEND_EQUATION_ALPHA=alpha;};
 const original={...parameters};
 for(const failure of [null,'upload','draw']){
  h.state.playlist.items[0].name=String(failure);
  g.texImage2D=(...args)=>{if(failure==='upload'&&args.at(-1)===h.canvases[1])throw Error('caption upload');};
  g.drawArrays=()=>{if(enabled.BLEND){assert.equal(parameters.BLEND_SRC_RGB,g.SRC_ALPHA);assert.equal(parameters.BLEND_DST_RGB,g.ONE_MINUS_SRC_ALPHA);if(failure==='draw')throw Error('caption draw');}};
  if(failure)assert.throws(()=>h.panel.draw(captionView),new RegExp('caption '+failure));else h.panel.draw(captionView);
  assert.deepEqual(parameters,original);assert.deepEqual(enabled,{BLEND:false,DEPTH_TEST:true});
 }
});

test('panel and caption are not drawn mirrored from behind, and browsing does not repaint for playback progress',t=>{
 const h=harness(t);let draws=0,uploads=0;
 h.gl.drawArrays=()=>draws++;h.gl.texImage2D=()=>uploads++;
 const identity=[1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1];
 const front={projectionMatrix:identity,transform:{matrix:identity,inverse:{matrix:identity}}};
 h.panel.draw(front);assert.equal(draws,1);
 const behind=[...identity];behind[14]=-3.2; // eye behind the panel plane at z=-1.6
 h.panel.draw({projectionMatrix:identity,transform:{matrix:behind,inverse:{matrix:identity}}});
 assert.equal(draws,1,'no mirrored panel from behind');
 // Transport progress still repaints.
 const transportUploads=uploads;h.state.currentTime+=1;h.panel.draw(front);
 assert.ok(uploads>transportUploads);
 // The playlist window shows no progress bar or clock, so advancing
 // playback must not re-upload its 1024x768 texture every frame.
 h.state.playlist={items:[{id:1,name:'clip',thumbnail:null}],selectedId:1,version:0};
 openPlaylist(h);h.panel.draw(front);const browsingUploads=uploads;
 for(let i=0;i<10;i++){h.state.currentTime+=.1;h.panel.draw(front);}
 assert.equal(uploads,browsingUploads);
});

test('VR panel accumulates two seconds of active playback across repeated buffering',t=>{
 const h=harness(t);h.state.playing=true;
 // Each tick is 16 ms. Buffer every other tick to simulate a slow decoder.
 for(let i=0;i<124;i++){
  h.state.advancing=true;h.tick();
  h.state.advancing=false;h.tick();
 }
 assert.equal(panelVisible(h),true,'buffering time does not count');
 h.state.advancing=true;h.tick();
 assert.equal(panelVisible(h),false,'buffering does not restart the timer');
});

test('pausing gives the VR panel a fresh two seconds after playback resumes',t=>{
 const h=harness(t);h.state.playing=h.state.advancing=true;
 for(let i=0;i<124;i++)h.tick();
 h.state.playing=h.state.advancing=false;h.tick();
 h.state.playing=h.state.advancing=true;
 for(let i=0;i<124;i++)h.tick();
 assert.equal(panelVisible(h),true);
 h.tick();assert.equal(panelVisible(h),false);
});

test('pending reveal clears when getPose returns null without wedging other hand or popping up later',t=>{
 const h=harness(t);h.panel.reset();h.rays.delete(h.right.targetRaySpace);
 h.panel.show(h.right);h.tick();assert.equal(panelVisible(h),false);
 // Regaining tracking later must not trigger a delayed phantom popup.
 h.rays.set(h.right.targetRaySpace,identity());h.tick();assert.equal(panelVisible(h),false);
 // An untracked reveal attempt must not wedge pending or block the other hand.
 h.rays.delete(h.right.targetRaySpace);h.panel.show(h.right);h.tick();
 h.panel.show(h.left);h.tick();assert.equal(panelVisible(h),true);
});

test('non-finite duration formats as --:-- and non-finite time/duration keep progress finite',t=>{
 const h=harness(t),labels=[],rects=[],arcs=[];
 h.ctx.fillText=text=>labels.push(text);
 h.ctx.fillRect=(...args)=>rects.push(args);
 h.ctx.arc=(...args)=>arcs.push(args);
 const view={projectionMatrix:identity(),transform:{inverse:{matrix:identity()}}};
 for(const [duration,currentTime,expected] of [[Infinity,25,'0:25 / --:--'],[NaN,NaN,'0:00 / --:--'],[100,NaN,'0:00 / 1:40'],[0,0,'0:00 / 0:00']]){
  labels.length=0;rects.length=0;arcs.length=0;
  h.state.duration=duration;h.state.currentTime=currentTime;h.panel.draw(view);
  assert.ok(labels.includes(expected),`${duration}/${currentTime}: ${labels}`);
  for(const r of rects)assert.ok(r.every(Number.isFinite),`finite fillRect for ${duration}/${currentTime}`);
  for(const a of arcs)assert.ok(a.every(Number.isFinite),`finite arc for ${duration}/${currentTime}`);
 }
});
