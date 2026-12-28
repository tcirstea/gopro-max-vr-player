import {test} from 'node:test';
import assert from 'node:assert/strict';
import {demuxNative,hevcCodec} from '../src/native-demux.js';
import {createNativePlayer} from '../src/native-player.js';
const box=(type,...parts)=>{const p=Buffer.concat(parts),h=Buffer.alloc(8);h.writeUInt32BE(p.length+8);h.write(type,4);return Buffer.concat([h,p]);};
const words=(...values)=>{const b=Buffer.alloc(values.length*4);values.forEach((v,i)=>b.writeUInt32BE(v,i*4));return b;};
function fixture({offset=8,ctts=false,width=4096,counts=[3,2],stts=counts.map(n=>[[n,40]])}={}){
 const hvcc=Buffer.alloc(23);hvcc[0]=1;hvcc[1]=1;hvcc[2]=0x60;hvcc[12]=153;
 function track(runs){const count=runs.reduce((n,[c])=>n+c,0),h=Buffer.alloc(12);h.write('vide',8);const entry=Buffer.alloc(78);entry.writeUInt16BE(width,24);entry.writeUInt16BE(1344,26);
 return box('trak',box('mdia',box('hdlr',h),box('mdhd',words(0,0,0,1000,runs.reduce((n,[c,d])=>n+c*d,0))),box('minf',box('stbl',box('stsd',words(0,1),box('hvc1',entry,box('hvcC',hvcc))),box('stsz',words(0,1,count)),box('stts',words(0,runs.length,...runs.flat())),box('stss',words(0,1,1)),box('stsc',words(0,1,1,count,1)),box('stco',words(0,1,offset)),...(ctts?[box('ctts',words(0,1,count,1))]:[])))));}
 return new File([box('mdat',Buffer.alloc(Math.max(...stts.map(runs=>runs.reduce((n,[c])=>n+c,0))))),box('moov',...stts.map(track))],'sample.360');
}
test('native sample tables preserve byte positions and microsecond timestamps',async()=>{const d=await demuxNative(fixture());assert.equal(d.duration,.08);assert.equal(d.tracks[0].config.codec,'hvc1.1.6.L153');assert.deepEqual(d.tracks[0].samples.map(s=>[s.offset,s.timestamp,s.duration,s.key]),[[8,0,40000,true],[9,40000,40000,false],[10,80000,40000,false]]);assert.equal((await d.read(d.tracks[0].samples[0])).byteLength,1);});
test('rejects invalid offsets, unsupported dimensions and reordered timestamps',async()=>{await assert.rejects(demuxNative(fixture({offset:999999})),/outside/);await assert.rejects(demuxNative(fixture({ctts:true})),/Reordered/);await assert.rejects(demuxNative(fixture({width:12})),/4096/);});
test('HEVC profile, tier, compatibility bit order and constraints codec string',()=>{const b=new Uint8Array(23);b[0]=1;b[1]=0x61;b[2]=0x60;b[6]=0xb0;b[12]=153;assert.equal(hevcCodec(b),'hvc1.A1.6.H153.B0');assert.throws(()=>hevcCodec(new Uint8Array(4)),/Invalid/);});
test('dual decoder pairs timestamps, stops at common duration, seeks and closes frames',async()=>{
 const saved={};for(const k of ['isSecureContext','VideoDecoder','EncodedVideoChunk','requestAnimationFrame','cancelAnimationFrame'])saved[k]=globalThis[k];
 const frames=[],presented=[];let callback;
 class FakeDecoder{static async isConfigSupported(config){return {supported:true,config};}constructor(opts){this.opts=opts;this.state='unconfigured';}configure(){this.state='configured';}decode(chunk){queueMicrotask(()=>{if(this.state==='closed')return;const f={timestamp:chunk.timestamp,duration:chunk.duration,closed:false,close(){this.closed=true;}};frames.push(f);this.opts.output(f);});}async flush(){}close(){this.state='closed';}}
 Object.assign(globalThis,{isSecureContext:true,VideoDecoder:FakeDecoder,EncodedVideoChunk:class{constructor(x){Object.assign(this,x);}},requestAnimationFrame:cb=>{callback=cb;return 1;},cancelAnimationFrame:()=>{}});
 try{const p=await createNativePlayer(fixture(),{onFrames:(a,b)=>{assert.equal(a.timestamp,b.timestamp);presented.push(a.timestamp);},onError:e=>{throw e;}});await new Promise(r=>setImmediate(r));callback(performance.now());assert.deepEqual(presented,[0]);p.play();const now=performance.now();callback(now);callback(now+100);assert.equal(p.playing,false);assert.deepEqual(presented,[0,40000]);p.seek(.04);await new Promise(r=>setImmediate(r));callback(performance.now());assert.equal(presented.at(-1),40000);p.close();assert.ok(frames.every(f=>f.closed));}finally{Object.assign(globalThis,saved);}
});
test('native unsupported codec fails before allocating decoders',async()=>{
 const secure=globalThis.isSecureContext,decoder=globalThis.VideoDecoder;
 try{globalThis.isSecureContext=true;globalThis.VideoDecoder=class{static async isConfigSupported(){return {supported:false};}constructor(){assert.fail('Decoder must not be allocated');}};await assert.rejects(createNativePlayer(fixture(),{onFrames(){}}),/cannot decode/);}finally{globalThis.isSecureContext=secure;globalThis.VideoDecoder=decoder;}
});
test('native partial decoder configuration failure releases allocated resources',async()=>{
 const secure=globalThis.isSecureContext,decoder=globalThis.VideoDecoder;let allocations=0,closed=0;
 try{globalThis.isSecureContext=true;globalThis.VideoDecoder=class{static async isConfigSupported(){return {supported:true};}constructor(){this.state='unconfigured';allocations++;}configure(){if(allocations===2)throw new Error('Hardware exhausted');this.state='configured';}close(){this.state='closed';closed++;}};await assert.rejects(createNativePlayer(fixture(),{onFrames(){}}),/Hardware exhausted/);assert.equal(closed,2);}finally{globalThis.isSecureContext=secure;globalThis.VideoDecoder=decoder;}
});
test('decoder backpressure bounds retained inputs even if codec never emits',async()=>{
 const saved={};for(const k of ['isSecureContext','VideoDecoder','EncodedVideoChunk','requestAnimationFrame','cancelAnimationFrame'])saved[k]=globalThis[k];const counts=[];
 class Decoder{static async isConfigSupported(){return {supported:true};}constructor(){this.i=counts.length;counts.push(0);this.state='configured';}configure(){}decode(){counts[this.i]++;}close(){this.state='closed';}async flush(){}}
 Object.assign(globalThis,{isSecureContext:true,VideoDecoder:Decoder,EncodedVideoChunk:class{},requestAnimationFrame:()=>1,cancelAnimationFrame:()=>{}});
 try{const p=await createNativePlayer(fixture({counts:[40,40]}),{onFrames(){}});await new Promise(r=>setImmediate(r));assert.deepEqual(counts,[24,24]);p.close();}finally{Object.assign(globalThis,saved);}
});

