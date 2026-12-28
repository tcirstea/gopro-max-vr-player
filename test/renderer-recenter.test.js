import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createRenderer} from '../src/renderer.js';
import {quaternionMatrix,multiplyMatrix3,viewRotationMatrix} from '../src/quaternion.js';

// Synthetic WebGL/WebXR: checks the matrices handed to the shader and to audio, not a headset.
const near=(a,b,label='')=>b.forEach((x,i)=>assert.ok(Math.abs(a[i]-x)<1e-5,`${label} ${i}: ${a[i]} != ${x}`));
const identity=[1,0,0,0,1,0,0,0,1];
const about=(axis,angle)=>quaternionMatrix([Math.cos(angle/2),...axis.map(v=>v*Math.sin(angle/2))]);
const yaw=a=>about([0,1,0],a),pitch=a=>about([1,0,0],a),roll=a=>about([0,0,1],a);
const compose=(...m)=>m.reduce(multiplyMatrix3);
const pose=(r,p=[0,0,0])=>[r[0],r[1],r[2],0,r[3],r[4],r[5],0,r[6],r[7],r[8],0,...p,1];
async function harness(t){
 const keys=['requestAnimationFrame','document','navigator','XRWebGLLayer'],saved=Object.fromEntries(keys.map(k=>[k,Object.getOwnPropertyDescriptor(globalThis,k)]));
 t.after(()=>{for(const k of keys){if(saved[k])Object.defineProperty(globalThis,k,saved[k]);else delete globalThis[k];}});
 const uniforms={};let draws=0,xrFrame,head=pose(identity),grip=pose(identity),reported;
 const gl=new Proxy({getShaderParameter:()=>true,getProgramParameter:()=>true,getParameter:()=>8192,isContextLost:()=>false,getUniformLocation:(_p,name)=>name,uniform1f:(n,v)=>uniforms[n]=v,uniformMatrix3fv:(n,_t,v)=>uniforms[n]=Array.from(v),uniformMatrix4fv:(n,_t,v)=>uniforms[n]=Array.from(v),drawArrays:()=>draws++},{get:(o,k)=>k in o?o[k]:/^[A-Z_0-9]+$/.test(k)?1:()=>({})});
 const canvas=Object.assign(new EventTarget(),{clientWidth:400,clientHeight:300,getContext:()=>gl});
 const input={handedness:'right',gripSpace:{},targetRaySpace:{},gamepad:{mapping:'xr-standard',axes:[0,0,0,0],buttons:Array.from({length:6},()=>({pressed:false}))}};
 const spaces=[],session=Object.assign(new EventTarget(),{visibilityState:'visible',inputSources:[input],renderState:{},async requestReferenceSpace(){spaces.push(new EventTarget());return spaces.at(-1);},updateRenderState(s){Object.assign(this.renderState,s);},requestAnimationFrame:f=>xrFrame=f,async end(){this.dispatchEvent(new Event('end'));}});
 const context2d=new Proxy({measureText:text=>({width:text.length*14})},{get:(o,k)=>k in o?o[k]:()=>{}});
 for(const [k,value] of Object.entries({requestAnimationFrame(){},document:{getElementById:()=>null,createElement:()=>({getContext:()=>context2d})},navigator:{xr:{requestSession:async()=>session}},XRWebGLLayer:class{getViewport(){return {x:0,y:0,width:400,height:300};}}}))Object.defineProperty(globalThis,k,{value,configurable:true,writable:true});
 const renderer=createRenderer(canvas);renderer.onViewOrientation(v=>reported=Array.from(v));
 const frame={getViewerPose:()=>({transform:{matrix:head},views:[{projectionMatrix:pose(identity),transform:{matrix:head,inverse:{matrix:pose(identity)}}}]}),getPose:()=>({transform:{matrix:grip}})};
 let time=0;const h={renderer,uniforms,input,session,button(i,down){input.gamepad.buttons[i].pressed=down;},
  setHead:(...v)=>head=pose(...v),setGrip:(...v)=>grip=pose(...v),
  // Every frame checks that audio is given exactly the rotation the shader draws with.
  frame(){
   const before=draws;xrFrame(time+=16,frame);
   const drawn=compose(uniforms.stabilization,viewRotationMatrix(uniforms.yaw,0),uniforms.xrCenter,viewRotationMatrix(0,0,uniforms.viewRotation));
   near(reported,drawn,'audio rotation differs from the drawn view');
   return {view:drawn,draws:draws-before};
  },
  visibility(state){session.visibilityState=state;session.dispatchEvent(new Event('visibilitychange'));},
  systemRecenter(){spaces.at(-1).dispatchEvent(new Event('reset'));},
  drag(r,p){h.setGrip(identity);h.frame();h.button(1,true);h.frame();h.setGrip(r,p);const {view}=h.frame();h.button(1,false);h.frame();return view;}
 };
 await renderer.enterVR();h.frame();return h;
}
test('Reset view clicked while the headset is hidden applies once it is worn again',async t=>{
 const h=await harness(t);h.drag(roll(.5),[.3,0,0]);assert.ok(h.frame().view[0]<.95,'the drag turned the panorama');
 h.visibility('hidden');h.renderer.reset();h.setHead(yaw(.7));h.visibility('visible');near(h.frame().view,identity);
 // Only that request is kept: a later interruption leaves a new drag alone.
 const dragged=h.drag(roll(-.4),[0,.2,0]);h.visibility('hidden');h.visibility('visible');near(h.frame().view,dragged);
});
test('system recenter after Reset view brings the front back ahead of the viewer',async t=>{
 const h=await harness(t);
 h.setHead(yaw(Math.PI/2));h.renderer.reset();near(h.frame().view,identity);
 h.systemRecenter();h.setHead(identity);near(h.frame().view,identity,'after system recenter');
 // The heading was used up: another recenter, or a new session, does not turn it again.
 h.systemRecenter();near(h.frame().view,identity,'second system recenter');
 h.setHead(yaw(-1));h.renderer.reset();h.frame();await h.session.end();await h.renderer.enterVR();
 h.setHead(identity);h.frame();h.systemRecenter();near(h.frame().view,identity,'new session');
});
test('system recenter moves the heading only, keeping the tilt chosen by Reset view or grip',async t=>{
 const h=await harness(t),reclined=pitch(1.4);
 // Lying back: the front was put on the ceiling and must stay there, not drop to the horizon.
 h.setHead(compose(yaw(2),reclined));h.renderer.reset();near(h.frame().view,identity);
 h.systemRecenter();h.setHead(reclined);near(h.frame().view,identity,'reclined');
 h.renderer.reset();h.frame();h.setHead(identity);h.renderer.reset();h.frame();
 // Without Reset view the space's own forward is already right, so a drag is untouched.
 const leveled=h.drag(roll(.3),[.1,.05,0]);h.systemRecenter();near(h.frame().view,leveled,'grip drag');
 // After both, the viewer facing the new forward sees what they saw facing the old one.
 h.setHead(yaw(.8));h.renderer.reset();h.frame();const seen=h.drag(roll(-.2),[.2,0,0]);assert.ok(seen[0]<.95);
 h.systemRecenter();h.setHead(identity);near(h.frame().view,seen,'drag after Reset view');
});
test('system recenter re-anchors a held grip and hides a panel left in the old space',async t=>{
 const h=await harness(t);h.setGrip(identity);h.frame();h.button(1,true);h.frame();
 h.setGrip(roll(.3),[.1,0,0]);const held=h.frame().view;
 // The same physical hand has new coordinates in the turned space; that is not a drag.
 h.systemRecenter();h.setGrip(compose(yaw(-1),roll(.3)),[-.4,.1,.2]);near(h.frame().view,held,'held grip');
 h.button(1,false);h.button(5,true);h.frame();h.button(5,false);assert.ok(h.frame().draws>1,'panel is drawn');
 h.systemRecenter();assert.equal(h.frame().draws,1,'panel is hidden');
});
