import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createRenderer} from '../src/renderer.js';
import {yuvLayout} from '../src/spatial/yuv-color.mjs';

// Synthetic WebGL. The page calls preventDefault, so a browser restores the context
// and isContextLost() returns to false, but the renderer's program and textures are gone.
const RELOAD=/^Graphics context lost\. Reload this page/;
function harness(t,requestReferenceSpace=async()=>new EventTarget()){
 const keys=['requestAnimationFrame','document','navigator','XRWebGLLayer'],saved=Object.fromEntries(keys.map(k=>[k,Object.getOwnPropertyDescriptor(globalThis,k)]));
 t.after(()=>{for(const k of keys){if(saved[k])Object.defineProperty(globalThis,k,saved[k]);else delete globalThis[k];}});
 let lost=false,windowFrame,xrFrame,draws=0,ticks=0;const messages=[],sessions=[];
 const gl=new Proxy({getShaderParameter:()=>true,getProgramParameter:()=>true,getParameter:()=>lost?null:8192,isContextLost:()=>lost,drawArrays:()=>draws++},{get:(o,k)=>k in o?o[k]:/^[A-Z_0-9]+$/.test(k)?1:()=>({}),set:(o,k,v)=>{o[k]=v;return true;}});
 const canvas=Object.assign(new EventTarget(),{clientWidth:400,clientHeight:300,getContext:()=>gl});
 for(const name of ['rendererror','xrerror'])canvas.addEventListener(name,e=>messages.push([name,e.detail]));
 const button=Object.assign(new EventTarget(),{disabled:false,textContent:'Enter VR'});
 const xr={isSessionSupported:async()=>true,async requestSession(){const s=Object.assign(new EventTarget(),{ends:0,renderState:{},requestReferenceSpace,updateRenderState(state){Object.assign(this.renderState,state);},requestAnimationFrame:f=>xrFrame=f,async end(){this.ends++;this.dispatchEvent(new Event('end'));}});sessions.push(s);return s;}};
 for(const [k,value] of Object.entries({requestAnimationFrame:f=>windowFrame=f,document:{getElementById:id=>id==='vr'?button:null},navigator:{xr},XRWebGLLayer:class{getViewport(){return {x:0,y:0,width:1,height:1};}}}))Object.defineProperty(globalThis,k,{value,configurable:true,writable:true});
 const renderer=createRenderer(canvas);renderer.onBeforeRender(()=>ticks++);
 const matrix=[1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1],pose={transform:{matrix},views:[{projectionMatrix:matrix,transform:{matrix}}]};
 return {renderer,gl,button,sessions,messages,frame:()=>windowFrame(0),xrFrame:()=>xrFrame(0,{getViewerPose:()=>pose}),
  lose(){lost=true;canvas.dispatchEvent(new Event('webglcontextlost',{cancelable:true}));},restore(){lost=false;canvas.dispatchEvent(new Event('webglcontextrestored'));},
  get draws(){return draws;},get ticks(){return ticks;}};
}
const settle=()=>new Promise(resolve=>setImmediate(resolve)),max={width:4096,height:1344},eye={width:16,height:9};
test('a restored graphics context stays stopped and every new frame asks for a reload',t=>{
 const h=harness(t);h.renderer.setMaxSources(max,max);h.frame();assert.equal(h.draws,1);
 h.lose();assert.equal(h.messages.length,1);assert.equal(h.messages[0][0],'rendererror');assert.match(h.messages[0][1],RELOAD);
 const bytes=yuvLayout(16,9).bytes,show={
  max:()=>h.renderer.setMaxSources(max,max),stereo:()=>h.renderer.setStereoFlatSources(eye,eye),
  yuv:()=>h.renderer.setStereoFlatYUV(16,9,[new ArrayBuffer(bytes),new ArrayBuffer(bytes)],[0,0])};
 // While lost, GPU limits read as null; that must not be reported as a small GPU.
 for(const [name,call] of Object.entries(show))assert.throws(call,{message:RELOAD},name);
 h.restore();h.frame();h.frame();assert.equal(h.draws,1);assert.equal(h.ticks,1,'playback must not advance unseen');
 for(const [name,call] of Object.entries(show))assert.throws(call,{message:RELOAD},name);
});
test('opening a browser video after the loss repeats the message after the page status',async t=>{
 const h=harness(t);h.lose();h.restore();h.messages.length=0;
 h.renderer.setSource({},{projection:'flat'});h.messages.push(['page','Video decoded locally']);
 await settle();assert.equal(h.messages.length,2);assert.match(h.messages.at(-1)[1],RELOAD);
});
test('an immersive session stops drawing after the loss and is ended for the wearer',async t=>{
 const h=harness(t);await h.renderer.enterVR();h.xrFrame();assert.equal(h.draws,1);
 h.lose();h.restore();await settle();
 assert.equal(h.sessions[0].ends,1,'the dead session is ended without a desktop click');
 assert.equal(h.button.textContent,'Enter VR');assert.equal(h.button.disabled,true);
 assert.match(h.button.title,/Reload this page/);
 h.xrFrame();assert.equal(h.draws,1);assert.equal(h.ticks,1);
 h.button.dispatchEvent(new Event('click'));await settle();
 assert.equal(h.sessions.length,1,'no new session starts until reload');assert.equal(h.sessions[0].ends,1);
});
test('Enter VR after the loss asks for a reload instead of starting a session',async t=>{
 const h=harness(t);h.lose();h.restore();h.messages.length=0;h.button.dispatchEvent(new Event('click'));await settle();
 assert.equal(h.sessions.length,0);assert.deepEqual(h.messages.map(([name])=>name),['rendererror']);assert.match(h.messages[0][1],RELOAD);
});
test('a loss while waiting for the reference space ends the pending session before layer setup',async t=>{
 let resolveSpace;
 const h=harness(t,()=>new Promise(resolve=>{resolveSpace=resolve;}));
 const entering=h.renderer.enterVR();await settle();
 h.lose();h.restore();resolveSpace(new EventTarget());
 await assert.rejects(entering,{message:RELOAD});
 assert.equal(h.sessions[0].ends,1);
 assert.equal(h.sessions[0].renderState.baseLayer,undefined);
 assert.equal(h.button.textContent,'Enter VR');assert.equal(h.button.disabled,true);
 assert.match(h.button.title,RELOAD);
});
test('Exit VR can retry if the automatic exit after context loss fails',async t=>{
 const h=harness(t);await h.renderer.enterVR();
 const session=h.sessions[0],end=session.end;
 let attempts=0;
 session.end=async()=>{if(++attempts===1)throw Error('Exit failed');return end.call(session);};
 h.lose();h.restore();await settle();
 assert.equal(attempts,1);assert.equal(h.button.disabled,false);
 assert.equal(h.button.textContent,'Exit VR');assert.equal(h.button.title,'Exit immersive headset view');
 h.button.dispatchEvent(new Event('click'));await settle();
 assert.equal(attempts,2);assert.equal(session.ends,1);
 assert.equal(h.button.textContent,'Enter VR');assert.equal(h.button.disabled,true);
 assert.match(h.button.title,RELOAD);
});
test('moving to the headset GPU can lose the context: the new session ends with the reload message',async t=>{
 for(const outcome of ['restored','rejected']){
  const h=harness(t);h.gl.makeXRCompatible=async()=>{h.lose();if(outcome==='rejected')throw Error('InvalidStateError');h.restore();};
  h.button.dispatchEvent(new Event('click'));await settle();
  assert.equal(h.sessions[0].ends,1,outcome);assert.equal(h.button.textContent,'Enter VR');
  assert.ok(h.messages.every(([name,text])=>name==='rendererror'&&RELOAD.test(text)),outcome);
 }
});
test('context loss stops both window and XR requestAnimationFrame loops immediately',async t=>{
 const keys=['requestAnimationFrame','document','navigator','XRWebGLLayer'],saved=Object.fromEntries(keys.map(k=>[k,Object.getOwnPropertyDescriptor(globalThis,k)]));
 t.after(()=>{for(const k of keys){if(saved[k])Object.defineProperty(globalThis,k,saved[k]);else delete globalThis[k];}});
 let lost=false,windowFrame,xrFrame,windowRafs=0,xrRafs=0;
 const gl=new Proxy({getShaderParameter:()=>true,getProgramParameter:()=>true,getParameter:()=>8192,isContextLost:()=>lost},{get:(o,k)=>k in o?o[k]:/^[A-Z_0-9]+$/.test(k)?1:()=>({})});
 const canvas=Object.assign(new EventTarget(),{clientWidth:400,clientHeight:300,getContext:()=>gl});
 const session=Object.assign(new EventTarget(),{renderState:{},async requestReferenceSpace(){return new EventTarget();},updateRenderState(s){Object.assign(this.renderState,s);},requestAnimationFrame(f){xrRafs++;xrFrame=f;},async end(){throw Error('exit failed');}});
 for(const [k,value] of Object.entries({requestAnimationFrame(f){windowRafs++;windowFrame=f;},document:{getElementById:()=>null},navigator:{xr:{requestSession:async()=>session}},XRWebGLLayer:class{getViewport(){return {x:0,y:0,width:1,height:1};}}}))Object.defineProperty(globalThis,k,{value,configurable:true,writable:true});
 const renderer=createRenderer(canvas);await renderer.enterVR();
 const beforeWindow=windowRafs,beforeXR=xrRafs;
 lost=true;canvas.dispatchEvent(new Event('webglcontextlost',{cancelable:true}));
 windowFrame(0);assert.equal(windowRafs,beforeWindow,'desktop loop must not reschedule after loss');
 xrFrame(0,{session,getViewerPose:()=>null});assert.equal(xrRafs,beforeXR,'XR loop must not reschedule after loss');
});