// Simulates codecs whose requests dequeue immediately but outputs are held by
// the hardware until a batch is available (unlike immediate-output mocks).
async function delayedHarness(run,{initialTime=0,file=fixture({counts:[100,100]}),movie=null,skip=()=>false,durations=true}={}){
 const keys=['isSecureContext','VideoDecoder','EncodedVideoChunk','requestAnimationFrame','cancelAnimationFrame'];
 const saved=Object.fromEntries(keys.map(k=>[k,globalThis[k]]));
 const decoders=[],allFrames=[],presented=[];let callback;
 class Decoder{
  static async isConfigSupported(){return {supported:true};}
  constructor(opts){this.opts=opts;this.state='configured';this.chunks=[];this.decodeQueueSize=0;this.track=decoders.push(this)-1&1;}
  configure(){} decode(chunk){this.chunks.push(chunk);}
  emit(count=Infinity){for(const chunk of this.chunks.splice(0,count)){if(skip(this.track,chunk.timestamp))continue;const f={timestamp:chunk.timestamp,duration:durations?chunk.duration:null,closed:false,close(){this.closed=true;}};allFrames.push(f);this.opts.output(f);}}
  async flush(){this.emit();} close(){this.state='closed';}
 }
 Object.assign(globalThis,{isSecureContext:true,VideoDecoder:Decoder,EncodedVideoChunk:class{constructor(x){Object.assign(this,x);}},requestAnimationFrame:cb=>{callback=cb;return 1;},cancelAnimationFrame:()=>{}});
 const settle=()=>new Promise(r=>setImmediate(r));
 let p;
 try{p=await createNativePlayer(file,{initialTime,preparedMovie:movie,onFrames:(a,b)=>{assert.equal(a.timestamp,b.timestamp);presented.push(a.timestamp);}});await settle();await run({p,decoders,allFrames,presented,tick:n=>callback(n),settle});}
 finally{p?.close();assert.ok(allFrames.every(f=>f.closed));Object.assign(globalThis,saved);}
}
test('delayed outputs beyond eight inputs can progress; only one paired upload per animation frame',async()=>{
 await delayedHarness(async({p,decoders,presented,tick,settle})=>{
  assert.deepEqual(decoders.map(d=>d.chunks.length),[24,24]);
  decoders.forEach(d=>d.emit(12));await settle();tick(0);assert.deepEqual(presented,[0]);
  p.play();tick(10);tick(110);assert.equal(presented.length,2);assert.equal(presented.at(-1),80000);
  assert.equal(p.getDiagnostics().counters.droppedPairs,1);
 });
});
test('decoder starvation freezes clock and never falsely reaches end; resumes without skipping footage',async()=>{
 await delayedHarness(async({p,decoders,presented,tick,settle})=>{
  decoders.forEach(d=>d.emit(4));await settle();tick(0);p.play();tick(1);tick(101);tick(201);
  const before=p.getDiagnostics();assert.equal(before.state.buffering,true);assert.ok(before.state.mediaClock<.2);
  for(let n=301;n<10000;n+=100)tick(n);
  assert.equal(p.playing,true);assert.equal(p.getDiagnostics().state.mediaClock,before.state.mediaClock);
  // One decoder alone must not cause a mismatched upload or advance time.
  decoders[0].emit(4);await settle();tick(10001);assert.equal(p.getDiagnostics().state.buffering,true);
  decoders[1].emit(4);await settle();tick(10101);
  assert.equal(p.getDiagnostics().state.buffering,false);assert.equal(presented.at(-1),160000);
  assert.ok(p.getDiagnostics().state.mediaClock<.2);
 });
});
test('seeking while playing rebuffers and stale decoder output is closed',async()=>{
 await delayedHarness(async({p,decoders,allFrames,tick,settle})=>{
  p.play();p.seek(1);const old=decoders.slice(0,2);old.forEach(d=>d.emit());await settle();
  assert.ok(allFrames.every(f=>f.closed));tick(10000);assert.equal(p.getDiagnostics().state.mediaClock,1);
  p.pause();assert.equal(p.getDiagnostics().state.buffering,false);
 });
});
test('a paused seek to the end shows the final pair, then the first Play replays from zero',async()=>{
 await delayedHarness(async({p,decoders,presented,tick,settle})=>{
  p.seek(p.duration);
  for(let i=0;i<10&&!presented.length;i++){await settle();decoders.slice(-2).forEach(d=>d.emit());tick(i);}
  assert.equal(p.playing,false);assert.equal(presented.at(-1),3960000);
  p.play();assert.equal(p.playing,true);assert.equal(p.currentTime,0);
 });
});
test('batched decode drains to actual final pair, then replay starts from zero',async()=>{
 await delayedHarness(async({p,decoders,presented,tick,settle})=>{
  p.play();
  for(let now=0;now<7000&&p.playing;now+=40){decoders.slice(0,2).forEach(d=>d.emit(4));await settle();tick(now);}
  assert.equal(p.playing,false);assert.equal(p.getDiagnostics().state.currentTime,4);
  assert.equal(presented.at(-1),3960000);
  tick(7500);assert.equal(p.getDiagnostics().state.mediaClock,4,'EOF remains at the end on later paused ticks');
  p.play();assert.equal(p.playing,true);assert.equal(p.getDiagnostics().state.mediaClock,0);
  await settle();decoders.slice(2).forEach(d=>d.emit(4));await settle();tick(8000);
  assert.equal(presented.at(-1),0);
 });
});

