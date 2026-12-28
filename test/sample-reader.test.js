import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createSampleReader,READ_AHEAD_BYTES,createMovieInput,SMALL_FILE_PRELOAD_BYTES} from '../src/native-demux.js';
import {LARGE_FILE_CHUNK_BYTES} from '../src/chunked-input.js';

function source(size=128){
 const bytes=Uint8Array.from({length:size},(_,i)=>i%251),reads=[];
 return {bytes,reads,size,slice(start,end){reads.push([start,end]);return new Blob([bytes.slice(start,end)]);}};
}
test('read-ahead amortizes per-frame file reads and returns exact sample bytes',async()=>{
 const file=source(),reader=createSampleReader(file,32);
 for(let offset=0;offset<64;offset+=4)assert.deepEqual(await reader.read({offset,size:4}),file.bytes.slice(offset,offset+4));
 assert.deepEqual(file.reads,[[0,32],[32,64]]);
 const stats=reader.getDiagnostics();assert.equal(stats.readOperations,2);assert.equal(stats.cacheHits,14);assert.equal(stats.cachedBytes,32);assert.equal(stats.bytesRead,64);
 assert.ok(stats.readMilliseconds>=0);assert.ok(stats.maxReadMilliseconds>=0);
});
test('independent track windows tolerate interleaving, boundaries and backwards seeks',async()=>{
 const file=source(),readers=[createSampleReader(file,16),createSampleReader(file,16)];
 for(const [track,offset,size] of [[0,8,4],[1,80,4],[0,12,4],[1,84,4],[0,22,4],[0,0,4]])assert.deepEqual(await readers[track].read({offset,size}),file.bytes.slice(offset,offset+size));
 assert.deepEqual(file.reads,[[8,24],[80,96],[22,38],[0,16]]);
 assert.equal(readers[0].getDiagnostics().cachedBytes+readers[1].getDiagnostics().cachedBytes,32);
});
test('large samples get exact uncached reads and windows clamp to end of file',async()=>{
 const file=source(40),reader=createSampleReader(file,8);
 assert.deepEqual(await reader.read({offset:0,size:12}),file.bytes.slice(0,12));
 assert.equal(reader.getDiagnostics().cachedBytes,0);
 assert.deepEqual(await reader.read({offset:37,size:3}),file.bytes.slice(37));
 assert.deepEqual(file.reads,[[0,12],[37,40]]);assert.equal(reader.getDiagnostics().cachedBytes,3);
 assert.equal(READ_AHEAD_BYTES,4*1024*1024);
});
test('invalid and truncated reads fail without accepting partial sample data',async()=>{
 const file=source(),reader=createSampleReader(file,8);
 for(const sample of [{offset:-1,size:2},{offset:127,size:2},{offset:0,size:0},{offset:NaN,size:1},{offset:0,size:33*1024*1024}])await assert.rejects(reader.read(sample),/outside.*safety/);
 assert.equal(file.reads.length,0);
 const truncated=createSampleReader({size:32,slice(){return new Blob([new Uint8Array(2)]);}},8);
 await assert.rejects(truncated.read({offset:0,size:4}),/Truncated/);
 assert.equal(truncated.getDiagnostics().cachedBytes,0);
});
test('overlapping seek reads return their own bytes; stale reads do not replace current cache',async()=>{
 const file=source(),pending=[];
 const reader=createSampleReader({...file,slice(start,end){return {arrayBuffer:()=>new Promise(resolve=>pending.push(()=>resolve(file.bytes.slice(start,end).buffer)))};}},8);
 const old=reader.read({offset:0,size:4}),current=reader.read({offset:64,size:4});
 pending[1]();assert.deepEqual(await current,file.bytes.slice(64,68));
 pending[0]();assert.deepEqual(await old,file.bytes.slice(0,4));
 assert.deepEqual(await reader.read({offset:68,size:4}),file.bytes.slice(68,72));
 assert.equal(reader.getDiagnostics().cacheHits,1);assert.equal(reader.getDiagnostics().readOperations,2);
});
test('clearing while a read is in flight prevents cache retention after player close',async()=>{
 const file=source();let finish;
 const reader=createSampleReader({...file,slice(start,end){return {arrayBuffer:()=>new Promise(resolve=>finish=()=>resolve(file.bytes.slice(start,end).buffer))};}},8);
 const read=reader.read({offset:0,size:4});reader.clear();finish();
 assert.deepEqual(await read,file.bytes.slice(0,4));assert.equal(reader.getDiagnostics().cachedBytes,0);
});

