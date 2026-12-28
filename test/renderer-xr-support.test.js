import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createRenderer} from '../src/renderer.js';

// Fake WebXR availability. No runtime, headset or Quest Link is exercised.
const settle=()=>new Promise(resolve=>setImmediate(resolve));
function harness(t){
 const keys=['requestAnimationFrame','document','navigator','XRWebGLLayer'],saved=Object.fromEntries(keys.map(k=>[k,Object.getOwnPropertyDescriptor(globalThis,k)]));
 t.after(()=>{for(const k of keys){if(saved[k])Object.defineProperty(globalThis,k,saved[k]);else delete globalThis[k];}});
 const button=Object.assign(new EventTarget(),{disabled:true,textContent:'Enter VR',title:''}),answers=[],sessions=[];
 const xr=Object.assign(new EventTarget(),{isSessionSupported:()=>new Promise((resolve,reject)=>answers.push({resolve,reject})),
  async requestSession(){const s=Object.assign(new EventTarget(),{async requestReferenceSpace(){return new EventTarget();},updateRenderState(){},requestAnimationFrame(){},async end(){this.dispatchEvent(new Event('end'));}});sessions.push(s);return s;}});
 const gl=new Proxy({getShaderParameter:()=>true,getProgramParameter:()=>true,isContextLost:()=>false},{get:(o,k)=>k in o?o[k]:/^[A-Z_0-9]+$/.test(k)?1:()=>({})});
 const canvas=Object.assign(new EventTarget(),{getContext:()=>gl});
 for(const [k,value] of Object.entries({requestAnimationFrame(){},document:{getElementById:id=>id==='vr'?button:null},navigator:{xr},XRWebGLLayer:class{}}))Object.defineProperty(globalThis,k,{value,configurable:true,writable:true});
 const renderer=createRenderer(canvas);
 return {renderer,button,answers,sessions,
  async answer(ok,i=answers.length-1){answers[i].resolve(ok);await settle();},
  async deviceChange(ok){xr.dispatchEvent(new Event('devicechange'));if(ok!==undefined)await this.answer(ok);},
  async click(){button.dispatchEvent(new Event('click'));await settle();}};
}
test('Enter VR becomes available when a headset connects after the page loaded',async t=>{
 const h=harness(t);await h.answer(false);assert.equal(h.button.disabled,true);assert.match(h.button.title,/No immersive/);
 await h.deviceChange(true);assert.equal(h.button.disabled,false);assert.equal(h.button.title,'Enter immersive headset view');
 await h.deviceChange(false);assert.equal(h.button.disabled,true);
 // A failed check keeps the last answer.
 await h.deviceChange(true);await h.deviceChange();h.answers.at(-1).reject(Error('blocked'));await settle();assert.equal(h.button.disabled,false);
});
test('a slow, outdated support check cannot undo a newer one',async t=>{
 const h=harness(t);await h.deviceChange(true);assert.equal(h.button.disabled,false);
 await h.answer(false,0);assert.equal(h.button.disabled,false);
});
test('losing headset support never disables Exit VR, and disables Enter VR once the session ends',async t=>{
 for(const finish of ['click','runtime','panel']){
  const h=harness(t);await h.answer(true);await h.click();assert.equal(h.button.textContent,'Exit VR');
  await h.deviceChange(false);assert.equal(h.button.disabled,false,finish);assert.equal(h.button.textContent,'Exit VR');
  if(finish==='click')await h.click();else if(finish==='runtime')await h.sessions[0].end();else await h.renderer.enterVR();
  assert.equal(h.button.textContent,'Enter VR');assert.equal(h.button.disabled,true,finish);
  await h.deviceChange(true);assert.equal(h.button.disabled,false,finish);await h.click();assert.equal(h.sessions.length,2);
 }
});

test('a rejected first support check does not leave Enter VR dead, and programmatic entry syncs the button',async t=>{
 const h=harness(t);h.answers[0].reject(Error('blocked'));await settle();
 assert.equal(h.button.disabled,false);assert.equal(h.button.title,'Enter immersive headset view');
 await h.renderer.enterVR();assert.equal(h.button.textContent,'Exit VR');assert.equal(h.button.disabled,false);
 assert.equal(h.button.title,'Exit immersive headset view');
 await h.renderer.enterVR();assert.equal(h.button.textContent,'Enter VR');assert.equal(h.button.disabled,false);
});

test('programmatic enterVR without navigator.xr keeps #vr disabled',async t=>{
 const keys=['requestAnimationFrame','document','navigator'],saved=Object.fromEntries(keys.map(k=>[k,Object.getOwnPropertyDescriptor(globalThis,k)]));
 t.after(()=>{for(const k of keys){if(saved[k])Object.defineProperty(globalThis,k,saved[k]);else delete globalThis[k];}});
 const button=Object.assign(new EventTarget(),{disabled:true,textContent:'Enter VR',title:''});
 const gl=new Proxy({getShaderParameter:()=>true,getProgramParameter:()=>true,isContextLost:()=>false},{get:(o,k)=>k in o?o[k]:/^[A-Z_0-9]+$/.test(k)?1:()=>({})});
 const canvas=Object.assign(new EventTarget(),{getContext:()=>gl});
 for(const [k,value] of Object.entries({requestAnimationFrame(){},document:{getElementById:id=>id==='vr'?button:null},navigator:{}}))Object.defineProperty(globalThis,k,{value,configurable:true,writable:true});
 const renderer=createRenderer(canvas);
 await assert.rejects(renderer.enterVR(),/WebXR is unavailable/);
 assert.equal(button.disabled,true);assert.match(button.title,/No immersive/);
});