// Only complete pairs are shown. A tail without partners holds the last pair,
// even when the other track has more pictures left than its buffers can take.
for(const [name,options,lastPair] of [
 ['a track holding its last picture for two frames',{file:fixture({stts:[[[100,40]],[[98,40],[1,80]]]})},3920000],
 ['a track holding its last picture for forty frames',{file:fixture({stts:[[[60,40],[1,1600]],[[100,40]]]})},2400000],
 ['one skipped final picture',{skip:(track,time)=>track===1&&time===3960000},3920000],
 ['nine skipped final pictures',{skip:(track,time)=>track===0&&time>=3640000},3600000],
 ['output without frame durations',{file:fixture({stts:[[[80,50]],[[80,50]]]}),durations:false},3950000]
])test(`playback ends once and on time after ${name}`,async()=>{
 await delayedHarness(async({p,decoders,presented,tick,settle})=>{
  let now=0,clock=0;p.play();
  for(;now<9000&&p.playing;now+=40){decoders.forEach(d=>d.emit(4));await settle();tick(now);const next=p.getDiagnostics().state.mediaClock;assert.ok(next>=clock&&next-clock<=.0400001,'the clock neither jumps nor stops');clock=next;}
  const d=p.getDiagnostics();assert.equal(p.playing,false);assert.equal(d.state.buffering,false);assert.equal(d.state.currentTime,4);
  assert.ok(now>=4000&&now<4400,`ended after ${now} ms`);assert.equal(d.counters.bufferingEvents,1,'only initial startup buffers');assert.equal(presented.at(-1),lastPair);
  p.play();assert.equal(p.playing,true);assert.equal(p.getDiagnostics().state.mediaClock,0,'replay restarts');
 },options);
});
test('a finished track never ends the clip while its partner is still flushing the last pictures',async()=>{
 await delayedHarness(async({p,decoders,presented,tick,settle})=>{
  let finish;decoders[1].flush=()=>new Promise(resolve=>finish=()=>{decoders[1].emit();resolve();});p.play();let now=0;
  for(;now<9000&&!finish;now+=40){decoders.forEach(d=>d.emit(4));await settle();tick(now);}
  // Track 0 has delivered everything. Track 1 has accepted, not returned, its tail.
  for(const end=now+5000;now<end;now+=40){decoders[0].emit();await settle();tick(now);}
  const held=p.getDiagnostics();assert.deepEqual(held.tracks.map(t=>t.done),[true,false]);assert.ok(held.tracks[1].pending>0);
  assert.equal(p.playing,true);assert.equal(held.state.buffering,true);assert.ok(held.state.mediaClock<4);
  finish();for(let i=0;i<200&&p.playing;i++,now+=40){await settle();tick(now);}
  assert.equal(p.playing,false);assert.equal(p.getDiagnostics().state.currentTime,4);assert.equal(presented.at(-1),3960000);
  assert.equal(p.getDiagnostics().counters.unpairedFrames,0);assert.equal(presented.length+p.getDiagnostics().counters.droppedPairs,100,'no pair is lost');
 });
});