test('small-file preparation shares one local read and backing buffer across tracks and seeks',async()=>{
 const file=source(),input=createMovieInput(file);
 assert.equal(file.reads.length,0,'no eager payload read before decoder support is checked');
 assert.equal(input.getInputState().preparing,true);
 const [a,b]=await Promise.all([input.read({offset:8,size:4},0),input.read({offset:80,size:4},1)]);
 assert.deepEqual(a,file.bytes.slice(8,12));assert.deepEqual(b,file.bytes.slice(80,84));assert.equal(a.buffer,b.buffer);
 assert.deepEqual(await input.read({offset:0,size:4},1),file.bytes.slice(0,4));
 assert.deepEqual(file.reads,[[0,128]]);assert.equal(input.getReadDiagnostics().length,1);
 assert.equal(input.getInputState().preparing,false);input.close();assert.equal(input.getReadDiagnostics()[0].cachedBytes,0);
 await assert.rejects(input.read({offset:0,size:4}),/closed/);
});
test('preload ceiling is inclusive; larger files use shared chunk prefetch',async()=>{
 const calls=[];
 const atLimit=createMovieInput({size:SMALL_FILE_PRELOAD_BYTES,slice(){assert.fail('Constructing input must not read');}});
 assert.equal(atLimit.getInputState().strategy,'preload-small-file');atLimit.close();
 const input=createMovieInput({size:SMALL_FILE_PRELOAD_BYTES+1,slice(start,end){calls.push([start,end]);return new Blob([new Uint8Array(end-start)]);}});
 assert.equal(input.getInputState().strategy,'chunked-prefetch');
 await Promise.all([input.read({offset:0,size:1},0),input.read({offset:LARGE_FILE_CHUNK_BYTES-1,size:1},1)]);
 assert.equal(calls.filter(([start])=>start===0).length,1,'both tracks share one chunk');
 assert.ok(calls.every(([start,end])=>end-start<=LARGE_FILE_CHUNK_BYTES));
 assert.equal(input.getReadDiagnostics().length,1);
 assert.ok(input.getReadDiagnostics()[0].reservedBytes<=4*SMALL_FILE_PRELOAD_BYTES);input.close();
});
test('truncated and rejected shared preparation fail both consumers without retry storms',async()=>{
 for(const fails of [false,true]){
  let reads=0;
  const input=createMovieInput({size:32,slice(){reads++;return {async arrayBuffer(){if(fails)throw new Error('Local read failed');return new ArrayBuffer(4);}};}});
  const results=await Promise.allSettled([input.read({offset:0,size:1},0),input.read({offset:8,size:1},1)]);
  assert.ok(results.every(r=>r.status==='rejected'));assert.equal(reads,1);assert.equal(input.getReadDiagnostics()[0].cachedBytes,0);input.close();
 }
});
test('closing a pending shared preparation prevents decoder input and cache retention',async()=>{
 let finish,reads=0;
 const input=createMovieInput({size:32,slice(){reads++;return {arrayBuffer:()=>new Promise(resolve=>finish=()=>resolve(new ArrayBuffer(32)))};}});
 const pending=[input.read({offset:0,size:1},0),input.read({offset:8,size:1},1)];
 input.close();finish();const results=await Promise.allSettled(pending);
 assert.ok(results.every(r=>r.status==='rejected'));assert.equal(reads,1);assert.equal(input.getReadDiagnostics()[0].cachedBytes,0);assert.equal(input.getInputState().preparing,false);
});

test('standby large-file preparation warms 64 MiB in order, reuses it after reset and starts no lookahead',async()=>{
 const reads=[],size=SMALL_FILE_PRELOAD_BYTES*4,tracks=[{samples:[{offset:SMALL_FILE_PRELOAD_BYTES+8,size:4},{offset:SMALL_FILE_PRELOAD_BYTES*2,size:4}]}];
 const input=createMovieInput({size,slice(a,b){reads.push([a,b]);return new Blob([new Uint8Array(b-a)]);}},tracks);
 await input.prepare();await new Promise(r=>setImmediate(r));
 assert.deepEqual(reads,Array.from({length:SMALL_FILE_PRELOAD_BYTES/LARGE_FILE_CHUNK_BYTES},(_,i)=>[SMALL_FILE_PRELOAD_BYTES+i*LARGE_FILE_CHUNK_BYTES,SMALL_FILE_PRELOAD_BYTES+(i+1)*LARGE_FILE_CHUNK_BYTES]));assert.equal(input.getReadDiagnostics()[0].reservedBytes,SMALL_FILE_PRELOAD_BYTES);assert.equal(input.getReadDiagnostics()[0].prefetchReadOperations,0);
 input.reset();await input.read(tracks[0].samples[0],0,0);assert.equal(reads.filter(([a])=>a===SMALL_FILE_PRELOAD_BYTES).length,1);input.close();
});
test('standby short-file preparation reuses the one shared allocation across decoder reads',async()=>{
 const file=source(),input=createMovieInput(file);await input.prepare();input.reset();await input.read({offset:8,size:4},0);await input.read({offset:80,size:4},1);assert.deepEqual(file.reads,[[0,128]]);input.close();
});

