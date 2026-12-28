import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createChunkedInput,LARGE_FILE_CHUNK_BYTES,LARGE_FILE_CACHE_CHUNKS} from '../src/chunked-input.js';

const tick=()=>new Promise(resolve=>setImmediate(resolve));
const bytes=(offset,size)=>Uint8Array.from({length:size},(_,i)=>(offset+i)%251);
function source(size=256,{deferred=false,failAt=-1,failOnceAt=-1,truncateAt=-1}={}){
 let failedOnce=false;
 const calls=[],pending=[];
 return {size,calls,pending,slice(start,end){
  assert.ok(start>=0&&end<=size&&end>start,'read stays inside file');
  calls.push([start,end]);
  return {arrayBuffer(){
   const produce=()=>{if(start===failAt||(start===failOnceAt&&!failedOnce)){failedOnce=true;throw new Error('Synthetic storage failure');}return bytes(start,end-start-(start===truncateAt?1:0)).buffer;};
   if(!deferred)return Promise.resolve().then(produce);
   return new Promise((resolve,reject)=>pending.push(()=>{try{resolve(produce());}catch(error){reject(error);}}));
  }};
 },finish(){const batch=pending.splice(0);batch.forEach(done=>done());}};
}
function bounded(input,chunkBytes=16,maxChunks=4){
 const d=input.getDiagnostics();
 assert.ok(d.cachedBytes<=maxChunks*chunkBytes);
 assert.ok(d.reservedBytes<=maxChunks*chunkBytes);
 assert.ok(d.maxReservedBytes<=maxChunks*chunkBytes);
 assert.ok(d.activeReads<=2);assert.ok(d.maxActiveReads<=2);
}

test('concurrent interleaved tracks deduplicate aligned windows and return independent sample bytes',async()=>{
 const file=source(),input=createChunkedInput(file,{chunkBytes:16,maxChunks:4});
 try{
  const [a,b]=await Promise.all([input.read({offset:3,size:4},0),input.read({offset:9,size:4},1)]);
  assert.deepEqual(a,bytes(3,4));assert.deepEqual(b,bytes(9,4));
  assert.equal(file.calls.filter(([start])=>start===0).length,1);
  assert.equal(a.buffer.byteLength,4,'sample must not pin an entire cached chunk');
  assert.equal(b.buffer.byteLength,4);
  a[0]=255;assert.deepEqual(await input.read({offset:3,size:4},0),bytes(3,4),'consumer mutation cannot corrupt cache');
  bounded(input);
 }finally{input.close();}
});

test('samples across chunk boundaries and EOF have exact bytes',async()=>{
 const file=source(53),input=createChunkedInput(file,{chunkBytes:16,maxChunks:4});
 try{
  for(const [offset,size] of [[13,8],[31,16],[48,5],[0,16]])assert.deepEqual(await input.read({offset,size},0),bytes(offset,size));
  assert.ok(file.calls.every(([start,end])=>start%16===0&&end-start<=16));
  bounded(input);
 }finally{input.close();}
});

test('distant tracks progress within the shared memory budget',async()=>{
 const file=source(2048),input=createChunkedInput(file,{chunkBytes:16,maxChunks:4});
 try{
  for(let step=0;step<20;step++){
   const offsets=[step*8,1024+step*8];
   const result=await Promise.all(offsets.map((offset,track)=>input.read({offset,size:8},track,step)));
   result.forEach((data,i)=>assert.deepEqual(data,bytes(offsets[i],8)));bounded(input);
  }
  assert.equal(file.calls.length,new Set(file.calls.map(([start])=>start)).size,'distant-track chunks are not reread through cache thrashing');
  assert.ok(file.calls.length<=22,'20 consumed chunks plus at most one lookahead per track');
 }finally{input.close();}
});

test('sample-table lookahead follows a distant next sample rather than sequential file bytes',async()=>{
 const file=source(1024),tracks=[{samples:[{offset:0,size:4},{offset:512,size:4}]} ,{samples:[{offset:4,size:4},{offset:516,size:4}]}];
 const input=createChunkedInput(file,{chunkBytes:16,maxChunks:4,tracks});
 try{
  await Promise.all([input.read(tracks[0].samples[0],0,0),input.read(tracks[1].samples[0],1,0)]);
  await tick();
  assert.ok(file.calls.some(([start])=>start===512),'next needed distant window prefetched before demand');
  const before=file.calls.filter(([start])=>start===512).length;
  await input.read(tracks[0].samples[1],0,1);
  assert.equal(file.calls.filter(([start])=>start===512).length,before);
  assert.ok(input.getDiagnostics().prefetchReadOperations>0);bounded(input);
 }finally{input.close();}
});