for(const [name,skip] of [['every tenth picture of track 0',(track,time)=>track===0&&time/40000%10===5],['twenty consecutive pictures of track 1, repeatedly',(track,time)=>track===1&&time/40000%60>=40]])test(`skipping ${name} never exhausts the in-flight budget`,async()=>{
 await delayedHarness(async({p,decoders,presented,tick,settle})=>{
  let now=0;p.play();
  for(;now<30000&&p.playing;now+=40){decoders.forEach(d=>d.emit(4));await settle();tick(now);assert.ok(decoders.every(d=>d.chunks.length<=24));}
  const d=p.getDiagnostics(),lost=d.tracks.map((_,track)=>Array.from({length:600},(_,i)=>skip(track,i*40000)).filter(Boolean).length);
  assert.equal(p.playing,false,`stalled at ${d.state.mediaClock}`);assert.equal(d.state.currentTime,24);
  assert.ok(presented.every(time=>!skip(0,time)&&!skip(1,time)));assert.ok(d.tracks.every(t=>t.maxInFlight<=24));
  assert.deepEqual(d.tracks.map(t=>[t.submitted,t.decoded,t.skipped,t.pending]),lost.map(n=>[600,600-n,n,0]),'every input is accounted for');
 },{file:fixture({counts:[600,600]}),skip});
});
test('repeated and zero-duration timestamps keep an exact in-flight count',async()=>{
 const movie=await demuxNative(fixture({counts:[100,100]}));for(const track of movie.tracks)track.samples.forEach((s,i)=>{s.timestamp=(i>>1)*80000;s.duration=i&1?80000:0;});
 await delayedHarness(async({decoders,p,settle})=>{
  for(let i=0;i<6;i++){decoders.forEach(d=>d.emit(1));await settle();const {tracks}=p.getDiagnostics();
   assert.deepEqual(tracks.map(t=>t.pending),decoders.map(d=>d.chunks.length));assert.ok(tracks.every(t=>t.pending+t.bufferedFrames<=24&&!t.skipped));}
 },{movie});
});

test('decoder failure releases input and cannot be revived by seek or play',async()=>{
 await delayedHarness(async({p,decoders})=>{
  p.play();decoders[0].opts.error(new Error('Decode failed'));
  const before=p.getDiagnostics();assert.equal(before.state.failed,true);assert.equal(before.state.playing,false);
  assert.ok(before.input.every(i=>i.cachedBytes===0));
  p.seek(1);p.play();assert.equal(p.getDiagnostics().state.failed,true);assert.equal(p.playing,false);
  assert.equal(p.getDiagnostics().counters.seeks,before.counters.seeks);assert.equal(decoders.length,2);
 });
});

