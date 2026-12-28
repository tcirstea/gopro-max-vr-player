import {test} from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
import {createRenderer} from '../src/renderer.js';
import {createPlaybackDiagnostics} from '../src/spatial/playback-diagnostics.mjs';

// Runs the lab page script with the real renderer against synthetic DOM, WebGL
// and worker objects. No WebAssembly decoder, GPU or headset is exercised.
const read=name=>readFileSync(new URL(`../src/spatial/${name}`,import.meta.url),'utf8');
const settle=()=>new Promise(resolve=>setImmediate(resolve));
function harness(t){
 const source=read('spatial.mjs').replace(/^import .*;\n/gm,'').replaceAll('import.meta.url',"'https://lab.test/src/spatial/spatial.mjs'");
 const element=(id,extra={})=>Object.assign(new EventTarget(),{id,value:'',checked:false,hidden:false,disabled:false,textContent:'',files:[]},extra);
 let frame;const workers=[],contextState={lost:false},support={ok:false,checks:0};
 const context2d=new Proxy({},{get:()=>()=>{}});
 const gl=new Proxy({getShaderParameter:()=>true,getProgramParameter:()=>true,getParameter:()=>8192,isContextLost:()=>contextState.lost},{get:(o,k)=>k in o?o[k]:/^[A-Z_0-9]+$/.test(k)?1:()=>({})});
 const page=Object.fromEntries([...read('index.html').matchAll(/ id="([^"]+)"/g)].map(([,id])=>[id,element(id)]));
 Object.assign(page.view,{clientWidth:400,clientHeight:300,getContext:()=>gl});page.size.value='960';page.vr.disabled=page.play.disabled=true;
 const xr=Object.assign(new EventTarget(),{isSessionSupported:async()=>{support.checks++;return support.ok;}});
 const globals={document:Object.assign(new EventTarget(),{hidden:false,body:{},getElementById:id=>page[id]??null,createElement:()=>({getContext:()=>context2d})}),window:new EventTarget(),navigator:{xr},
  requestAnimationFrame:f=>frame=f,ImageData:class{},Worker:class{constructor(url){this.url=String(url);this.sent=[];workers.push(this);}postMessage(message){this.sent.push(message);}terminate(){this.terminated=true;}emit(data){this.onmessage({data});}}};
 const saved=Object.fromEntries(Object.keys(globals).map(k=>[k,Object.getOwnPropertyDescriptor(globalThis,k)]));
 t.after(()=>{for(const k of Object.keys(globals)){if(saved[k])Object.defineProperty(globalThis,k,saved[k]);else delete globalThis[k];}});
 for(const [k,value] of Object.entries(globals))Object.defineProperty(globalThis,k,{value,configurable:true,writable:true});
 vm.runInThisContext(`(({createRenderer,createPlaybackDiagnostics,downloadPlaybackDiagnostics})=>{${source}\n})`)({createRenderer,createPlaybackDiagnostics,downloadPlaybackDiagnostics(){throw new Error('synthetic download failure');}});
 return {page,workers,contextState,support,xr,status:()=>page.status.textContent,frame:(time=0)=>frame(time),open(){page.file.files=[{name:'synthetic.mov'}];page.file.onchange();return workers.at(-1);}};
}
test('lab leaves Enter VR to the shared renderer, including a headset connected later',async t=>{
 const h=harness(t);await settle();assert.equal(h.page.vr.disabled,true);assert.equal(h.support.checks,1,'one support check, not two');
 h.support.ok=true;h.xr.dispatchEvent(new Event('devicechange'));await settle();assert.equal(h.page.vr.disabled,false);
});
test('lab keeps asking for a reload after a graphics-context loss, even once it is restored',t=>{
 const h=harness(t),worker=h.open();assert.equal(worker.sent[0].type,'open');
 h.contextState.lost=true;h.page.view.dispatchEvent(new Event('webglcontextlost',{cancelable:true}));
 assert.match(h.status(),/Reload this page/);assert.equal(worker.terminated,true);
 h.contextState.lost=false;h.open();assert.match(h.status(),/Reload this page/);
 assert.equal(h.workers.length,1,'no decoder is started for a picture that cannot be shown');assert.equal(h.page.play.disabled,true);
});
test('all lab modules use one cache version, so a visitor never mixes old and new copies',()=>{
 const versions=['index.html','spatial.mjs','decoder-worker.mjs'].map(name=>[...read(name).matchAll(/\?v=([\w-]+)/g)].map(([,v])=>v));
 assert.ok(versions.every(list=>list.length));assert.equal(new Set(versions.flat()).size,1);
 // Every relative module the page and worker load must carry that version,
 // including the diagnostics and color helpers.
 for(const name of ['spatial.mjs','decoder-worker.mjs']){
  const specifiers=[...read(name).matchAll(/(?:from\s+|import\(|new URL\()'`?(\.{1,2}\/[^'`]+)'/g)].map(([,s])=>s);
  assert.ok(specifiers.length,name);
  for(const specifier of specifiers)assert.match(specifier,/\?v=[\w-]+$/,`${name}: ${specifier}`);
 }
 assert.match(read('index.html'),/spatial\.css\?v=[\w-]+/);
});
test('lab reports a failed diagnostics save instead of throwing',t=>{
 const h=harness(t);h.open();
 h.page.diagnostics.onclick();
 assert.match(h.status(),/Could not save the local diagnostics report/);
});
test('isolation service worker passes null-body statuses through, ignores only-if-cached non-same-origin, and adds headers otherwise',async()=>{
 const handlers={};
 const self={addEventListener:(name,fn)=>handlers[name]=fn,location:{origin:'https://lab.test'},registration:{scope:'https://lab.test/src/spatial/'},skipWaiting(){},clients:{claim(){}}};
 let upstream;
 vm.runInNewContext(read('isolate.js'),{self,URL,Headers,Response,fetch:async()=>upstream});
 const dispatch=async(overrides={})=>{
  const event={request:{method:'GET',mode:'cors',cache:'default',url:'https://lab.test/src/spatial/spatial.mjs',...overrides},result:null,respondWith(promise){this.result=promise;}};
  handlers.fetch(event);return event.result;
 };
 assert.equal(await dispatch({cache:'only-if-cached',mode:'no-cors'}),null,'only-if-cached cross-mode request must be bypassed');
 upstream={type:'basic',status:304,headers:new Headers(),body:new ReadableStream()};
 assert.equal(await dispatch(),upstream,'304 cannot be rebuilt with a body stream');
 upstream=new Response('ok',{status:200});
 const isolated=await dispatch();
 assert.equal(isolated.headers.get('Cross-Origin-Embedder-Policy'),'require-corp');
 assert.equal(isolated.headers.get('Cross-Origin-Opener-Policy'),'same-origin');
 assert.equal(await isolated.text(),'ok');
});
test('lab preserves diagnostics after context loss, syncs mirror/eye state, and reports panel advancing and mediaId',t=>{
 const source=read('spatial.mjs').replace(/^import .*;\n/gm,'').replaceAll('import.meta.url',"'https://lab.test/src/spatial/spatial.mjs'");
 const element=(id,extra={})=>{
  const names=new Set();
  return Object.assign(new EventTarget(),{id,value:'',checked:false,hidden:false,disabled:false,textContent:'',files:[],
   classList:{toggle:(n,v)=>v?names.add(n):names.delete(n),contains:n=>names.has(n)}},extra);
 };
 let panelState,beforeRender,desktopEye,downloaded=[];const workers=[];
 const context2d=new Proxy({},{get:()=>()=>{}});
 const page=Object.fromEntries([...read('index.html').matchAll(/ id="([^"]+)"/g)].map(([,id])=>[id,element(id)]));
 page.viewer=element('viewer');page.size.value='960';page.eye.value='right';page.mirror.checked=true;page.vr.disabled=page.play.disabled=true;
 const globals={document:Object.assign(new EventTarget(),{hidden:false,body:{},getElementById:id=>page[id]??null,createElement:()=>({getContext:()=>context2d})}),window:new EventTarget(),navigator:{},
  ImageData:class{},Worker:class{constructor(){this.sent=[];workers.push(this);}postMessage(m){this.sent.push(m);}terminate(){this.terminated=true;}emit(data){this.onmessage({data});}}};
 const saved=Object.fromEntries(Object.keys(globals).map(k=>[k,Object.getOwnPropertyDescriptor(globalThis,k)]));
 t.after(()=>{for(const k of Object.keys(globals)){if(saved[k])Object.defineProperty(globalThis,k,saved[k]);else delete globalThis[k];}});
 for(const [k,value] of Object.entries(globals))Object.defineProperty(globalThis,k,{value,configurable:true,writable:true});
 const mockRenderer={setStereoFlatSources(){},setStereoFlatYUV(){},onBeforeRender(fn){beforeRender=fn;},setDesktopMirror(){},setStereoDesktopEye(v){desktopEye=v;},onXRPanelState(fn){panelState=fn;},reset(){}};
 vm.runInThisContext(`(({createRenderer,createPlaybackDiagnostics,downloadPlaybackDiagnostics})=>{${source}\n})`)({createRenderer:()=>mockRenderer,createPlaybackDiagnostics,downloadPlaybackDiagnostics(d){downloaded.push(d);}});
 assert.equal(desktopEye,'right','initial desktop eye dropdown value is synced');
 const initialId=panelState().mediaId;assert.equal(panelState().advancing,false);
 page.file.files=[{name:'a.mov'}];page.file.onchange();const firstId=panelState().mediaId;assert.ok(firstId>initialId);
 page.diagnostics.onclick();const firstDiag=downloaded.at(-1);assert.equal(firstDiag.snapshot().configuration.mirror,true);
 // Mirror change and error sync mirror.checked, diag snapshot, #viewer.xr-mirror-active and status
 page.view.dispatchEvent(new CustomEvent('xrmirrorchange',{detail:{enabled:true,active:true}}));
 assert.equal(page.viewer.classList.contains('xr-mirror-active'),true);
 page.view.dispatchEvent(new CustomEvent('xrmirrorchange',{detail:{enabled:false,active:false}}));
 page.view.dispatchEvent(new CustomEvent('xrmirrorerror',{detail:'Desktop mirror stopped.'}));
 assert.equal(page.mirror.checked,false);assert.equal(page.viewer.classList.contains('xr-mirror-active'),false);
 assert.equal(firstDiag.snapshot().configuration.mirror,false);assert.equal(page.status.textContent,'Desktop mirror stopped.');
 // Panel advancing stays false while buffering and becomes true once nextDue is armed
 const worker=workers.at(-1);
 worker.emit({type:'opened',fps:30});
 const eye=new ArrayBuffer(16*9*4);
 worker.emit({type:'frames',ended:true,milliseconds:10,list:[{time:0,width:16,height:9,eyes:[eye,eye.slice(0)]}]});
 page.play.onclick();assert.equal(panelState().playing,true);assert.equal(panelState().advancing,false);
 beforeRender(0,false);assert.equal(panelState().advancing,true);
 // Reloading increments mediaId monotonically
 page.file.files=[{name:'b.mov'}];page.file.onchange();assert.ok(panelState().mediaId>firstId);
 page.diagnostics.onclick();const beforeLossDiag=downloaded.at(-1);
 // Context loss disables #open and load() preserves existing diag
 page.view.dispatchEvent(new Event('webglcontextlost',{cancelable:true}));
 assert.equal(page.open.disabled,true);
 page.file.files=[{name:'c.mov'}];page.file.onchange();
 page.diagnostics.onclick();assert.equal(downloaded.at(-1),beforeLossDiag,'load() after graphicsLost must not overwrite diag');
});
