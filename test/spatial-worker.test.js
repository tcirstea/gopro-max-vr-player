import {test} from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
import {yuvLayout} from '../src/spatial/yuv-color.mjs';

// Runs the worker's message handler with a stand-in for the WebAssembly decoder.
// `results` lists what each _sp_next() returns; a string is a decoder failure.
async function run(results,{openError=null,fps=30}={}){
 const messages=[];let error='',closed=0,time=0;
 const core={FS:{mkdir(){},mount(){}},WORKERFS:{},HEAPU8:new Uint8Array(4096),UTF8ToString:text=>text,_sp_error:()=>error,
  _sp_open(){if(openError)error=openError;return openError?-1:0;},_sp_next(){const next=results.shift();if(typeof next==='string'){error=next;return -1;}return next;},
  _sp_fps:()=>fps,_sp_width:()=>2,_sp_height:()=>2,_sp_planar:()=>0,_sp_color:()=>0,_sp_eye:eye=>64+eye*64,_sp_time:()=>time++/30,_sp_demux_ms:()=>0,_sp_convert_ms:()=>0,_sp_close(){}};
 const source=readFileSync(new URL('../src/spatial/decoder-worker.mjs',import.meta.url),'utf8').replace(/^import .*;\n/gm,'').replace(/^async function loadCore[\s\S]*?^}\n/m,'');
 const self={postMessage:message=>messages.push(message),close:()=>closed++};
 vm.runInNewContext(source,{self,performance,yuvLayout,loadCore:async()=>core});
 await self.onmessage({data:{type:'open',file:{},width:960,threads:1,shader:false}});
 while(results.length&&!closed)await self.onmessage({data:{type:'read',count:1}});
 return {messages,closed,last:messages.at(-1)};
}
test('an ordinary HEVC video is explained instead of "Argument list too long"',async()=>{
 // The single-thread and multicore decoders fail at different steps.
 for(const step of ['Submitting HEVC packet','No labeled MV-HEVC stereo views found']){
  const {last,closed}=await run([`${step}: Argument list too long`]);
  assert.equal(last.type,'error');assert.equal(closed,1);
  assert.equal(last.message,'No left/right stereo pair could be decoded. Choose an original Apple spatial MOV; ordinary HEVC videos are not supported here.');
 }
});
test('a damaged start keeps the decoder detail next to the explanation',async()=>{
 const detail='Submitting HEVC packet: Invalid data found when processing input',{last}=await run([detail]);
 assert.match(last.message,/^No left\/right stereo pair could be decoded\./);assert.ok(last.message.endsWith(`(${detail})`));
});
test('other failures, and any failure after a good pair, keep the original decoder text',async()=>{
 for(const detail of ['Allocating both eyes: Out of memory','Reading video packets: I/O error','Unsupported tall frame: Invalid data found when processing input']){
  assert.equal((await run([detail])).last.message,detail);
 }
 const late='Submitting HEVC packet: Invalid data found when processing input',{messages}=await run([1,late]);
 assert.deepEqual(messages.map(m=>m.type),['opened','frames','error']);assert.equal(messages[1].list.length,1);assert.equal(messages[2].message,late);
 assert.equal((await run([],{openError:'No HEVC video track: Stream not found'})).last.message,'No HEVC video track: Stream not found');
});
test('a non-finite or non-positive frame rate is reported as unknown, not Infinity fps',async()=>{
 for(const fps of [Infinity,NaN,0,-30])assert.equal((await run([],{fps})).messages[0].fps,null,String(fps));
 assert.equal((await run([],{fps:29.97})).messages[0].fps,29.97);
});