// A >64 MiB container backed only by its tiny header/metadata. Payload reads
// are delayed explicitly, so lifecycle tests exercise the real chunked path
// without camera footage or allocating a complete large recording.
async function largeFixture(){
 const small=new Uint8Array(await fixture({counts:[100,100]}).arrayBuffer());
 const moov=small.slice(new DataView(small.buffer).getUint32(0)),mdatBytes=128*1024*1024;
 const header=new Uint8Array(8);new DataView(header.buffer).setUint32(0,mdatBytes);header.set([109,100,97,116],4);
 const pending=[],reads=[];
 return {size:mdatBytes+moov.length,pending,reads,slice(start,end){return {arrayBuffer(){
  const produce=()=>{const data=new Uint8Array(end-start);for(const [offset,bytes] of [[0,header],[mdatBytes,moov]]){const a=Math.max(start,offset),b=Math.min(end,offset+bytes.length);if(b>a)data.set(bytes.subarray(a-offset,b-offset),a-start);}return data.buffer;};
  if(end-start<1024*1024)return Promise.resolve(produce());
  reads.push([start,end]);return new Promise(resolve=>pending.push(()=>resolve(produce())));
 }};}};
}
test('large-file player cancels seek reads before decoding and bounds raw I/O across rapid seeks',async()=>{
 const keys=['isSecureContext','VideoDecoder','EncodedVideoChunk','requestAnimationFrame','cancelAnimationFrame'];
 const saved=Object.fromEntries(keys.map(k=>[k,globalThis[k]])),decoders=[];let callback;
 class Decoder{static async isConfigSupported(){return {supported:true};}constructor(){this.state='configured';this.chunks=[];decoders.push(this);}configure(){}decode(chunk){this.chunks.push(chunk);}close(){this.state='closed';}async flush(){}}
 Object.assign(globalThis,{isSecureContext:true,VideoDecoder:Decoder,EncodedVideoChunk:class{constructor(x){Object.assign(this,x);}},requestAnimationFrame:cb=>{callback=cb;return 1;},cancelAnimationFrame:()=>{}});
 const settle=()=>new Promise(resolve=>setImmediate(resolve));let player;
 try{
  const file=await largeFixture();player=await createNativePlayer(file,{onFrames(){assert.fail('No fake decoder output should be rendered');}});await settle();
  assert.equal(player.getDiagnostics().version,8);assert.equal(player.getDiagnostics().inputState.strategy,'chunked-prefetch');
  assert.equal(file.pending.length,1,'both tracks share the demand chunk');
  for(let i=0;i<20;i++){player.seek((i%4)*.2);await settle();}
  assert.equal(file.reads.length,2,'uncancelable old reads cap new allocations');
  assert.ok(decoders.every(decoder=>!decoder.chunks.length));
  file.pending.splice(0).forEach(finish=>finish());await settle();
  assert.equal(file.pending.length,1,'only the newest generation starts after stale reads drain');
  file.pending.shift()();await settle();callback(100);
  assert.ok(decoders.slice(0,-2).every(decoder=>!decoder.chunks.length),'stale bytes never reach old decoders');
  assert.deepEqual(decoders.slice(-2).map(decoder=>decoder.chunks.length),[24,24]);
  const stats=player.getDiagnostics().input[0];assert.ok(stats.maxReservedBytes<=256*1024*1024);assert.equal(stats.maxActiveReads,2);assert.equal(stats.discardedReads,2);
  player.close();assert.equal(player.getDiagnostics().input[0].cachedBytes,0);
 }finally{player?.close();Object.assign(globalThis,saved);}
});

test('large-file unsupported codec never starts compressed payload preparation',async()=>{
 const secure=globalThis.isSecureContext,decoder=globalThis.VideoDecoder;
 try{globalThis.isSecureContext=true;globalThis.VideoDecoder=class{static async isConfigSupported(){return {supported:false};}};const file=await largeFixture();await assert.rejects(createNativePlayer(file,{onFrames(){}}),/cannot decode/);assert.equal(file.reads.length,0);}
 finally{globalThis.isSecureContext=secure;globalThis.VideoDecoder=decoder;}
});

