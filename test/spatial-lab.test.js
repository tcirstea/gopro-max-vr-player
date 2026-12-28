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
test('isolation service worker passes null-body statuses through and adds headers otherwise',async()=>{
 const handlers={};
 const self={addEventListener:(name,fn)=>handlers[name]=fn,location:{origin:'https://lab.test'},registration:{scope:'https://lab.test/src/spatial/'},skipWaiting(){},clients:{claim(){}}};
 let upstream;
 vm.runInNewContext(read('isolate.js'),{self,URL,Headers,Response,fetch:async()=>upstream});
 const dispatch=async()=>{
  const event={request:{method:'GET',mode:'cors',url:'https://lab.test/src/spatial/spatial.mjs'},result:null,respondWith(promise){this.result=promise;}};
  handlers.fetch(event);return event.result;
 };
 upstream={type:'basic',status:304,headers:new Headers(),body:new ReadableStream()};
 assert.equal(await dispatch(),upstream,'304 cannot be rebuilt with a body stream');
 upstream=new Response('ok',{status:200});
 const isolated=await dispatch();
 assert.equal(isolated.headers.get('Cross-Origin-Embedder-Policy'),'require-corp');
 assert.equal(isolated.headers.get('Cross-Origin-Opener-Policy'),'same-origin');
 assert.equal(await isolated.text(),'ok');
});