test('reset rejects pending consumers and keeps uncancelable read reservations until completion',{timeout:3000},async()=>{
 const file=source(2048,{deferred:true}),input=createChunkedInput(file,{chunkBytes:16,maxChunks:4});
 try{
  const old=[input.read({offset:0,size:4},0),input.read({offset:1024,size:4},1)];
  const outcomes=old.map(p=>p.then(()=>({resolved:true}),error=>error));
  await tick();assert.ok(input.getDiagnostics().activeReads>0);
  input.reset();
  for(const error of await Promise.all(outcomes))assert.equal(error.name,'AbortError');
  const reserved=input.getDiagnostics().reservedBytes;assert.ok(reserved>0,'physical reads remain budgeted');
  for(let i=0;i<12;i++){
   const pending=input.read({offset:128+i*16,size:4},0).then(()=>null,error=>error);
   input.reset();assert.equal((await pending).name,'AbortError');bounded(input);
  }
  let finished=false,result;
  const latest=input.read({offset:768,size:4},0).then(value=>{finished=true;result=value;});
  for(let i=0;i<12&&!finished;i++){file.finish();await tick();bounded(input);}
  await latest;assert.deepEqual(result,bytes(768,4));
  assert.ok(input.getDiagnostics().discardedReads>0);
 }finally{input.close();file.finish();await tick();}
});

test('close rejects pending reads, discards late results and refuses new consumers',{timeout:3000},async()=>{
 const file=source(256,{deferred:true}),input=createChunkedInput(file,{chunkBytes:16,maxChunks:4});
 const pending=input.read({offset:0,size:4},0).then(()=>null,error=>error);
 await tick();input.close();assert.equal((await pending).name,'AbortError');
 file.finish();await tick();
 assert.equal(input.getDiagnostics().cachedBytes,0);assert.equal(input.getDiagnostics().reservedBytes,0);
 await assert.rejects(input.read({offset:0,size:4},0));
});

test('invalid samples fail before launching storage reads',async()=>{
 const file=source(),input=createChunkedInput(file,{chunkBytes:16,maxChunks:4});
 try{
  for(const sample of [{offset:-1,size:1},{offset:255,size:2},{offset:0,size:0},{offset:NaN,size:1},{offset:0,size:33*1024*1024},{offset:Number.MAX_SAFE_INTEGER,size:1}])await assert.rejects(input.read(sample,0));
  assert.equal(file.calls.length,0);
 }finally{input.close();}
});

test('truncated foreground windows reject rather than returning partial samples',async()=>{
 const file=source(64,{truncateAt:0}),input=createChunkedInput(file,{chunkBytes:16,maxChunks:4});
 try{await assert.rejects(input.read({offset:0,size:4},0),/truncat/i);}finally{input.close();}
});

test('speculative storage failure is retried on demand and only then reported',async()=>{
 const file=source(128,{failAt:64}),tracks=[{samples:[{offset:0,size:4},{offset:64,size:4}]}];
 const input=createChunkedInput(file,{chunkBytes:16,maxChunks:4,tracks});
 try{
  assert.deepEqual(await input.read(tracks[0].samples[0],0,0),bytes(0,4));await tick();
  assert.equal(file.calls.filter(([start])=>start===64).length,1,'speculative read attempted once, not in a retry loop');
  await assert.rejects(input.read(tracks[0].samples[1],0,1),/storage failure/);
  assert.equal(file.calls.filter(([start])=>start===64).length,2,'demand retries the physical read before reporting');
  bounded(input);
 }finally{input.close();}
});

test('transient speculative storage failure does not poison the demanded window',async()=>{
 const file=source(128,{failOnceAt:64}),tracks=[{samples:[{offset:0,size:4},{offset:64,size:4}]}];
 const input=createChunkedInput(file,{chunkBytes:16,maxChunks:4,tracks});
 try{
  assert.deepEqual(await input.read(tracks[0].samples[0],0,0),bytes(0,4));await tick();
  assert.deepEqual(await input.read(tracks[0].samples[1],0,1),bytes(64,4));
  assert.equal(file.calls.filter(([start])=>start===64).length,2);
  bounded(input);
 }finally{input.close();}
});