test('a prepared native movie is adopted without re-reading its file or allocating standby decoders',async()=>{
 const saved={isSecureContext:globalThis.isSecureContext,VideoDecoder:globalThis.VideoDecoder,EncodedVideoChunk:globalThis.EncodedVideoChunk,cancelAnimationFrame:globalThis.cancelAnimationFrame};let count=0;
 class Decoder{static async isConfigSupported(){return {supported:true};}constructor(){count++;this.state='configured';}configure(){}decode(){}async flush(){}close(){this.state='closed';}}
 const movie=await demuxNative(fixture());await movie.prepare();assert.equal(count,0);
 Object.assign(globalThis,{isSecureContext:true,VideoDecoder:Decoder,EncodedVideoChunk:class{},cancelAnimationFrame(){}});
 try{
  const player=await createNativePlayer({size:1,slice(){assert.fail('Prepared movie should bypass file parsing');}},{preparedMovie:movie,autoTick:false,onFrames(){}});
  assert.equal(count,2);await new Promise(resolve=>setImmediate(resolve));assert.equal(movie.getReadDiagnostics()[0].readOperations,1);player.close();assert.equal(movie.getReadDiagnostics()[0].cachedBytes,0);
 }finally{Object.assign(globalThis,saved);movie.close();}
});
test('unsupported WebCodecs or codec closes a transferred native movie',async()=>{
 const secure=globalThis.isSecureContext,decoder=globalThis.VideoDecoder;
 try{for(const supportedContext of [false,true]){
  const movie=await demuxNative(fixture());await movie.prepare();globalThis.isSecureContext=supportedContext;globalThis.VideoDecoder=class{static async isConfigSupported(){return {supported:false};}constructor(){assert.fail('Cannot allocate unsupported decoder');}};
  await assert.rejects(createNativePlayer({}, {preparedMovie:movie,onFrames(){}}),/secure context|cannot decode/);assert.equal(movie.getReadDiagnostics()[0].cachedBytes,0);
 }}finally{globalThis.isSecureContext=secure;globalThis.VideoDecoder=decoder;}
});


test('native clock getter follows natural playback and stays exact while paused or buffering',async()=>{
 await delayedHarness(async({p,decoders,tick,settle})=>{
  decoders.forEach(d=>d.emit(12));await settle();tick(0);p.play();tick(1);tick(101);
  assert.equal(p.currentTime,.1);assert.equal(p.getDiagnostics().state.currentTime,.08);
  p.pause();assert.equal(p.currentTime,.1);tick(10000);assert.equal(p.currentTime,.1);
  p.seek(1.234);assert.equal(p.currentTime,1.234);p.play();tick(10001);assert.equal(p.currentTime,1.234);
 });
});
test('native initial offset starts paired decoding at requested time without an extra seek or autoplay',async()=>{
 await delayedHarness(async({p,decoders,tick,settle,presented})=>{
  assert.equal(p.playing,false);assert.equal(p.currentTime,1.234);assert.equal(p.getDiagnostics().counters.seeks,1);
  for(let i=0;i<5&&!presented.length;i++){decoders.forEach(d=>d.emit());await settle();tick(i);}
  assert.equal(presented[0],1200000);assert.equal(p.currentTime,1.234);assert.equal(p.playing,false);
 },{initialTime:1.234});
});

test('missing VideoFrame duration uses exact demuxed sample duration for seek filtering and playback',async()=>{
 // 60fps (~16.67ms): seeking to 25ms must drop frame 0 (ends at 16.67ms) rather than keeping it via a 33.37ms fallback.
 const fps60=fixture({stts:[[[60,16]],[[60,16]]]});
 await delayedHarness(async({decoders,presented,tick,settle})=>{
  decoders.forEach(d=>d.emit(4));await settle();tick(0);
  assert.equal(presented[0],16000);
 },{file:fps60,initialTime:.025,durations:false});
});

test('duplicate decoder output timestamp does not desync in-flight tracking',async()=>{
 const keys=['isSecureContext','VideoDecoder','EncodedVideoChunk','requestAnimationFrame','cancelAnimationFrame'];
 const saved=Object.fromEntries(keys.map(k=>[k,globalThis[k]])),decoders=[],frames=[],presented=[];
 class Decoder{
  static async isConfigSupported(){return {supported:true};}
  constructor(opts){this.opts=opts;this.state='configured';this.chunks=[];decoders.push(this);}
  configure(){} decode(chunk){this.chunks.push(chunk);}
  emitDupFirst(){const c=this.chunks.shift();for(let i=0;i<2;i++){const f={timestamp:c.timestamp,duration:null,closed:false,close(){this.closed=true;}};frames.push(f);this.opts.output(f);}}
  emitNext(){const c=this.chunks.shift();const f={timestamp:c.timestamp,duration:null,closed:false,close(){this.closed=true;}};frames.push(f);this.opts.output(f);}
  async flush(){} close(){this.state='closed';}
 }
 Object.assign(globalThis,{isSecureContext:true,VideoDecoder:Decoder,EncodedVideoChunk:class{constructor(x){Object.assign(this,x);}},requestAnimationFrame:()=>1,cancelAnimationFrame(){}});
 let p;const settle=()=>new Promise(r=>setImmediate(r));
 try{
  p=await createNativePlayer(fixture({counts:[30,30]}),{autoTick:false,onFrames(a,b){presented.push(a.timestamp);}});await settle();
  decoders.forEach(d=>d.emitDupFirst());await settle();
  decoders.forEach(d=>d.emitNext());await settle();
  const tracks=p.getDiagnostics().tracks;
  assert.deepEqual(tracks.map(t=>t.pending),decoders.map(d=>d.chunks.length));
  assert.deepEqual(tracks.map(t=>t.skipped),[0,0]);
  p.advance(0);assert.deepEqual(presented,[0]);
 }finally{p?.close();assert.ok(frames.every(f=>f.closed));Object.assign(globalThis,saved);}
});

