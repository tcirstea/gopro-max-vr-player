import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createNativeAudio,pcm32ToPlanes} from '../src/native-audio.js';
import {createChunkedInput} from '../src/chunked-input.js';
const near=(a,b)=>assert.ok(Math.abs(a-b)<1e-7,`${a} != ${b}`);
const settle=()=>new Promise(resolve=>setImmediate(resolve));
function track({kind='pcm-s32le',mode=kind==='aac'?'stereo':'ambisonic',count=200,duration=count*.01,start=0,inputIndex=2}={}){return {kind,mode,inputIndex,channels:kind==='aac'?2:4,sampleRate:48000,duration,spatial:kind==='aac'?null:{order:1},config:{codec:'mp4a.40.2',sampleRate:48000,numberOfChannels:2},samples:Array.from({length:count},(_,i)=>({offset:i*7680,size:kind==='aac'?4:7680,timestamp:Math.round((start+i*.01)*1e6),duration:10000,frames:480,key:true}))};}
function movie(tracks=[track()],duration=2){const reads=[];return {audioTracks:tracks,duration,reads,async read(s,t,i){reads.push([t,i]);return new Uint8Array(s.size);}};}
// Real packet tables: whole-frame packets whose times are rounded to microseconds.
function packed({rate=48000,chunk=4096,seconds=3,...rest}={}){const count=Math.ceil(seconds*rate/chunk),at=i=>Math.round(i*chunk/rate*1e6);return {...track({count}),sampleRate:rate,duration:count*chunk/rate,samples:Array.from({length:count},(_,i)=>({offset:0,size:chunk*16,frames:chunk,timestamp:at(i),duration:at(i+1)-at(i),key:true})),...rest};}
// Output frames a browser renders for one slice: ceil(start) up to ceil(end).
const frames=(s,rate=48000)=>Math.ceil((s.when+s.duration)*rate-1e-6)-Math.ceil(s.when*rate-1e-6);
async function harness(run,{supported=true,hold=false,configureError=false,panner=true,lose=()=>false}={}){
 const keys=['AudioContext','webkitAudioContext','AudioDecoder','EncodedAudioChunk'],saved=Object.fromEntries(keys.map(k=>[k,globalThis[k]])),contexts=[],decoders=[],data=[];
 const param=()=>({value:0,setValueAtTime(value){this.value=value;}});
 class Node{constructor(type){this.type=type;this.connections=[];this.disconnects=0;for(const k of ['gain','frequency','Q','threshold','knee','ratio','attack','release'])this[k]=param();for(const k of ['position','forward','up'])for(const axis of ['X','Y','Z'])this[k+axis]=param();}connect(...args){this.connections.push(args);}disconnect(){this.disconnects++;}}
 class Context{constructor(){this.currentTime=0;this.state='suspended';this.nodes=[];this.buffers=[];this.sources=[];this.destination={};this.listener=new Node('listener');contexts.push(this);}node(type){const n=new Node(type);this.nodes.push(n);return n;}createGain(){return this.node('gain');}createChannelSplitter(){return this.node('splitter');}createPanner(){if(!panner)throw Error('no HRTF here');return this.node('panner');}createBiquadFilter(){return this.node('filter');}createDynamicsCompressor(){return this.node('limiter');}createBuffer(channels,length,rate){const b={numberOfChannels:channels,length,sampleRate:rate,duration:length/rate,planes:Array.from({length:channels},()=>new Float32Array(length)),copyToChannel(p,c){this.planes[c].set(p);}};this.buffers.push(b);return b;}createBufferSource(){const n=this.node('source');n.start=(when,offset,duration)=>{n.when=when;n.offset=offset;n.duration=duration;};n.stop=()=>{n.stopped=true;};this.sources.push(n);return n;}async resume(){this.state='running';}async close(){this.state='closed';}advance(to){this.currentTime=to;for(const s of this.sources)if(!s.ended&&s.when+s.duration<=to){s.ended=true;s.onended?.();}}}
 class Decoder{static async isConfigSupported(){return {supported};}constructor(options){this.options=options;this.state='unconfigured';this.chunks=[];this.decodeQueueSize=0;decoders.push(this);}configure(){if(configureError)throw Error('configuration failure');this.state='configured';}decode(chunk){if(lose(chunk.timestamp/10000))return;this.chunks.push(chunk);if(!hold)queueMicrotask(()=>this.emit(1));}emit(n=Infinity){for(const chunk of this.chunks.splice(0,n)){const out={numberOfChannels:2,numberOfFrames:480,sampleRate:48000,timestamp:chunk.timestamp,closed:false,copyTo(p){p.fill(.25);},close(){this.closed=true;}};data.push(out);this.options.output(out);}}async flush(){if(!hold)this.emit();}close(){this.state='closed';}}
 Object.assign(globalThis,{AudioContext:Context,webkitAudioContext:undefined,AudioDecoder:Decoder,EncodedAudioChunk:class{constructor(init){Object.assign(this,init);}}});
 const created=[];try{await run({contexts,decoders,data,async create(m=movie(),options){const a=await createNativeAudio(m,options);created.push(a);return a;}});}finally{created.forEach(a=>a.close());Object.assign(globalThis,saved);}
}
test('signed little-endian PCM conversion honors view offset and interleaved channel order',()=>{
 const backing=new Uint8Array(40),bytes=backing.subarray(4,36),v=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);[-2147483648,0,1073741824,2147483647,1,-1,536870912,-536870912].forEach((n,i)=>v.setInt32(i*4,n,true));const p=pcm32ToPlanes(bytes,4,2);near(p[0][0],-1);near(p[2][0],.5);near(p[3][1],-.25);assert.throws(()=>pcm32ToPlanes(bytes.subarray(1),4,2),/Truncated/);
});
test('timestamp scheduling is bounded by available video and master clock freezes through RAF drought',async()=>harness(async({create,contexts})=>{
 const a=await create();await a.unlock();await settle();const c=contexts[0];a.schedule(0,.08);near(a.getDiagnostics().scheduledEnd,.08);assert.ok(c.sources.every(s=>s.when+s.duration<=.100001));
 c.advance(.06);near(a.clock(),.04);c.advance(10);near(a.clock(),.08);a.schedule(a.clock(),.2);near(a.clock(),.08);assert.equal(a.getDiagnostics().underruns,1);assert.ok(c.sources.at(-1).when>=10.02);c.advance(10.04);near(a.clock(),.1);
}));
test('pause/resume reschedules exact retained buffer offset without replaying prior audio',async()=>harness(async({create,contexts})=>{
 const a=await create();await a.unlock();await settle();const c=contexts[0];a.schedule(0,.15);c.advance(.045);near(a.pause(),.025);assert.ok(c.sources.every(s=>s.stopped||s.ended));const before=c.sources.length;c.advance(2);near(a.clock(),.025);a.schedule(.025,.1);const first=c.sources[before];near(first.offset,.005);near(first.when,2.02);assert.equal(frames(first),240);
}));
test('consecutive slices cover every output frame and every media frame exactly once',async()=>{for(const rate of [48000,44100])for(const from of [0,1.23456])await harness(async({create,contexts})=>{
 const a=await create(movie([packed({rate})],3));a.seek(from);await a.unlock();await settle();const c=contexts[0];c.advance(173*128/rate);let ticks=0;
 // 60 Hz ticks against 29.97 fps video, so slice edges fall anywhere inside packets.
 for(;ticks<200&&a.clock()<2.9;ticks++){const at=a.clock();a.schedule(at,Math.round((Math.floor(at*30000/1001)+5)*1001/30000*1e6)/1e6);await settle();c.advance(c.currentTime+Math.round(rate/60/128)*128/rate);}
 const s=c.sources;assert.ok(s.length>100);assert.equal(a.getDiagnostics().underruns,0);
 const packet=x=>c.buffers.indexOf(x.buffer)*4096,media=x=>packet(x)+Math.round(x.offset*rate);
 for(let i=1;i<s.length;i++){
  const [p,n]=[s[i-1],s[i]],start=n.when*rate,end=(p.when+p.duration)*rate;
  assert.ok(Math.abs(start-Math.round(start))<1e-4,`slice ${i} starts between frames at ${start}`);
  assert.equal(Math.ceil(end),Math.round(start),`slice ${i} repeats or drops an output frame`);assert.equal(Math.round(end),Math.round(start));
  assert.equal(media(n)-media(p),Math.round(start)-Math.round(p.when*rate),`slice ${i} jumps in the media`);
 }
});});
test('the clock reaches the exact end of a 29.97 fps clip when its audio is longer',async()=>{for(const count of [59,60,61,62,63])await harness(async({create,contexts})=>{
 const duration=count*1001/30000,a=await create(movie([packed()],duration));await a.unlock();await settle();const c=contexts[0];
 for(let i=0;i<200&&a.clock()<duration-.000002;i++){a.schedule(a.clock(),duration);await settle();c.advance(c.currentTime+.016);}
 // The player ends a clip only within 2 us of its duration; half a frame is 10 us.
 assert.ok(Math.abs(a.clock()-duration)<.000002,`${count} frames: stopped at ${a.clock()} of ${duration}`);
 assert.ok(c.sources.every(s=>(s.when+s.duration-.02)*48000<=Math.round(duration*48000)));
});});
test('mute and unmute change output gain without changing the media clock',async()=>harness(async({create,contexts})=>{
 const a=await create();await a.unlock();await settle();const c=contexts[0];a.schedule(0,.15);c.advance(.07);const before=a.clock();a.setMuted(false);assert.equal(a.state.muted,false);near(a.clock(),before);a.setMuted(true);near(a.clock(),before);assert.equal(c.nodes[0].gain.value,0);
}));
test('short audio ends in timeline silence and edited duration clips actual sources',async()=>harness(async({create,contexts})=>{
 const a=await create(movie([track({count:10,duration:.035})],.2));await a.unlock();await settle();const c=contexts[0];a.schedule(0,.15);assert.ok(c.sources.every(s=>s.when+s.duration<=.055001),'audio may not leak past edit duration');near(a.getDiagnostics().scheduledEnd,.15);c.advance(.17);near(a.clock(),.15);a.schedule(.15,.2);c.advance(.24);near(a.clock(),.2);
}));
test('audio-free leading time advances as silence without starting samples early',async()=>harness(async({create,contexts})=>{
 const a=await create(movie([track({count:10,start:.1,duration:.2})],.3));await a.unlock();await settle();a.schedule(0,.05);assert.equal(contexts[0].sources.length,0);near(a.getDiagnostics().scheduledEnd,.05);contexts[0].advance(.07);a.schedule(.05,.15);assert.ok(contexts[0].sources.every(s=>s.when>=.12));
}));
test('seek discards stale file reads and does not let a closed old pump block the new generation',async()=>harness(async({create,contexts})=>{
 const m=movie(),pending=[];m.read=(sample,track,index)=>new Promise(resolve=>pending.push({sample,index,resolve}));const a=await create(m);await a.unlock();assert.equal(pending.length,1);a.seek(.5);assert.equal(pending.length,2);pending[0].resolve(new Uint8Array(pending[0].sample.size));await settle();assert.equal(contexts[0].buffers.length,0);pending[1].resolve(new Uint8Array(pending[1].sample.size));await settle();assert.equal(contexts[0].buffers.length,1);assert.equal(a.getDiagnostics().decodedPackets,1);a.close();const tail=pending.at(-1);tail.resolve(new Uint8Array(tail.sample.size));await settle();assert.equal(contexts[0].buffers.length,1);
}));
test('AAC retains <=24 outstanding packets; stale output after seek is closed, never enqueued',async()=>harness(async({create,decoders,data})=>{
 const a=await create(movie([track({kind:'aac'})]));await a.unlock();await settle();assert.equal(decoders[0].chunks.length,24);assert.equal(a.getDiagnostics().maxPending,24);a.seek(.5);await settle();decoders[0].emit();assert.ok(data.every(d=>d.closed));assert.equal(a.getDiagnostics().queuedBuffers,0);decoders[1].emit(4);await settle();assert.ok(a.getDiagnostics().queuedBuffers>0);assert.ok(data.every(d=>d.closed));
},{hold:true}));
test('unavailable AAC falls back to metadata-verified PCM or a nonblocking silent video path',async()=>harness(async({create})=>{
 const fallback=await create(movie([track({kind:'aac'}),track()]));assert.equal(fallback.state.mode,'ambisonic');assert.equal(fallback.available,true);const absent=await create(movie([track({kind:'aac'})]));assert.equal(absent.available,false);near(absent.readyEnd(),2);await absent.unlock();assert.equal(absent.ready,false);
},{supported:false}));
test('mode switching cancels old sources/decoder and re-seeks on the same context',async()=>harness(async({create,contexts,decoders})=>{
 const a=await create(movie([track({kind:'aac'}),track({inputIndex:3})]));assert.equal(a.state.mode,'stereo');await a.unlock();await settle();a.schedule(0,.15);const old=contexts[0].sources.slice();assert.equal(a.select('ambisonic',.5),true);await settle();assert.equal(contexts.length,1);assert.equal(decoders[0].state,'closed');assert.ok(old.every(s=>s.stopped));assert.equal(a.state.mode,'ambisonic');near(a.clock(),.5);assert.equal(a.select('unknown',.5),false);a.select('stereo',.6);await settle();assert.equal(a.state.mode,'stereo');assert.equal(decoders.length,2);
}));
test('failed decoder configuration releases partial state and closes with no resurrection',async()=>harness(async({create,decoders,contexts})=>{
 const a=await create(movie([track({kind:'aac'})]));await assert.rejects(a.unlock(),/Audio could not start/);assert.equal(a.available,false);assert.equal(decoders[0].state,'closed');a.close();a.seek(0);await a.unlock();assert.equal(contexts[0].state,'closed');assert.equal(decoders.length,1);
},{configureError:true}));
test('decoder error and repeated closure stop scheduled sources and reject new scheduling',async()=>harness(async({create,contexts,decoders})=>{
 const a=await create(movie([track({kind:'aac'})]));await a.unlock();await settle();a.schedule(0,.15);decoders[0].options.error(new Error('decode error'));assert.equal(a.available,false);assert.ok(contexts[0].sources.every(s=>s.stopped));assert.equal(a.getDiagnostics().queuedBuffers,0);a.close();a.close();a.schedule(.1,.2);assert.equal(contexts[0].state,'closed');
}));
test('sustained PCM scheduling advances through completion with bounded queues and live sources',async()=>harness(async({create,contexts})=>{
 const a=await create();await a.unlock();await settle();const c=contexts[0];let at=0,maxLive=0;
 for(let step=0;step<160;step++){a.schedule(at,Math.min(2,at+.2));await settle();c.advance(c.currentTime+.016);at=a.clock();maxLive=Math.max(maxLive,c.sources.filter(s=>!s.ended&&!s.stopped).length);assert.ok(a.getDiagnostics().queuedBuffers<=64);}
 near(at,2);assert.ok(maxLive<40);assert.ok(a.getDiagnostics().maxQueuedBuffers<=64);
}));
test('short edited tracks never schedule beyond trim even when trimmed decoded packets remain queued',async()=>harness(async({create,contexts})=>{
 const a=await create(movie([track({kind:'aac',count:10,duration:.035})],.2));await a.unlock();await settle();const c=contexts[0];a.schedule(0,.15);assert.ok(c.sources.every(s=>s.when+s.duration<=.055001));c.advance(.17);a.schedule(.15,.2);assert.ok(c.sources.every(s=>s.when+s.duration<=.055001));
}));
test('a decoder that silently loses packets leaves silence there and never stalls the clock',async()=>{
 // First, middle, last, and more packets than may be outstanding at once.
 for(const lost of [[0],[50],[199],Array.from({length:60},(_,i)=>i*3+10)])await harness(async({create,contexts})=>{
  const a=await create(movie([track({kind:'aac'})]));await a.unlock();await settle();const c=contexts[0];let steps=0;
  for(;steps<200&&a.clock()<1.999998;steps++){a.schedule(a.clock(),2);await settle();c.advance(c.currentTime+.016);}
  near(a.clock(),2);assert.ok(steps<135,`took ${steps} ticks`);assert.equal(a.getDiagnostics().underruns,0);
  assert.equal(a.getDiagnostics().stallRecoveries,0,'ordinary gaps and the final flush do not count');
  const heard=new Uint8Array(96000);for(const s of c.sources){const at=Math.round((s.when-.02)*48000);heard.fill(1,at,at+frames(s));}
  for(let i=0;i<200;i++)assert.ok(heard.subarray(i*480,(i+1)*480).every(v=>v===(lost.includes(i)?0:1)),`packet ${i}`);
 },{lose:i=>lost.includes(i)});
});
test('a full batch of missing AAC output cannot deadlock startup or playback',async()=>{
 for(const start of [0,58])await harness(async({create,contexts})=>{
  const a=await create(movie([track({kind:'aac'})]));await a.unlock();await settle();
  const c=contexts[0];
  for(let step=0;step<200&&a.clock()<2;step++){
   // The player only polls readiness while it is waiting for more audio.
   const at=a.clock();
   if(a.readyEnd(at)>=Math.min(at+.04,2))a.schedule(at,2);
   await settle();c.advance(c.currentTime+.016);
  }
  near(a.clock(),2);assert.equal(a.getDiagnostics().maxPending,24);
  assert.equal(a.getDiagnostics().stallRecoveries,2,'one recovery per batch of 24 missing packets');
  assert.equal(c.sources.reduce((n,s)=>n+frames(s),0),(200-48)*480);
  assert.equal(a.available,true);
 },{lose:i=>i>=start&&i<start+48});
});
test('AAC recovery waits for late output and ignores a flush from before a seek',async()=>harness(async({create,decoders,contexts})=>{
 const a=await create(movie([track({kind:'aac'})]));await a.unlock();await settle();
 const c=contexts[0],d=decoders[0];let finish,flushes=0;
 d.flush=()=>new Promise(resolve=>{flushes++;finish=resolve;});
 near(a.readyEnd(),0);c.advance(.5);near(a.readyEnd(),0);near(a.readyEnd(),0);
 assert.equal(flushes,1);d.emit(2);near(a.readyEnd(),.02);
 a.seek(.6);await settle();assert.equal(a.getDiagnostics().pending,24);
 finish();await settle();assert.equal(a.getDiagnostics().pending,24);
 assert.equal(a.getDiagnostics().stallRecoveries,0,'a seek superseded the recovery');
 assert.equal(decoders[1].chunks.length,24);near(a.readyEnd(),.6);
},{hold:true}));
test('a packet that is merely late still holds the clock until a later one proves it lost',async()=>harness(async({create,decoders})=>{
 const a=await create(movie([track({kind:'aac'})]));await a.unlock();await settle();const d=decoders[0];
 assert.equal(a.readyEnd(0),0);d.emit(4);near(a.readyEnd(0),.04);const late=d.chunks.shift();await settle();near(a.readyEnd(0),.04);near(a.readyEnd(.04),.04);
 d.emit(1);near(a.readyEnd(.04),.06);assert.ok(late);assert.equal(a.getDiagnostics().pending,d.chunks.length);
},{hold:true}));
test('AudioContext suspension freezes at its actual media instant instead of rewinding to last schedule',async()=>harness(async({create,contexts})=>{
 const a=await create();await a.unlock();await settle();const c=contexts[0];a.schedule(0,.15);c.advance(.07);near(a.clock(),.05);c.state='suspended';near(a.clock(),.05);assert.equal(a.ready,false);c.state='running';near(a.clock(),.05);
}));