for(const persistent of [false,true])test(`two readers joining a pending prefetch share one retry after a ${persistent?'persistent':'transient'} failure`,{timeout:3000},async()=>{
 const file=source(32,{deferred:true,...(persistent?{failAt:16}:{failOnceAt:16})});
 const input=createChunkedInput(file,{chunkBytes:16,maxChunks:4});
 try{
  const first=input.read({offset:0,size:4},0);
  await tick();file.pending.shift()();await first;
  // The first reader has already copied part of its sample when the prefetch fails.
  const results=Promise.allSettled([input.read({offset:14,size:8},0),input.read({offset:24,size:4},1)]);
  await tick();file.finish();await tick();
  assert.deepEqual(file.calls,[[0,16],[16,32],[16,32]]);
  const d=input.getDiagnostics();
  assert.equal(d.prefetchReadOperations,1);assert.equal(d.readOperations,3);
  assert.equal(d.activeReads,1);assert.equal(d.reservedBytes,32);assert.equal(d.maxReservedBytes,32);
  file.finish();
  const outcomes=await results;
  if(persistent){
   for(const result of outcomes){assert.equal(result.status,'rejected');assert.match(result.reason.message,/storage failure/);}
  }else{
   assert.deepEqual(outcomes.map(result=>result.value),[bytes(14,8),bytes(24,4)]);
  }
  assert.equal(input.getDiagnostics().activeReads,0);assert.equal(input.getDiagnostics().reservedBytes,persistent?16:32);
  assert.equal(file.calls.length,3,'a failed demand retry must reach both readers without another attempt');
 }finally{input.close();file.finish();await tick();assert.equal(input.getDiagnostics().reservedBytes,0);}
});

test('canceling the only reader of a pending prefetch leaves the retry for a later demand',async()=>{
 const file=source(32,{deferred:true,failOnceAt:16}),input=createChunkedInput(file,{chunkBytes:16,maxChunks:4});
 try{
  const first=input.read({offset:0,size:4},0);
  await tick();file.pending.shift()();await first;
  const canceled=input.read({offset:16,size:4},1);
  input.cancelTrack(1);await assert.rejects(canceled,{name:'AbortError'});
  file.finish();await tick();
  assert.equal(file.calls.length,2);assert.equal(input.getDiagnostics().reservedBytes,16);
  // A second reader can also cancel after the failure but before the retry
  // starts. Track 0 still wants the chunk for lookahead, which must wait.
  const late=input.read({offset:16,size:4},1);
  input.cancelTrack(1);await assert.rejects(late,{name:'AbortError'});await tick();
  assert.equal(file.calls.length,2);
  const next=input.read({offset:16,size:4},0);
  await tick();file.finish();assert.deepEqual(await next,bytes(16,4));
  assert.equal(file.calls.length,3);assert.equal(input.getDiagnostics().canceledReads,2);
 }finally{input.close();file.finish();await tick();}
});

test('synthetic 1200 MiB file is read selectively without whole-file allocation',async()=>{
 const size=Math.round(1200*1024*1024),file=source(size),input=createChunkedInput(file,{chunkBytes:64,maxChunks:4});
 try{
  for(const offset of [0,Math.floor(size/2),size-12])assert.deepEqual(await input.read({offset,size:12},0),bytes(offset,12));
  assert.ok(file.calls.length<20);assert.ok(file.calls.every(([start,end])=>end-start<=64));bounded(input,64);
  assert.equal(input.getInputState().strategy,'chunked-prefetch');
 }finally{input.close();}
});

test('a delayed speculative read does not delay a ready cache hit',{timeout:3000},async()=>{
 const file=source(256,{deferred:true}),input=createChunkedInput(file,{chunkBytes:16,maxChunks:4});
 try{
  const first=input.read({offset:0,size:4},0);
  await tick();file.pending.shift()();assert.deepEqual(await first,bytes(0,4));await tick();
  assert.ok(input.getDiagnostics().activeReads>0,'lookahead remains in flight');
  assert.deepEqual(await input.read({offset:4,size:4},0),bytes(4,4));
  assert.ok(input.getDiagnostics().cacheHits>0);bounded(input);
 }finally{input.close();file.finish();await tick();}
});