test('paused seek presents the first available pair even when past desired + 2ms',async()=>{
 await delayedHarness(async({decoders,presented,tick,settle})=>{
  decoders.forEach(d=>d.emit(4));await settle();tick(0);
  assert.deepEqual(presented,[40000]);
  tick(100);assert.deepEqual(presented,[40000]);
 },{skip:(_,time)=>time===0});
});

test('failure closes shown frames, cancels rAF, suppresses duplicate startup onError, and guards methods',async()=>{
 const keys=['isSecureContext','VideoDecoder','EncodedVideoChunk','requestAnimationFrame','cancelAnimationFrame'];
 const saved=Object.fromEntries(keys.map(k=>[k,globalThis[k]]));
 // Startup configure failure rejects without firing onError.
 let startupErrors=0,allocations=0;
 Object.assign(globalThis,{isSecureContext:true,VideoDecoder:class{static async isConfigSupported(){return {supported:true};}constructor(){this.state='unconfigured';allocations++;}configure(){if(allocations===2)throw new Error('Init fail');this.state='configured';}close(){this.state='closed';}},EncodedVideoChunk:class{},requestAnimationFrame:()=>1,cancelAnimationFrame(){}});
 try{await assert.rejects(createNativePlayer(fixture(),{onFrames(){},onError(){startupErrors++;}}),/Init fail/);assert.equal(startupErrors,0);}finally{Object.assign(globalThis,saved);}
 // Runtime failure closes shown frames, cancels rAF, stops rescheduling, and guards pause/setMuted/setAudioMode.
 const decoders=[],frames=[];let callback,rafCount=0,canceled=0,errors=0,states=0;
 class Decoder{static async isConfigSupported(){return {supported:true};}constructor(o){this.o=o;this.state='configured';this.chunks=[];decoders.push(this);}configure(){}decode(c){this.chunks.push(c);}emit(n=1){for(const c of this.chunks.splice(0,n)){const f={timestamp:c.timestamp,duration:c.duration,closes:0,close(){this.closes++;}};frames.push(f);this.o.output(f);}}async flush(){}close(){this.state='closed';}}
 Object.assign(globalThis,{isSecureContext:true,VideoDecoder:Decoder,EncodedVideoChunk:class{constructor(x){Object.assign(this,x);}},requestAnimationFrame:cb=>{callback=cb;return ++rafCount;},cancelAnimationFrame:id=>{canceled=id;}});
 let p;const settle=()=>new Promise(r=>setImmediate(r));
 try{
  p=await createNativePlayer(fixture({counts:[10,10]}),{onFrames(){},onState(){states++;},onError(){errors++;}});await settle();
  decoders.forEach(d=>d.emit(1));await settle();callback(0);
  assert.equal(frames.length,2);assert.ok(frames.every(f=>f.closes===0));
  const rafBeforeFail=rafCount;
  decoders[0].o.error(new Error('Runtime fail'));
  assert.equal(errors,1);assert.equal(canceled,rafBeforeFail);assert.ok(frames.every(f=>f.closes===1),'shown frames closed on fail');
  const statesAfterFail=states;
  callback(100);assert.equal(rafCount,rafBeforeFail,'failed player does not reschedule rAF');
  p.pause();p.setMuted(false);p.setAudioMode('stereo');
  assert.equal(states,statesAfterFail,'guarded methods do not notify after failure');
 }finally{p?.close();Object.assign(globalThis,saved);}
});