test('failed small-file preparation is retried by the next consumer, not replayed',async()=>{
 let reads=0;
 const input=createMovieInput({size:32,slice(start,end){reads++;return {async arrayBuffer(){if(reads===1)throw new Error('Transient local read failure');return new ArrayBuffer(end-start);}};}});
 try{
  await assert.rejects(input.read({offset:0,size:1},0),/Transient/);
  assert.equal((await input.read({offset:0,size:4},0)).byteLength,4);
  assert.equal(reads,2);assert.equal(input.getInputState().preparing,false);
 }finally{input.close();}
});

test('cache hit and invalid read during an in-flight miss do not discard the fetched window',async()=>{
 const file=source(),pending=[];
 const reader=createSampleReader({...file,slice(start,end){return {arrayBuffer:()=>new Promise(resolve=>pending.push(()=>resolve(file.bytes.slice(start,end).buffer)))};}},8);
 const first=reader.read({offset:0,size:4});pending.shift()();assert.deepEqual(await first,file.bytes.slice(0,4));
 const miss=reader.read({offset:32,size:4});
 assert.deepEqual(await reader.read({offset:4,size:4}),file.bytes.slice(4,8),'cache hit while miss is in flight');
 await assert.rejects(reader.read({offset:-1,size:4}),/outside.*safety/);
 pending.shift()();assert.deepEqual(await miss,file.bytes.slice(32,36));
 assert.deepEqual(await reader.read({offset:36,size:4}),file.bytes.slice(36,40));
 assert.equal(reader.getDiagnostics().readOperations,2);assert.equal(reader.getDiagnostics().cacheHits,2);
});

test('concurrent large-file prepare calls share each read and retry after failure',async()=>{
 let reads=0,pending=[];
 const size=SMALL_FILE_PRELOAD_BYTES*2,tracks=[{samples:[{offset:8,size:4}]}];
 const input=createMovieInput({size,slice(a,b){reads++;return {arrayBuffer:()=>new Promise((resolve,reject)=>pending.push(()=>reads===1?reject(new Error('Transient chunk error')):resolve(new ArrayBuffer(b-a))))};}},tracks);
 try{
  const first=Promise.allSettled([input.prepare(),input.prepare()]);
  await new Promise(r=>setImmediate(r));assert.equal(reads,1);
  pending.shift()();
  const failed=await first;assert.ok(failed.every(r=>r.status==='rejected'));
  const second=Promise.all([input.prepare(),input.prepare()]);
  await new Promise(r=>setImmediate(r));assert.equal(reads,2);
  const chunks=SMALL_FILE_PRELOAD_BYTES/LARGE_FILE_CHUNK_BYTES;
  for(let i=0;i<chunks;i++){assert.equal(pending.length,1);pending.shift()();await new Promise(r=>setImmediate(r));}
  await second;assert.equal(reads,1+chunks);
  assert.equal(input.getInputState().preparing,false);
 }finally{input.close();}
});

test('canceling a standby preparation lets the running read settle and starts no other',async()=>{
 const pending=[],starts=[],size=SMALL_FILE_PRELOAD_BYTES*2,tracks=[{samples:[{offset:8,size:4}]}];
 const input=createMovieInput({size,slice(a,b){starts.push(a);return {arrayBuffer:()=>new Promise(resolve=>pending.push(()=>resolve(new ArrayBuffer(b-a))))};}},tracks);
 const settle=()=>new Promise(r=>setImmediate(r)),abort=new AbortController();
 try{
  let outcome=null;const job=input.prepare(abort.signal).then(()=>'ready',error=>error.name).then(value=>outcome=value);
  await settle();pending.shift()();await settle();assert.deepEqual(starts,[0,LARGE_FILE_CHUNK_BYTES]);
  abort.abort();await settle();assert.equal(outcome,null,'the preload slot stays taken while its read is running');
  pending.shift()();await job;await settle();
  assert.equal(outcome,'AbortError');assert.equal(starts.length,2);assert.equal(input.getReadDiagnostics()[0].activeReads,0);
  await assert.rejects(input.prepare(abort.signal),{name:'AbortError'});assert.equal(starts.length,2);
 }finally{input.close();}
});