test('simultaneous distant boundary crossings fit four reserved windows without deadlock',{timeout:3000},async()=>{
 const file=source(2048,{deferred:true}),input=createChunkedInput(file,{chunkBytes:16,maxChunks:4});
 try{
  let result;
  const pending=Promise.all([input.read({offset:13,size:8},0),input.read({offset:1037,size:8},1)]).then(value=>result=value);
  for(let i=0;i<10&&!result;i++){await tick();file.finish();await tick();bounded(input);}
  await pending;assert.deepEqual(result,[bytes(13,8),bytes(1037,8)]);
  assert.equal(input.getDiagnostics().maxReservedBytes,64);
 }finally{input.close();file.finish();await tick();}
});

test('backward seek and replay reuse ready buffers but discard pending lookahead',{timeout:3000},async()=>{
 const file=source(256,{deferred:true}),input=createChunkedInput(file,{chunkBytes:16,maxChunks:4});
 try{
  const first=input.read({offset:4,size:4},0);await tick();file.finish();await first;await tick();
  input.reset();
  assert.deepEqual(await input.read({offset:0,size:4},0),bytes(0,4));
  assert.equal(file.calls.filter(([start])=>start===0).length,1,'seek reused ready initial chunk');
  file.finish();await tick();
  input.reset();assert.deepEqual(await input.read({offset:4,size:4},1),bytes(4,4));
  assert.equal(file.calls.filter(([start])=>start===0).length,1);bounded(input);
 }finally{input.close();file.finish();await tick();}
});

test('queued demand is scheduled ahead of queued speculation after an active slot opens',{timeout:3000},async()=>{
 const file=source(2048,{deferred:true}),input=createChunkedInput(file,{chunkBytes:16,maxChunks:4,maxConcurrentReads:1});
 try{
  const first=input.read({offset:0,size:4},0);await tick();
  const distant=input.read({offset:1024,size:4},1);await tick();
  assert.deepEqual(file.calls,[[0,16]]);
  file.finish();await first;await tick();
  assert.deepEqual(file.calls[1],[1024,1040],'demand must precede first track speculation');
  file.finish();assert.deepEqual(await distant,bytes(1024,4));bounded(input);
 }finally{input.close();file.finish();await tick();}
});

test('read configuration and concurrent-consumer misuse fail without corrupting existing request',{timeout:3000},async()=>{
 for(const options of [{chunkBytes:0},{maxChunks:3},{maxConcurrentReads:0},{maxConcurrentReads:3}])assert.throws(()=>createChunkedInput(source(),options));
 const file=source(256,{deferred:true}),input=createChunkedInput(file,{chunkBytes:16,maxChunks:4});
 try{
  await assert.rejects(input.read({offset:0,size:1},2));
  const first=input.read({offset:0,size:4},0);
  await assert.rejects(input.read({offset:8,size:4},0),/pending/);
  await tick();file.finish();assert.deepEqual(await first,bytes(0,4));bounded(input);
 }finally{input.close();file.finish();await tick();}
});

test('declared audio consumers share bounds and cannot deadlock on distant crossing packets',{timeout:3000},async()=>{
 const file=source(4096),tracks=Array.from({length:4},(_,track)=>({samples:Array.from({length:12},(_,i)=>({offset:track*768+i*32+13,size:8}))}));
 const input=createChunkedInput(file,{chunkBytes:16,maxChunks:4,tracks});
 try{
  for(let i=0;i<12;i++){
   const data=await Promise.all([0,1,2].map(track=>input.read(tracks[track].samples[i],track,i)));
   data.forEach((value,track)=>assert.deepEqual(value,bytes(tracks[track].samples[i].offset,8)));bounded(input);
  }
  // A formerly unused alternate audio track can replace old-current entries.
  assert.deepEqual(await input.read(tracks[3].samples[0],3,0),bytes(tracks[3].samples[0].offset,8));bounded(input);
 }finally{input.close();}
});

test('telemetry, selected audio and paired video share four slots even across distant chunk boundaries',{timeout:3000},async()=>{
 const file=source(4096),tracks=Array.from({length:5},(_,track)=>({samples:Array.from({length:12},(_,i)=>({offset:track*768+i*32+13,size:8}))}));
 const input=createChunkedInput(file,{chunkBytes:16,maxChunks:4,tracks});
 try{
  for(let i=0;i<12;i++){
   const consumers=[0,1,i<6?2:3,4];
   const data=await Promise.all(consumers.map(track=>input.read(tracks[track].samples[i],track,i)));
   data.forEach((value,n)=>assert.deepEqual(value,bytes(tracks[consumers[n]].samples[i].offset,8)));bounded(input);
  }
 }finally{input.close();}
});