test('onState throwing during tick does not double-close presented frames',async()=>{
 const keys=['isSecureContext','VideoDecoder','EncodedVideoChunk','requestAnimationFrame','cancelAnimationFrame'];
 const saved=Object.fromEntries(keys.map(k=>[k,globalThis[k]])),decoders=[],frames=[];
 class Decoder{static async isConfigSupported(){return {supported:true};}constructor(o){this.o=o;this.state='configured';this.chunks=[];decoders.push(this);}configure(){}decode(c){this.chunks.push(c);}emit(n=1){for(const c of this.chunks.splice(0,n)){const f={timestamp:c.timestamp,duration:c.duration,closes:0,close(){this.closes++;}};frames.push(f);this.o.output(f);}}async flush(){}close(){this.state='closed';}}
 Object.assign(globalThis,{isSecureContext:true,VideoDecoder:Decoder,EncodedVideoChunk:class{constructor(x){Object.assign(this,x);}},requestAnimationFrame:()=>1,cancelAnimationFrame(){}});
 let p,boom=false;const settle=()=>new Promise(r=>setImmediate(r));
 try{
  p=await createNativePlayer(fixture({counts:[10,10]}),{autoTick:false,onFrames(){},onState(){if(boom)throw new Error('UI error');}});await settle();
  decoders.forEach(d=>d.emit(1));await settle();boom=true;
  assert.throws(()=>p.advance(0),/UI error/);
  assert.deepEqual(frames.map(f=>f.closes),[0,0],'presented frames remain open until close/replacement');
  p.close();assert.deepEqual(frames.map(f=>f.closes),[1,1],'close releases presented frames exactly once');
 }finally{p?.close();Object.assign(globalThis,saved);}
});

test('demuxNative validates mdhd, elst playback rate/version, stts safe integers, and ctts version/counts',async()=>{
 const hvcc=Buffer.alloc(23);hvcc[0]=1;hvcc[1]=1;hvcc[2]=0x60;hvcc[12]=153;
 function custom({mdhd,elst,count=2,stts=box('stts',words(0,1,count,40)),ctts,timescale=1000}={}){
  function track(){
   const h=Buffer.alloc(12);h.write('vide',8);const entry=Buffer.alloc(78);entry.writeUInt16BE(4096,24);entry.writeUInt16BE(1344,26);
   const stbl=box('stbl',box('stsd',words(0,1),box('hvc1',entry,box('hvcC',hvcc))),box('stsz',words(0,1,count)),stts,box('stss',words(0,1,1)),box('stsc',words(0,1,1,count,1)),box('stco',words(0,1,8)),...(ctts?[ctts]:[]));
   return box('trak',...(elst?[box('edts',elst)]:[]),box('mdia',box('hdlr',h),mdhd||box('mdhd',words(0,0,0,timescale,80)),box('minf',stbl)));
  }
  return new File([box('mdat',Buffer.alloc(count+4)),box('moov',track(),track())],'sample.360');
 }
 const elstV0=(dur,media,rateInt,rateFrac)=>{const b=Buffer.alloc(20);b.writeUInt32BE(1,4);b.writeUInt32BE(dur,8);b.writeInt32BE(media,12);b.writeInt16BE(rateInt,16);b.writeInt16BE(rateFrac,18);return box('elst',b);};
 // Valid identity edit list passes
 assert.equal((await demuxNative(custom({elst:elstV0(80,0,1,0)}))).tracks.length,2);
 // Empty mdhd, empty elst, elst v2, non-unit elst playback rate
 await assert.rejects(demuxNative(custom({mdhd:box('mdhd')})),/Invalid media timescale/);
 await assert.rejects(demuxNative(custom({elst:box('elst')})),/Truncated edit list/);
 await assert.rejects(demuxNative(custom({elst:box('elst',words(0x02000000,1,0,0,0))})),/edit-list/);
 await assert.rejects(demuxNative(custom({elst:elstV0(80,0,2,0)})),/edit-list/);
 await assert.rejects(demuxNative(custom({elst:elstV0(80,0,1,1)})),/edit-list/);
 // stts timestamp/duration exceeding MAX_SAFE_INTEGER while ticks remain safe
 await assert.rejects(demuxNative(custom({count:3,timescale:1,stts:box('stts',words(0,1,3,0xffffffff))})),/Invalid decoding timestamps/);
 // ctts version > 1, zero sample count entry, mismatched sum
 await assert.rejects(demuxNative(custom({ctts:box('ctts',words(0x02000000,1,2,0))})),/Invalid composition timestamps/);
 await assert.rejects(demuxNative(custom({ctts:box('ctts',words(0,2,0,0,2,0))})),/Invalid composition timestamps/);
 await assert.rejects(demuxNative(custom({ctts:box('ctts',words(0,1,1,0))})),/Invalid composition timestamps/);
});
