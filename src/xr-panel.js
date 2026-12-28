// World-anchored, stereo WebXR transport. All positions are in reference-space
// metres, independent of panorama zoom/drag. No DOM overlay support is required.
import {playlistDate, playlistSize} from './playlist-model.js';
import {CAPTION_WIDTH,CAPTION_HEIGHT,CAPTION_WORLD_HEIGHT,xrClipCaption,paintClipCaption,clipCaptionCenter} from './xr-clip-caption.js';
import {createPlaylistPagination, playlistPage} from './playlist-pagination.js';
const WIDTH=1.2, HEIGHT=.375;
// Shared layout keeps rendered buttons and ray targets in lockstep.
const BUTTONS=['previous','play','next','mute','exit'].map((action,i)=>({action,left:.04+i*.192,width:.16}));
const enabled=(action,state)=>action==='exit'||!!state[{previous:'canPrevious',play:'canPlay',next:'canNext',mute:'canMute'}[action]];
const clamp=x=>Math.max(0,Math.min(1,x));
const dot=(a,b)=>a.reduce((n,v,i)=>n+v*b[i],0);
const sub=(a,b)=>a.map((v,i)=>v-b[i]);
const norm=a=>{const n=Math.hypot(...a);return n>1e-8?a.map(v=>v/n):[0,0,1];};
const cross=(a,b)=>[a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]];
export function placePanel(ray,viewer){
 const center=[ray[12]-ray[8]*1.6,ray[13]-ray[9]*1.6,ray[14]-ray[10]*1.6];
 const normal=norm(sub(viewer.slice(12,15),center));
 // World up says nothing about a panel within about 20 degrees of straight below or
 // above. Keep its text upright for the viewer: level with their right side, or with
 // the top of their head if they lie on that side and it points at the panel too.
 let upright=[0,1,0];
 if(Math.abs(normal[1])>.94){
  const side=viewer.slice(0,3);
  upright=Math.abs(dot(side,normal))<.9?cross(normal,side):viewer.slice(4,7);
 }
 const right=norm(cross(upright,normal));
 const up=cross(normal,right);
 return {center,normal,right,up};
}
export function panelHit(panel,ray){
 if(!panel||!ray)return null;
 const origin=Array.from(ray.slice(12,15)),direction=[-ray[8],-ray[9],-ray[10]],denom=dot(direction,panel.normal);
 if(denom>=-1e-6)return null;
 const distance=dot(sub(panel.center,origin),panel.normal)/denom;
 if(distance<0)return null;
 const offset=sub(origin.map((v,i)=>v+direction[i]*distance),panel.center);
 const u=.5+dot(offset,panel.right)/(panel.width||WIDTH),v=.5-dot(offset,panel.up)/(panel.height||HEIGHT);
 return u>=0&&u<=1&&v>=0&&v<=1?{u,v}:null;
}
export function panelTarget(hit,state={}){
 if(!hit)return null;
 const {u,v}=hit;
 if(v>=.82&&v<=.98&&u>=.60&&u<=.96)return 'playlist';
 if(v>=.53&&v<=.78&&u>=.06&&u<=.94)return state.canSeek?'seek':null;
 if(v<.12||v>.43)return null;
 for(const {action,left,width} of BUTTONS)if(u>=left&&u<=left+width)return enabled(action,state)?action:null;
 return null;
}
// Normalized rectangles are shared by rendering and ray selection.
const playlistCount=(playlist,mode)=>mode==='grid'?6:playlist?.doubleHeightRows?2:5;
export function playlistLayout(playlist={},mode='list',requestedPage=0){
 const items=playlist?.items||[],rowScale=mode==='list'&&playlist.doubleHeightRows?2:1;
 const {count,pages,page,start}=playlistPage(items.length,playlistCount(playlist,mode),requestedPage);
 const targets=[
  {action:'back',label:'Back',x:.04,y:.08,w:.21,h:.075},
  {action:'view',label:mode==='list'?'Grid view':'List view',x:.28,y:.08,w:.27,h:.075},
  {action:'direction',label:playlist?.descending?'Descending ↓':'Ascending ↑',x:.58,y:.08,w:.38,h:.075}
 ];
 const sorts=[['added','Added #'],['name','Filename'],['size','File size'],['dateTaken','File date'],['fileCreated','File created']];
 sorts.forEach(([key,label],i)=>targets.push({action:`sort:${key}`,label:(playlist?.sort===key?'• ':'')+label,x:.04+i*.186,y:.18,w:.177,h:.07}));
 items.slice(start,start+count).forEach((item,i)=>targets.push({action:`item:${item.id}`,item,x:mode==='grid'?.04+(i%3)*.313:.04,y:mode==='grid'?.28+Math.floor(i/3)*.29:.28+i*.12*rowScale,w:mode==='grid'?.294:.92,h:mode==='grid'?.27:.105*rowScale}));
 if(page>0)targets.push({action:'page-prev',label:'Previous page',x:.04,y:.9,w:.29,h:.075});
 if(page+1<pages)targets.push({action:'page-next',label:'Next page',x:.67,y:.9,w:.29,h:.075});
 return {targets,page,pages};
}
export function playlistTarget(hit,layout){
 if(!hit)return null;
 return layout.targets.find(({x,y,w,h})=>hit.u>=x&&hit.u<=x+w&&hit.v>=y&&hit.v<=y+h)?.action||null;
}
export function createPanelTimer(){
 let elapsed=0,last=null;
 return {reset(){elapsed=0;last=null;},update(time,advancing,restart=false){
  const dt=last===null?0:Math.max(0,Math.min(250,time-last));last=time;
  // Buffering freezes the countdown. A pause or interaction starts it over.
  if(restart)elapsed=0;else if(advancing)elapsed+=dt;
  return elapsed>=2000;
 }};
}
export function createXRPanel(gl,{getState=()=>({}),onAction=()=>{}}={}){
 let browsing=false,viewMode='list',page=0,lastLayout='';
 const pagination=createPlaylistPagination();
 let panel=null,pending=null,visible=false,capture=null,preview=null,lastPaint='',hover=null,mediaId,disposed=false,lastCaption='';
 const buttons=new Map(),timer=createPanelTimer();
 const canvas=document.createElement('canvas');canvas.width=1024;canvas.height=320;
 const ctx=canvas.getContext('2d');
 const captionCanvas=document.createElement('canvas');captionCanvas.width=CAPTION_WIDTH;captionCanvas.height=CAPTION_HEIGHT;
 const captionCtx=captionCanvas.getContext('2d');
 const shader=(type,source)=>{const s=gl.createShader(type);gl.shaderSource(s,source);gl.compileShader(s);if(!gl.getShaderParameter(s,gl.COMPILE_STATUS))throw Error(gl.getShaderInfoLog(s));return s;};
 const program=gl.createProgram();
 const vs=shader(gl.VERTEX_SHADER,'attribute vec2 p; uniform mat4 projection,view; uniform vec3 center,right,up; uniform vec2 extent; varying vec2 uv; void main(){uv=vec2(p.x*.5+.5,.5-p.y*.5);gl_Position=projection*view*vec4(center+right*p.x*extent.x+up*p.y*extent.y,1.);}');
 const fs=shader(gl.FRAGMENT_SHADER,'precision mediump float;uniform sampler2D panel;varying vec2 uv;void main(){gl_FragColor=texture2D(panel,uv);}');
 gl.attachShader(program,vs);gl.attachShader(program,fs);gl.linkProgram(program);gl.deleteShader(vs);gl.deleteShader(fs);
 if(!gl.getProgramParameter(program,gl.LINK_STATUS))throw Error(gl.getProgramInfoLog(program));
 const attribute=gl.getAttribLocation(program,'p'),loc=n=>gl.getUniformLocation(program,n);
 const buffer=gl.createBuffer(),texture=gl.createTexture(),captionTexture=gl.createTexture();
 // Do not disturb the panorama's buffer binding during lazy initialization.
 const oldBuffer=gl.getParameter(gl.ARRAY_BUFFER_BINDING);gl.bindBuffer(gl.ARRAY_BUFFER,buffer);gl.bufferData(gl.ARRAY_BUFFER,new Float32Array([-1,-1,1,-1,-1,1,-1,1,1,-1,1,1]),gl.STATIC_DRAW);gl.bindBuffer(gl.ARRAY_BUFFER,oldBuffer);
 function getPose(frame,space,referenceSpace){try{return space?frame.getPose(space,referenceSpace):null;}catch{return null;}}
 function reset(){browsing=false;panel=null;pending=null;visible=false;capture=null;preview=null;hover=null;buttons.clear();timer.reset();lastPaint='';lastLayout='';lastCaption='';}
 function act(action,value){onAction(action,value);timer.reset();}
 function activate(action,state){
  if(action==='playlist'){browsing=true;pagination.open(state.playlist,playlistCount(state.playlist,viewMode));layout(state);panel.height=.9;lastPaint='';timer.reset();return;}
  if(action==='back'){browsing=false;panel.height=HEIGHT;lastPaint='';timer.reset();return;}
  if(action==='view'){viewMode=viewMode==='list'?'grid':'list';layout(state);lastPaint='';return;}
  if(action==='page-prev'||action==='page-next'){pagination.move(action==='page-next'?1:-1,state.playlist||{},playlistCount(state.playlist,viewMode));layout(state);lastPaint='';return;}
  if(action.startsWith('sort:')){act('playlist-sort',action.slice(5));return;}
  if(action==='direction'){act('playlist-direction');return;}
  if(action.startsWith('item:')){const item=state.playlist?.items?.find(item=>String(item.id)===action.slice(5));if(item){reset();act('playlist-select',item.id);}return;}
  act(action);
 }
 function layout(state){
  page=pagination.sync(state.playlist,playlistCount(state.playlist,viewMode)).page;
  const result=playlistLayout(state.playlist,viewMode,page);
  const key=JSON.stringify([viewMode,!!state.playlist?.doubleHeightRows,page,result.targets.map(target=>target.action)]);
  // Never complete a held selection against a replacement/reordered page.
  if(key!==lastLayout){capture=null;lastLayout=key;}
  return result;}
 function paintPlaylist(state){
  const {targets,pages}=layout(state),playlist=state.playlist||{};
  ctx.fillStyle='#11232c';ctx.fillRect(0,0,1024,768);
  const text=(label,x,y,size=26,maxWidth)=>{ctx.font=`${size}px sans-serif`;ctx.fillStyle='#eef8fa';ctx.textAlign='left';if(maxWidth===undefined)ctx.fillText(label,x,y);else ctx.fillText(label,x,y,maxWidth);};
  text(`Playlist · ${playlist.items?.length||0} videos`,34,42,30);
  for(const target of targets){
   const {action,x,y,w,h,item}=target,px=x*1024,py=y*768,pw=w*1024,ph=h*768;
   ctx.fillStyle=hover?.target===action?'#3f7284':item&&item.id===playlist.selectedId?'#305c62':'#263f4a';ctx.fillRect(px,py,pw,ph);
   if(item){
    const rowScale=playlist.doubleHeightRows?2:1,tw=viewMode==='grid'?pw-16:108*rowScale*rowScale,th=viewMode==='grid'?ph-88:ph-12;
    ctx.fillStyle='#142d37';ctx.fillRect(px+8,py+6,tw,th);
    if(item.thumbnail)try{
     const scale=Math.min(tw/item.thumbnail.width,th/item.thumbnail.height),iw=item.thumbnail.width*scale,ih=item.thumbnail.height*scale;
     ctx.drawImage(item.thumbnail,px+8+(tw-iw)/2,py+6+(th-ih)/2,iw,ih);
    }catch{/* A pending thumbnail keeps its placeholder. */}
    if(!item.thumbnail)text('▶',px+tw/2,py+th/2+12,28);
    const tx=viewMode==='grid'?px+10:px+tw+20,available=px+pw-tx-12;
    const ty=viewMode==='grid'?py+ph-59:py+ph/2-(rowScale===2?22:18),gap=viewMode==='list'&&rowScale===2?28:22;
    const max=Math.floor(available/14),name=`${item.added?item.added+'. ':''}${String(item.name||'Untitled')}`;
    text(name.length>max?name.slice(0,max-1)+'…':name,tx,ty,24,available);
    text(playlistSize(item.size),tx,ty+gap,18,available);
    text(playlistDate(item.dateTaken),tx,ty+gap*2,18,available);
   }else{text(target.label,px+12,py+ph/2+9,23);}
  }
  if(!playlist.items?.length)text('Add videos to your playlist to browse them here.',80,370,28);
  if(playlist.sort==='fileCreated')text('File creation dates unavailable in this browser; keeping added order.',40,681,21);
  else text('Dates shown as stored; timezone unverified. Unknown dates last.',40,681,21);
  text(`Page ${page+1} / ${pages}`,420,736,22);
 }

 function paint(state){
 if(browsing)layout(state);
 const known=Number.isFinite(state.duration);
 const progress=preview??(known&&state.duration>0&&Number.isFinite(state.currentTime)?clamp(state.currentTime/state.duration):0);
 const key=JSON.stringify([browsing,viewMode,page,state.playlist?.version,state.playlist?.doubleHeightRows,state.playlist?.sort,state.playlist?.descending,state.playlist?.selectedId,state.playlist?.items?.map(item=>[item.id,item.name,!!item.thumbnail]),state.playing,state.canPlay,state.canSeek,state.canPrevious,state.canNext,state.canMute,state.muted,browsing?0:Number.isFinite(state.currentTime)?Math.floor(state.currentTime):0,browsing?0:known?Math.floor(state.duration):null,browsing?0:progress,hover]);
 if(key===lastPaint)return;lastPaint=key;
 canvas.height=browsing?768:320;
 if(browsing){paintPlaylist(state);}else{
 ctx.fillStyle='#11232c';ctx.fillRect(0,0,1024,320);
 for(const {action,left,width} of BUTTONS){
  ctx.fillStyle=hover?.target===action?'#3f7284':'#263f4a';ctx.fillRect(left*1024,.12*320,width*1024,.31*320);
  ctx.fillStyle=enabled(action,state)?'#ffffff':'#77858b';ctx.font='bold 29px sans-serif';ctx.textAlign='center';ctx.fillText({previous:'Previous',play:state.playing?'Pause':'Play',next:'Next',mute:state.muted?'Unmute':'Mute',exit:'Exit VR'}[action],(left+width/2)*1024,.31*320);
 }
 ctx.fillStyle='#52646a';ctx.fillRect(.06*1024,.64*320,.88*1024,12);ctx.fillStyle=state.canSeek?'#9ce2dc':'#77858b';ctx.fillRect(.06*1024,.64*320,.88*1024*progress,12);
 ctx.beginPath();ctx.arc((.06+.88*progress)*1024,.64*320+6,12,0,Math.PI*2);ctx.fill();
 const format=n=>{n=Number.isFinite(n)?Math.max(0,Math.floor(n)):0;return `${Math.floor(n/60)}:${String(n%60).padStart(2,'0')}`;};
 ctx.font='24px sans-serif';ctx.fillStyle='#d6e6eb';ctx.textAlign='left';ctx.fillText(`${format(preview===null?state.currentTime:progress*state.duration)} / ${known?format(state.duration):'--:--'}`,62,282);ctx.fillStyle='#263f4a';ctx.fillRect(.60*1024,.82*320,.36*1024,.16*320);ctx.fillStyle='#fff';ctx.textAlign='center';ctx.fillText('Playlist',.78*1024,300);
 }
 if(hover){ctx.strokeStyle='#fff';ctx.lineWidth=3;ctx.beginPath();ctx.arc(hover.u*1024,hover.v*canvas.height,10,0,Math.PI*2);ctx.stroke();}
 gl.bindTexture(gl.TEXTURE_2D,texture);gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL,false);gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,gl.RGBA,gl.UNSIGNED_BYTE,canvas);
 for(const name of [gl.TEXTURE_MIN_FILTER,gl.TEXTURE_MAG_FILTER])gl.texParameteri(gl.TEXTURE_2D,name,gl.LINEAR);
 for(const name of [gl.TEXTURE_WRAP_S,gl.TEXTURE_WRAP_T])gl.texParameteri(gl.TEXTURE_2D,name,gl.CLAMP_TO_EDGE);
 }
 return {reset,show(source){if(!disposed&&!visible&&!pending){pending=source;buttons.clear();timer.reset();}},toggle(source){if(disposed)return;if(visible||pending){reset();}else{pending=source;timer.reset();}},
 update(session,time,frame,referenceSpace,viewer){
  if(disposed)return;
  if(session.visibilityState&&session.visibilityState!=='visible'){reset();return;}
  const sources=Array.from(session.inputSources||[]).filter(s=>['left','right'].includes(s.handedness)&&s.targetRaySpace&&!s.hand&&s.gamepad?.mapping==='xr-standard'&&s.gamepad.connected!==false);
  if(pending){const source=pending;pending=null;const pose=sources.includes(source)&&getPose(frame,source.targetRaySpace,referenceSpace);if(pose&&viewer){panel=placePanel(pose.transform.matrix,viewer);visible=true;timer.reset();}}
  if(!visible)return;
  const state=getState();hover=null;
  if(browsing)layout(state);
  if(state.mediaId!==mediaId){capture=null;preview=null;mediaId=state.mediaId;timer.reset();}
  if(capture&&!sources.includes(capture.source)){capture=null;preview=null;}
  for(const s of [...buttons.keys()])if(!sources.includes(s))buttons.delete(s);
  for(const source of sources){
   const down=!!source.gamepad.buttons?.[0]?.pressed,previous=buttons.has(source)?buttons.get(source):down;buttons.set(source,down);
   const pose=getPose(frame,source.targetRaySpace,referenceSpace);
   if(!pose&&capture?.source===source){capture=null;preview=null;}
   const hit=panelHit(panel,pose?.transform.matrix),target=browsing?playlistTarget(hit,layout(state)):panelTarget(hit,state);
   // Only a fresh, tracked press away from the entire surface dismisses.
   // Opening/held presses are seeded above; blank and disabled targets stay open.
   if(down&&!previous&&pose&&!hit&&!capture){reset();return;}
   if(hit&&(!hover||(!capture&&target&&!hover.target)||capture?.source===source))hover={...hit,target};
   if(down&&!previous&&target&&!capture){capture={source,target};if(target==='seek')preview=clamp((hit.u-.06)/.88);timer.reset();}
   if(capture?.source===source){
    if(capture.target==='seek'&&hit)preview=clamp((hit.u-.06)/.88);
    if(!down){const selected=capture.target;capture=null;if(selected==='seek'){if(state.canSeek&&preview!==null)act('seek',preview);preview=null;}else if(target===selected)activate(selected,state);
     if(!visible)return;}
   }
  }
  if(timer.update(time,state.advancing??state.playing,!!capture||browsing||!state.playing)){reset();}
 },
 draw(view){
  if(disposed||!visible||!panel)return;
  // From behind, the quad would show mirrored text that ray selection already
  // refuses; hide panel and caption like the flat screen hides its back.
  const eye=view.transform?.position?[view.transform.position.x,view.transform.position.y,view.transform.position.z]:view.transform?.matrix?.slice(12,15);
  if(eye&&dot(panel.normal,sub(eye,panel.center))<=0)return;
  const state=getState(),caption=xrClipCaption(state.playlist);
  const old={program:gl.getParameter(gl.CURRENT_PROGRAM),buffer:gl.getParameter(gl.ARRAY_BUFFER_BINDING),active:gl.getParameter(gl.ACTIVE_TEXTURE),flip:gl.getParameter(gl.UNPACK_FLIP_Y_WEBGL),premultiply:gl.getParameter(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL),blendSrcRGB:gl.getParameter(gl.BLEND_SRC_RGB),blendDstRGB:gl.getParameter(gl.BLEND_DST_RGB),blendSrcAlpha:gl.getParameter(gl.BLEND_SRC_ALPHA),blendDstAlpha:gl.getParameter(gl.BLEND_DST_ALPHA),blendEquationRGB:gl.getParameter(gl.BLEND_EQUATION_RGB),blendEquationAlpha:gl.getParameter(gl.BLEND_EQUATION_ALPHA),depth:gl.isEnabled(gl.DEPTH_TEST),blend:gl.isEnabled(gl.BLEND),enabled:gl.getVertexAttrib(attribute,gl.VERTEX_ATTRIB_ARRAY_ENABLED),attribBuffer:gl.getVertexAttrib(attribute,gl.VERTEX_ATTRIB_ARRAY_BUFFER_BINDING),size:gl.getVertexAttrib(attribute,gl.VERTEX_ATTRIB_ARRAY_SIZE),type:gl.getVertexAttrib(attribute,gl.VERTEX_ATTRIB_ARRAY_TYPE),normalized:gl.getVertexAttrib(attribute,gl.VERTEX_ATTRIB_ARRAY_NORMALIZED),stride:gl.getVertexAttrib(attribute,gl.VERTEX_ATTRIB_ARRAY_STRIDE),offset:gl.getVertexAttribOffset(attribute,gl.VERTEX_ATTRIB_ARRAY_POINTER)};
  gl.activeTexture(gl.TEXTURE0);const oldTexture=gl.getParameter(gl.TEXTURE_BINDING_2D);
  try{paint(state);gl.useProgram(program);gl.disable(gl.DEPTH_TEST);gl.disable(gl.BLEND);gl.bindBuffer(gl.ARRAY_BUFFER,buffer);gl.enableVertexAttribArray(attribute);gl.vertexAttribPointer(attribute,2,gl.FLOAT,false,0,0);gl.bindTexture(gl.TEXTURE_2D,texture);gl.uniform1i(loc('panel'),0);
  gl.uniform2f(loc('extent'),WIDTH/2,(panel.height||HEIGHT)/2);gl.uniformMatrix4fv(loc('projection'),false,view.projectionMatrix);gl.uniformMatrix4fv(loc('view'),false,view.transform.inverse.matrix);for(const n of ['center','right','up'])gl.uniform3fv(loc(n),panel[n]);gl.drawArrays(gl.TRIANGLES,0,6);
  if(caption){
   gl.bindTexture(gl.TEXTURE_2D,captionTexture);
   const key=JSON.stringify(caption);
   if(key!==lastCaption){
    paintClipCaption(captionCtx,caption);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL,false);gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL,false);
    gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,gl.RGBA,gl.UNSIGNED_BYTE,captionCanvas);
    for(const name of [gl.TEXTURE_MIN_FILTER,gl.TEXTURE_MAG_FILTER])gl.texParameteri(gl.TEXTURE_2D,name,gl.LINEAR);
    for(const name of [gl.TEXTURE_WRAP_S,gl.TEXTURE_WRAP_T])gl.texParameteri(gl.TEXTURE_2D,name,gl.CLAMP_TO_EDGE);
    lastCaption=key;
   }
   gl.enable(gl.BLEND);gl.blendEquationSeparate(gl.FUNC_ADD,gl.FUNC_ADD);gl.blendFuncSeparate(gl.SRC_ALPHA,gl.ONE_MINUS_SRC_ALPHA,gl.ONE,gl.ONE_MINUS_SRC_ALPHA);
   gl.uniform2f(loc('extent'),WIDTH/2,CAPTION_WORLD_HEIGHT/2);gl.uniform3fv(loc('center'),clipCaptionCenter(panel,panel.height||HEIGHT));gl.drawArrays(gl.TRIANGLES,0,6);
  }else{lastCaption='';}
  }finally{if(old.attribBuffer){gl.bindBuffer(gl.ARRAY_BUFFER,old.attribBuffer);gl.vertexAttribPointer(attribute,old.size,old.type,old.normalized,old.stride,old.offset);}if(!old.enabled)gl.disableVertexAttribArray(attribute);
  gl.bindBuffer(gl.ARRAY_BUFFER,old.buffer);gl.bindTexture(gl.TEXTURE_2D,oldTexture);gl.activeTexture(old.active);gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL,old.flip);gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL,old.premultiply);gl.blendFuncSeparate(old.blendSrcRGB,old.blendDstRGB,old.blendSrcAlpha,old.blendDstAlpha);gl.blendEquationSeparate(old.blendEquationRGB,old.blendEquationAlpha);if(old.depth)gl.enable(gl.DEPTH_TEST);if(old.blend)gl.enable(gl.BLEND);else gl.disable(gl.BLEND);gl.useProgram(old.program);}
 },dispose(){if(disposed)return;disposed=true;reset();captionCanvas.width=0;gl.deleteTexture(captionTexture);gl.deleteTexture(texture);gl.deleteBuffer(buffer);gl.deleteProgram(program);}};
}