for(const [consumers,maxConcurrentReads] of [[4,2],[4,1],[5,2],[8,2]])test(`${consumers} distant readers that each hold a cached chunk can all cross into the next with ${maxConcurrentReads} read(s)`,{timeout:3000},async()=>{
 const file=source(8192),tracks=Array.from({length:consumers},(_,track)=>({samples:[{offset:track*1024,size:12},{offset:track*1024+12,size:8}]}));
 const input=createChunkedInput(file,{chunkBytes:16,maxChunks:4,maxConcurrentReads,tracks});
 try{
  // Fill the cache with the current chunks of the last four readers.
  for(const [i,track] of tracks.entries())await input.read(track.samples[0],i,0,false);
  let result;Promise.all(tracks.map((track,i)=>input.read(track.samples[1],i,1,false))).then(value=>result=value);
  for(let i=0;i<50&&!result;i++){await tick();bounded(input);}
  assert.ok(result,'readers wait on each other');result.forEach((data,i)=>assert.deepEqual(data,bytes(tracks[i].samples[1].offset,8)));
  if(consumers===4)assert.equal(file.calls.length,8,'no chunk is given up and read again');
 }finally{input.close();}
});

test('a partly copied sample is dropped by a seek or a failed second chunk without corrupting later reads',{timeout:3000},async()=>{
 const file=source(256,{deferred:true,failAt:48}),input=createChunkedInput(file,{chunkBytes:16,maxChunks:4,maxConcurrentReads:1});
 try{
  const crossing=input.read({offset:13,size:8},0).then(()=>null,error=>error);await tick();file.finish();await tick();
  assert.equal(input.getDiagnostics().cachedBytes,16,'the first chunk is already copied');input.reset();assert.equal((await crossing).name,'AbortError');
  let failed;input.read({offset:45,size:8},0).then(()=>null,error=>failed=error);const other=input.read({offset:14,size:8},1);
  for(let i=0;i<10;i++){file.finish();await tick();bounded(input);}
  assert.match(failed.message,/storage failure/);assert.deepEqual(await other,bytes(14,8));
  const after=input.read({offset:13,size:8},0);for(let i=0;i<4;i++){file.finish();await tick();}assert.deepEqual(await after,bytes(13,8));bounded(input);
 }finally{input.close();file.finish();await tick();assert.equal(input.getDiagnostics().reservedBytes,0);}
});

test('canceling the only foreground reader before or after failure settles never poisons a later reader',{timeout:3000},async()=>{
 // Case 1: foreground reader canceled before failure settles (settled() sees !entry.refs and transitions to 'retry').
 const file1=source(64,{deferred:true,failOnceAt:0}),input1=createChunkedInput(file1,{chunkBytes:16,maxChunks:4});
 try{
  const canceled=input1.read({offset:0,size:4},0);await tick();
  input1.cancelTrack(0);await assert.rejects(canceled,{name:'AbortError'});
  file1.finish();
  // Let settled() run before drain(), then immediately issue a new read.
  await Promise.resolve();await Promise.resolve();
  const retry=input1.read({offset:0,size:4},1);
  await tick();file1.finish();
  assert.deepEqual(await retry,bytes(0,4));
  assert.equal(file1.calls.filter(([start])=>start===0).length,2);
 }finally{input1.close();file1.finish();await tick();}
 // Case 2: foreground reader still attached when failure settles (state becomes 'error'), canceled before drain(), new reader arrives before drain().
 const file2=source(64,{deferred:true,failOnceAt:0}),input2=createChunkedInput(file2,{chunkBytes:16,maxChunks:4});
 try{
  const first=input2.read({offset:0,size:4},0);await tick();
  file2.finish();
  await Promise.resolve();await Promise.resolve();
  input2.cancelTrack(0);
  const second=input2.read({offset:0,size:4},1);
  await assert.rejects(first,{name:'AbortError'});
  await tick();file2.finish();
  assert.deepEqual(await second,bytes(0,4));
  assert.equal(file2.calls.filter(([start])=>start===0).length,2);
 }finally{input2.close();file2.finish();await tick();}
});