test('volume preferences apply before context creation and survive mute and mode switches',async()=>harness(async({create,contexts})=>{
 const a=await create(movie([track({kind:'aac'}),track({inputIndex:3})]));
 assert.equal(a.state.volume,1);a.setVolume(.35);a.setMuted(false);
 assert.equal(contexts.length,0);assert.equal(a.state.volume,.35);
 await a.unlock();await settle();const gain=contexts[0].nodes[0].gain;near(gain.value,.35);
 a.setMuted(true);near(gain.value,0);a.setVolume(.6);near(gain.value,0);assert.equal(a.state.volume,.6);
 a.setMuted(false);near(gain.value,.6);a.select('ambisonic',.3);await settle();near(gain.value,.6);assert.equal(a.state.volume,.6);
 a.select('stereo',.4);await settle();near(gain.value,.6);a.seek(.8);near(gain.value,.6);
}));
test('volume bounds and invalid values never produce invalid gain or change mute',async()=>harness(async({create,contexts})=>{
 const a=await create();await a.unlock();const gain=contexts[0].nodes[0].gain;
 a.setVolume(2);assert.equal(a.state.volume,1);near(gain.value,0);
 a.setMuted(false);near(gain.value,1);a.setVolume(-1);near(gain.value,0);assert.equal(a.state.muted,false);
 a.setVolume(.4);for(const value of [NaN,Infinity,-Infinity,undefined,null,'0.8'])a.setVolume(value);
 assert.equal(a.state.volume,.4);near(gain.value,.4);a.close();a.setVolume(.9);assert.equal(a.state.volume,.4);
}));
const both=()=>[track({kind:'aac'}),track({inputIndex:3})];
test('switching back before the old sample arrives cancels audio alone and shares the pending physical read',async()=>harness(async({create})=>{
 const tracks=both(),data=new Uint8Array(16384);let release;
 for(const track of tracks)for(const sample of track.samples)sample.offset=0;
 const file={size:data.length,slice(){return {arrayBuffer:()=>new Promise(resolve=>{release=()=>resolve(data.buffer);})};}};
 const input=createChunkedInput(file,{chunkBytes:data.length,tracks:[{},{},...tracks]});
 try{
  const a=await create({...movie(tracks),read:input.read,cancelTrack:input.cancelTrack}),video=input.read({offset:0,size:1},0);
  await a.unlock();await settle();
  a.select('ambisonic',0);a.select('stereo',0);a.select('ambisonic',0);a.select('stereo',0);
  release();await settle();assert.deepEqual(await video,new Uint8Array(1));
  assert.equal(a.state.mode,'stereo');assert.equal(a.available,true);assert.equal(a.state.reason,null);
  assert.ok(a.getDiagnostics().queuedBuffers>0);assert.ok(input.getDiagnostics().canceledReads>=3);assert.equal(input.getDiagnostics().readOperations,1);
 }finally{input.close();}
}));
const left=[0,0,-1,0,1,0,1,0,0],right=[0,0,1,0,1,0,-1,0,0];
test('invalid poses hold the last spatial direction without interrupting playback',async()=>{
 for(const tracks of [both(),[track()]])await harness(async({create,contexts})=>{
  const a=await create(movie(tracks));a.select('ambisonic',0);await a.unlock();await settle();
  const ctx=contexts[0];a.schedule(0,.1);a.setViewRotation(left);
  const scheduled=ctx.sources.at(-1);
  for(const bad of [undefined,null,[],new Float32Array(9).fill(NaN),[2,0,0,0,1,0,0,0,1],[-1,0,0,0,1,0,0,0,1]]){
   a.setViewRotation(bad);
   assert.equal(a.state.mode,'ambisonic');assert.equal(a.available,true);
   assert.equal(a.state.reason,null);assert.equal(ctx.listener.forwardX.value,-1);
  }
  assert.ok(!scheduled.stopped);ctx.advance(.06);near(a.clock(),.04);
  a.setViewRotation(right);assert.equal(ctx.listener.forwardX.value,1);
 });
});
test('invalid poses before Play or during stereo cannot poison the next spatial graph',async()=>harness(async({create,contexts})=>{
 const a=await create(movie(both())),pose=new Float32Array(left);
 a.select('ambisonic',0);a.setViewRotation(pose);pose.fill(NaN);a.setViewRotation(pose);
 await a.unlock();await settle();
 assert.equal(a.state.mode,'ambisonic');assert.equal(contexts[0].listener.forwardX.value,-1);
 a.select('stereo',0);a.setViewRotation(right);a.setViewRotation([]);a.select('ambisonic',0);
 assert.equal(a.state.mode,'ambisonic');assert.equal(contexts[0].listener.forwardX.value,1);
}));
test('listener or buffer scheduling failures fall back without throwing from the render loop',async()=>{
 for(const point of ['orientation','schedule'])await harness(async({create,contexts})=>{
  const a=await create(movie(both()));a.select('ambisonic',0);await a.unlock();await settle();
  const ctx=contexts[0];a.schedule(0,.08);ctx.advance(.06);const before=a.clock(),old=ctx.sources.slice();
  if(point==='orientation'){
   ctx.listener.forwardX.setValueAtTime=()=>{throw new Error('listener failed');};
   a.setViewRotation([0,0,-1,0,1,0,1,0,0]);
  }else{
   const create=ctx.createBufferSource;
   ctx.createBufferSource=()=>{throw new Error('schedule failed');};
   a.schedule(before,.15);ctx.createBufferSource=create;
  }
  await settle();assert.equal(a.state.fallback,true);assert.equal(a.state.mode,'stereo');
  assert.ok(old.every(s=>s.stopped||s.ended));near(a.clock(),before);a.schedule(before,.15);
  assert.equal(ctx.sources.at(-1).buffer.numberOfChannels,2);
 });
});
test('state explains why spatial, or all, audio is missing from a clip',async()=>{
 await harness(async({create})=>{
  const reason=async(tracks,audioIssues)=>{const a=await create({...movie(tracks),audioIssues});assert.equal(a.state.fallback,false);assert.deepEqual(a.getDiagnostics().issues,[...new Set(audioIssues)]);assert.equal(a.getDiagnostics().reason,a.state.reason);return a.state.reason;};
  const four='Four-channel audio has no supported spatial metadata.',asc='Missing AAC configuration.';
  assert.equal(await reason(both(),[]),null);assert.equal(await reason(both(),['Unsupported audio codec.']),null,'an extra unusable track takes nothing away');
  assert.equal(await reason([track({kind:'aac'})],[four]),four);assert.equal(await reason([],[asc,four,four]),`${asc} ${four}`);assert.equal(await reason([track()],[asc]),asc);
  assert.equal(await reason([track()],[]),null);assert.match(await reason([track({kind:'aac'})],[]),/no spatial audio track/);assert.match(await reason([],[]),/no audio track/);
  assert.match((await create(movie([]))).state.reason,/no audio track/);
 });
 await harness(async({create})=>{const a=await create(movie(both()));assert.equal(a.state.mode,'ambisonic');assert.match(a.state.reason,/cannot decode AAC/);},{supported:false});
});
test('a spatial track that fails while playing continues in stereo at the same media time',async()=>harness(async({create,contexts,decoders})=>{
 const m=movie(both()),read=m.read;let refused=0,changes=0;m.read=(s,t,i)=>t===3&&i>=150?(refused++,Promise.reject(Object.assign(Error('could not read /home/me/Holiday.360'),{name:'NotReadableError'}))):read(s,t,i);
 const a=await create(m,{onChange:()=>changes++});a.select('ambisonic',0);await a.unlock();await settle();const c=contexts[0];
 let before=0;for(let i=0;i<200&&!a.state.fallback;i++){a.schedule(a.clock(),2);await settle();if(!a.state.fallback){c.advance(c.currentTime+.016);before=a.clock();}}
 assert.ok(before>.3&&before<1);const s=a.state;assert.equal(s.mode,'stereo');assert.equal(s.available,true);assert.equal(s.failed,false);assert.equal(s.fallback,true);assert.equal(s.spatialMetadata,null);assert.deepEqual(s.modes,['stereo','ambisonic']);
 assert.equal(s.reason,'Spatial audio failed (NotReadableError).');assert.ok(!/Holiday|home/.test(JSON.stringify(a.getDiagnostics())));
 near(a.clock(),before);assert.ok(c.sources.every(x=>x.stopped||x.ended));const old=c.sources.length;assert.equal(decoders.length,1);
 // Stereo is really heard, from that instant to the end, and nothing asks for spatial again.
 for(let i=0;i<200&&a.clock()<1.999998;i++){await settle();a.schedule(a.clock(),2);c.advance(c.currentTime+.016);}
 near(a.clock(),2);assert.ok(c.sources.slice(old).every(x=>x.buffer.numberOfChannels===2));
 assert.equal(c.sources.slice(old).reduce((n,x)=>n+frames(x),0),96000-Math.round(before*48000));assert.equal(refused,1);assert.ok(changes>0);
 // Only the user returns to spatial, which starts clean and may fail again.
 assert.equal(a.select('ambisonic',.2),true);assert.equal(a.state.reason,null);assert.equal(a.state.fallback,false);assert.equal(a.state.mode,'ambisonic');
 assert.equal(a.select('ambisonic',1.6),true);await settle();assert.equal(a.state.mode,'stereo');assert.equal(a.state.fallback,true);near(a.clock(),1.6);assert.equal(refused,2);
}));
test('when stereo fails too, audio stops with both reasons and no further attempts',async()=>harness(async({create,contexts})=>{
 const m=movie(both());let reads=0;m.read=async()=>{reads++;throw Error('Local video input is closed.');};
 const a=await create(m);a.select('ambisonic',.5);await a.unlock();for(let i=0;i<5;i++)await settle();
 assert.equal(a.available,false);assert.equal(a.state.failed,true);assert.equal(a.state.fallback,false);assert.equal(reads,2);
 assert.equal(a.state.reason,'Spatial audio failed (Local video input is closed). Stereo audio failed (Local video input is closed).');near(a.readyEnd(.5),2);assert.equal(contexts[0].sources.length,0);
}));
test('stereo failure never switches to spatial, and a lone spatial track fails with its reason',async()=>{
 for(const [tracks,mode,label]of [[both(),'stereo','Stereo'],[[track()],'ambisonic','Spatial']])await harness(async({create})=>{
  const m=movie(tracks);m.read=()=>Promise.reject(Object.assign(Error('x'),{name:'NotReadableError'}));const a=await create(m);await a.unlock();await settle();
  assert.equal(a.state.mode,mode);assert.equal(a.state.failed,true);assert.equal(a.state.fallback,false);assert.equal(a.state.reason,`${label} audio failed (NotReadableError).`);
 });
});
test('a spatial graph that cannot be built falls back before playback and on a mode change',async()=>harness(async({create,contexts})=>{
 const early=await create(movie(both()));early.select('ambisonic',.4);await early.unlock();await settle();assert.equal(early.state.mode,'stereo');assert.equal(early.state.fallback,true);assert.equal(early.ready,true);assert.equal(early.state.reason,'Spatial audio failed (no HRTF here).');
 early.schedule(.4,.5);assert.ok(contexts[0].sources.length>0);near(early.clock(),.4);
 const late=await create(movie(both()));await late.unlock();await settle();assert.equal(late.select('ambisonic',.7),true);assert.equal(late.state.mode,'stereo');assert.equal(late.state.fallback,true);near(late.clock(),.7);
 const lone=await create(movie([track()]));await assert.rejects(lone.unlock(),/Audio could not start/);assert.equal(lone.available,false);assert.match(lone.state.reason,/no HRTF here/);
},{panner:false}));
test('failure reasons never carry a file name or path',async()=>{
 for(const [error,text]of [[Error('Truncated PCM audio.'),'Truncated PCM audio'],[Error('cannot open Holiday.360'),'Error'],[Error('C:\\\\clips\\\\Holiday'),'Error'],[Object.assign(Error('Holiday'),{name:'NotFoundError'}),'NotFoundError'],[TypeError('Holiday'),'TypeError'],[Object.assign(Error('x'),{name:'My Holiday'}),'Error'],[undefined,'Error'],[Error('a'.repeat(500)),'a'.repeat(120)]])await harness(async({create})=>{
  const m=movie();m.read=()=>Promise.reject(error);const a=await create(m);await a.unlock();await settle();assert.equal(a.state.reason,`Spatial audio failed (${text}).`);
 });
});
test('several undecodable AAC tracks report the browser limitation once',async()=>harness(async({create})=>{
 const a=await create(movie([track({kind:'aac'}),track({kind:'aac',inputIndex:3})]));
 assert.equal(a.available,false);assert.equal(a.state.reason,'This browser cannot decode AAC audio.');
 assert.deepEqual(a.getDiagnostics().issues,['This browser cannot decode AAC audio.']);
},{supported:false}));
test('AudioContext creation falls back when options or sampleRate are rejected',async()=>harness(async({create})=>{
 const Base=globalThis.AudioContext,calls=[];
 globalThis.AudioContext=class extends Base{constructor(opts){calls.push(opts);if(opts&&'sampleRate' in opts)throw new RangeError('bad rate');if(opts)throw new TypeError('no opts');super();}};
 const a=await create();await a.unlock();assert.equal(a.ready,true);
 assert.deepEqual(calls,[{latencyHint:'interactive',sampleRate:48000},{latencyHint:'interactive'},undefined]);
}));
test('mode switch recreates AudioContext on sample-rate mismatch and tracks statechange listeners',async()=>harness(async({create,contexts})=>{
 const Base=globalThis.AudioContext;
 globalThis.AudioContext=class extends Base{
  constructor(opts){super();this.sampleRate=opts?.sampleRate;this.listeners=new Map();}
  addEventListener(type,fn){this.listeners.set(type,new Set([...(this.listeners.get(type)||[]),fn]));}
  removeEventListener(type,fn){this.listeners.get(type)?.delete(fn);}
  emit(type){for(const fn of this.listeners.get(type)||[])fn();}
 };
 const t44={...track({kind:'aac'}),sampleRate:44100,config:{codec:'mp4a.40.2',sampleRate:44100,numberOfChannels:2}};
 const t48=track({inputIndex:3});
 let changes=0;
 const a=await create(movie([t44,t48]),{onChange:()=>changes++});
 await a.unlock();await settle();
 const first=contexts[0];assert.equal(first.sampleRate,44100);assert.equal(first.listeners.get('statechange')?.size,1);
 const beforeEmit=changes;first.state='interrupted';first.emit('statechange');assert.equal(changes,beforeEmit+1);assert.equal(a.state.contextState,'interrupted');
 assert.equal(a.select('ambisonic',.2,true),true);await settle();
 assert.equal(contexts.length,2);assert.equal(first.state,'closed');assert.equal(first.listeners.get('statechange')?.size,0);
 assert.equal(first.nodes[0].disconnects,1);assert.equal(contexts[1].sampleRate,48000);assert.equal(contexts[1].listeners.get('statechange')?.size,1);
 const afterSwitch=changes;first.emit('statechange');assert.equal(changes,afterSwitch);
 a.close();assert.equal(contexts[1].listeners.get('statechange')?.size,0);
 const afterClose=changes;contexts[1].emit('statechange');assert.equal(changes,afterClose);
}));
test('unlock timeout rejects when resume hangs and ignores late resolution or rejection',async()=>harness(async({create,contexts})=>{
 const keep=setTimeout(()=>{},1000);
 try{
  let resolveLate,rejectLate,changes=0;
  const Base=globalThis.AudioContext;
  globalThis.AudioContext=class extends Base{resume(){return new Promise((_,rej)=>{rejectLate=rej;});}};
  const a=await create(movie(),{onChange:()=>changes++});
  await assert.rejects(a.unlock(false,{timeoutMs:15}),/Audio device did not resume/);
  const c1=contexts[0],afterFail=changes;
  rejectLate(new Error('late failure'));await settle();assert.equal(changes,afterFail);assert.equal(a.state.failed,false);
  // Recovering mode calls fail() on timeout and ignores late resolution.
  globalThis.AudioContext=class extends Base{resume(){return new Promise(res=>{resolveLate=()=>{this.state='running';res();};});}};
  const b=await create(movie(),{onChange:()=>changes++});
  await b.unlock(true,{timeoutMs:15});
  assert.equal(b.state.failed,true);assert.match(b.state.reason,/Audio device did not resume/);
  const afterRecoverFail=changes;resolveLate();await settle();assert.equal(changes,afterRecoverFail);
  assert.ok(c1);
 }finally{clearTimeout(keep);}
}));
test('resumeContext resumes suspended context, notifies onChange, and swallows rejections',async()=>harness(async({create,contexts})=>{
 let changes=0;
 const a=await create(movie(),{onChange:()=>changes++});
 a.resumeContext();assert.equal(contexts.length,0);
 await a.unlock();const c=contexts[0];
 c.state='suspended';const before=changes;
 a.resumeContext();await settle();
 assert.equal(c.state,'running');assert.equal(changes,before+1);
 // Swallows rejection without failing audio.
 c.state='suspended';c.resume=()=>Promise.reject(new Error('blocked'));
 const beforeRej=changes;a.resumeContext();await settle();
 assert.equal(changes,beforeRej);assert.equal(a.available,true);
 // No-op after close.
 a.close();let called=false;c.state='suspended';c.resume=()=>{called=true;return Promise.resolve();};
 a.resumeContext();assert.equal(called,false);
}));
test('a device-rate fallback preserves resampling phase and covers each output frame once',async()=>{
 for(const [rate,outputRate] of [[48000,44100],[44100,48000],[11025,96000]])await harness(async({create,contexts})=>{
  const Base=globalThis.AudioContext;
  globalThis.AudioContext=class extends Base{
   constructor(options){if(options?.sampleRate)throw new RangeError('unsupported rate');super();this.sampleRate=outputRate;}
  };
  const a=await create(movie([packed({rate})],3)),seek=.03789;
  a.seek(seek);await a.unlock();await settle();
  const c=contexts[0];c.advance(173*128/outputRate);
  const first=Math.round(seek*rate),base=Math.round((c.currentTime+.02)*rate)-first;
  for(let i=0;i<150;i++){
   a.schedule(a.clock(),3);await settle();c.advance(c.currentTime+4*128/outputRate);
  }
  assert.ok(c.sources.length>90);near(c.sources[0].offset,first/rate);
  const outputFrame=time=>Math.ceil(time*outputRate-1e-6);
  let next=outputFrame((base+first)/rate),nextMedia=first;
  for(const s of c.sources){
   const media=c.buffers.indexOf(s.buffer)*4096+Math.round(s.offset*rate);
   // Each slice must have the same phase as one uninterrupted source.
   assert.equal(media,nextMedia);
   near(s.when*rate,base+media);
   assert.equal(outputFrame(s.when),next);
   assert.ok(s.duration>0);
   nextMedia+=Math.round(s.duration*rate);
   next=outputFrame(s.when+s.duration);
  }
  assert.equal(nextMedia,Math.round(a.getDiagnostics().scheduledEnd*rate));
  assert.equal(next,outputFrame((base+nextMedia)/rate));
 });
});
test('a tiny media slice rounding to zero device frames schedules no invalid source',async()=>harness(async({create,contexts})=>{
 const a=await create();await a.unlock();await settle();const c=contexts[0];c.sampleRate=24000;
 a.schedule(0,1/48000);a.schedule(0,2/48000);a.schedule(0,3/48000);
 assert.ok(c.sources.every(s=>s.duration>0));
 assert.deepEqual(c.sources.map(s=>frames(s,c.sampleRate)),[1,0,1]);
 for(const s of c.sources)near(s.when,.02+s.offset);
 assert.equal(a.available,true);
}));
test('extending playback with 3 ms still scheduled preserves the active source and clock',async()=>harness(async({create,contexts})=>{
 const a=await create();await a.unlock();await settle();const c=contexts[0];
 a.schedule(0,.08);const count=c.sources.length;
 c.advance(.097);a.schedule(a.clock(),.2);
 assert.equal(a.getDiagnostics().underruns,0);assert.ok(!c.sources[count-1].stopped);
 near(c.sources[count].when,.1);c.advance(.105);near(a.clock(),.085);
}));
test('stereo selection falls back to mono track when no stereo track exists',async()=>harness(async({create})=>{
 const mono={...track({kind:'aac',mode:'mono'}),channels:1,config:{codec:'mp4a.40.2',sampleRate:48000,numberOfChannels:1}};
 const a=await create(movie([mono,track({inputIndex:3})]));
 assert.equal(a.state.mode,'mono');
 assert.equal(a.select('ambisonic',.1),true);assert.equal(a.state.mode,'ambisonic');
 assert.equal(a.select('stereo',.2),true);assert.equal(a.state.mode,'mono');
}));
test('setMuted is ignored when closed and gain transitions ramp smoothly when supported',async()=>harness(async({create,contexts})=>{
 let changes=0;
 const a=await create(movie(),{onChange:()=>changes++});await a.unlock();
 const g=contexts[0].nodes[0].gain,ops=[];
 g.cancelScheduledValues=t=>ops.push(['cancel',t]);
 g.setValueAtTime=(v,t)=>{g.value=v;ops.push(['set',v,t]);};
 g.linearRampToValueAtTime=(v,t)=>{g.value=v;ops.push(['ramp',v,t]);};
 contexts[0].currentTime=1.5;
 a.setMuted(false);
 assert.deepEqual(ops,[['cancel',1.5],['set',0,1.5],['ramp',1,1.505]]);
 ops.length=0;a.setVolume(.4);
 assert.deepEqual(ops,[['cancel',1.5],['set',1,1.5],['ramp',.4,1.505]]);
 a.close();const before=changes;
 a.setMuted(true);assert.equal(a.state.muted,false);assert.equal(changes,before);
}));