test('default limits open a clip after a small read, keep 64 MiB of lookahead and stay within 256 MiB',()=>{
 assert.ok(LARGE_FILE_CHUNK_BYTES<=8*1024*1024,'the first picture waits for one whole chunk');
 assert.equal(LARGE_FILE_CHUNK_BYTES*LARGE_FILE_CACHE_CHUNKS,256*1024*1024);
 assert.equal(LARGE_FILE_CHUNK_BYTES*Math.floor(LARGE_FILE_CACHE_CHUNKS/4),64*1024*1024);
});

test('lookahead leaves the disk to a waiting reader, then runs several chunks deep and stops',{timeout:3000},async()=>{
 const file=source(4096,{deferred:true}),input=createChunkedInput(file,{chunkBytes:16,maxChunks:16});
 try{
  const first=input.read({offset:4,size:4},0);await tick();
  assert.deepEqual(file.calls,[[0,16]],'nothing else is read while a picture waits');
  file.finish();assert.deepEqual(await first,bytes(4,4));
  for(let i=0;i<12;i++){await tick();file.finish();}
  assert.deepEqual(file.calls.map(([start])=>start),[0,16,32,48,64],'four chunks ahead, nearest first');bounded(input,16,16);
 }finally{input.close();file.finish();await tick();}
});

test('lookahead of distant tracks fills evenly and follows their sample tables',async()=>{
 const file=source(8192),tracks=[0,1].map(track=>({samples:Array.from({length:200},(_,i)=>({offset:track*4096+i*8,size:8}))}));
 const input=createChunkedInput(file,{chunkBytes:16,maxChunks:12,maxConcurrentReads:1,tracks});
 try{
  await Promise.all(tracks.map((track,i)=>input.read(track.samples[0],i,0)));for(let i=0;i<20;i++)await tick();
  assert.deepEqual(file.calls.map(([start])=>start),[0,4096,16,4112,32,4128,48,4144]);
  // Reading on through both tracks never repeats or skips a chunk.
  for(let i=1;i<200;i++)(await Promise.all(tracks.map((track,t)=>input.read(track.samples[i],t,i)))).forEach((data,t)=>assert.deepEqual(data,bytes(tracks[t].samples[i].offset,8)));
  assert.equal(file.calls.length,new Set(file.calls.map(([start])=>start)).size);assert.equal(file.calls.length,200);bounded(input,16,12);
 }finally{input.close();}
});

test('a demand without free memory gives up the lookahead chunk that is needed last',async()=>{
 const file=source(8192),tracks=[{samples:Array.from({length:40},(_,i)=>({offset:i*16,size:8}))},{samples:[{offset:4096,size:8}]}];
 const input=createChunkedInput(file,{chunkBytes:16,maxChunks:4,lookaheadChunks:3,tracks});
 try{
  await input.read(tracks[0].samples[0],0,0);for(let i=0;i<10;i++)await tick();
  assert.equal(input.getDiagnostics().cachedBytes,64);
  await input.read(tracks[1].samples[0],1,0);
  const before=file.calls.length;await input.read(tracks[0].samples[1],0,1);
  assert.equal(file.calls.slice(0,before).filter(([start])=>start===16).length,1,'the next chunk was kept');bounded(input);
 }finally{input.close();}
});

test('a sample larger than two chunks is assembled within the budget',{timeout:3000},async()=>{
 const file=source(256),input=createChunkedInput(file,{chunkBytes:16,maxChunks:4});
 try{
  assert.deepEqual(await input.read({offset:10,size:50},0),bytes(10,50));bounded(input);
  await assert.rejects(input.read({offset:10,size:80},0),/safety limit/);
 }finally{input.close();}
});

test('a future sample spanning several chunks never pushes lookahead past its limit',async()=>{
 // Seven single-chunk samples follow the first one, then one sample across six chunks.
 const samples=[...Array.from({length:8},(_,i)=>({offset:i*16,size:8})),{offset:8*16,size:6*16}];
 const file=source(1024),input=createChunkedInput(file,{chunkBytes:16,maxChunks:32,lookaheadChunks:8,tracks:[{samples}]});
 try{
  await input.read(samples[0],0,0);for(let i=0;i<30;i++)await tick();
  assert.deepEqual(file.calls.map(([start])=>start/16),[0,1,2,3,4,5,6,7,8],'the current chunk and eight more');
  assert.deepEqual(await input.read(samples[8],0,8),bytes(128,96));bounded(input,16,32);
 }finally{input.close();}
});
