import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createNativePlayer} from '../src/native-player.js';
const box=(type,...parts)=>{const p=Buffer.concat(parts),h=Buffer.alloc(8);h.writeUInt32BE(p.length+8);h.write(type,4);return Buffer.concat([h,p]);};
const words=(...v)=>{const b=Buffer.alloc(v.length*4);v.forEach((x,i)=>b.writeUInt32BE(x,i*4));return b;};
function fixture({video=[[[100,40]],[[100,40]]],spatial=false,pcmRate=48000}={}){
 const count=100,hvcc=Buffer.alloc(23);hvcc[0]=1;hvcc[1]=1;hvcc[2]=0x60;hvcc[12]=153;
 function track(audio,runs=[[100,40]]){const count=runs.reduce((n,[c])=>n+c,0),h=Buffer.alloc(12);h.write(audio?'soun':'vide',8);const entry=Buffer.alloc(audio?28:78);let desc;
  if(audio){entry.writeUInt16BE(2,16);entry.writeUInt32BE(48000*65536,24);const asc=Buffer.from([5,2,0x11,0x90]);const dc=Buffer.concat([Buffer.from([0x40,0x15]),Buffer.alloc(11),asc]);const es=Buffer.concat([Buffer.from([0,1,0,4,dc.length]),dc]);desc=box('mp4a',entry,box('esds',words(0),Buffer.from([3,es.length]),es));}
  else{entry.writeUInt16BE(4096,24);entry.writeUInt16BE(1344,26);desc=box('hvc1',entry,box('hvcC',hvcc));}
  return box('trak',box('mdia',box('hdlr',h),box('mdhd',words(0,0,0,1000,runs.reduce((n,[c,d])=>n+c*d,0))),box('minf',box('stbl',box('stsd',words(0,1),desc),box('stsz',words(0,1,count)),box('stts',words(0,runs.length,...runs.flat())),box('stss',words(0,1,1)),box('stsc',words(0,1,1,count,1)),box('stco',words(0,1,8))))));
 }
 const extra=[],pcmFrames=spatial?12000:0;
 if(spatial){
  const h=Buffer.alloc(12),entry=Buffer.alloc(44);h.write('soun',8);entry.writeUInt16BE(1,8);entry.writeUInt16BE(4,16);entry.writeUInt32BE(pcmRate*65536,24);
  const sa3d=box('SA3D',Buffer.alloc(2),words(1),Buffer.alloc(2),words(4,0,1,2,3));
  const desc=box('in32',entry,box('wave',box('enda',Buffer.from([0,1]))),sa3d);
  const table=box('stbl',box('stsd',words(0,1),desc),box('stsz',words(0,16,pcmFrames)),box('stts',words(0,1,pcmFrames,1)),box('stsc',words(0,1,1,pcmFrames,1)),box('stco',words(0,1,8+count)));
  extra.push(box('trak',box('mdia',box('hdlr',h),box('mdhd',words(0,0,0,pcmRate,pcmFrames)),box('minf',table))));
 }
 return new File([box('mdat',Buffer.alloc(count+pcmFrames*16)),box('moov',...video.map(runs=>track(false,runs)),track(true),...extra)],'private.360');
}
async function harness(run,{manual=false,file=fixture(),onConfigure=()=>{}}={}){
 const keys=['isSecureContext','VideoDecoder','EncodedVideoChunk','AudioContext','AudioDecoder','EncodedAudioChunk','requestAnimationFrame','cancelAnimationFrame'];const saved=Object.fromEntries(keys.map(k=>[k,globalThis[k]]));
 const videos=[],contexts=[],sources=[],frames=[];let tick,windowRequests=0;
 class VideoDecoder{static async isConfigSupported(){return {supported:true};}constructor(o){this.o=o;this.state='configured';this.chunks=[];videos.push(this);}configure(){onConfigure();}decode(c){this.chunks.push(c);}emit(n=4){for(const c of this.chunks.splice(0,n)){const f={timestamp:c.timestamp,duration:c.duration,closed:false,close(){this.closed=true;}};frames.push(f);this.o.output(f);}}async flush(){this.emit(Infinity);}close(){this.state='closed';}}
 class AudioDecoder{static async isConfigSupported(){return {supported:true};}constructor(o){this.o=o;this.state='configured';}configure(){}decode(c){queueMicrotask(()=>{if(this.state==='closed')return;this.o.output({timestamp:c.timestamp,sampleRate:48000,numberOfChannels:2,numberOfFrames:1920,copyTo(p){p.fill(.1);},close(){}});});}async flush(){}close(){this.state='closed';}}
 class AudioContext{constructor({sampleRate}={}){this.sampleRate=sampleRate;this.currentTime=0;this.state='suspended';this.destination={};contexts.push(this);}createGain(){return {gain:{value:0,setValueAtTime(){}},connect(){},disconnect(){}};}createBuffer(c,n,rate){return {numberOfChannels:c,length:n,sampleRate:rate,copyToChannel(){}};}createBufferSource(){const s={connect(){},disconnect(){},start(when,offset,duration){Object.assign(this,{when,offset,duration});},stop(){this.stopped=true;}};sources.push(s);return s;}async resume(){this.state='running';}async close(){this.state='closed';}}
 Object.assign(globalThis,{isSecureContext:true,VideoDecoder,AudioDecoder,AudioContext,EncodedVideoChunk:class{constructor(c){Object.assign(this,c);}},EncodedAudioChunk:class{constructor(c){Object.assign(this,c);}},requestAnimationFrame:cb=>{windowRequests++;tick=cb;return 1;},cancelAnimationFrame(){}});
 let player;const presented=[],settle=()=>new Promise(r=>setImmediate(r));
 try{player=await createNativePlayer(file,{autoTick:!manual,onFrames(a,b){assert.equal(a.timestamp,b.timestamp);presented.push(a.timestamp);}});await settle();await run({player,videos,contexts,sources,presented,tick:n=>manual?player.advance(n):tick(n),windowRequests:()=>windowRequests,settle});}
 finally{player?.close();assert.ok(frames.every(f=>f.closed));Object.assign(globalThis,saved);}
}
test('native audio master clock freezes at paired video starvation and resumes at the same timestamp',async()=>{
 await harness(async({player,videos,contexts,sources,presented,tick,settle})=>{
  assert.equal(player.audioState.mode,'stereo');videos.forEach(v=>v.emit());await settle();tick(0);
  await player.play();await settle();tick(1);assert.equal(player.getDiagnostics().state.buffering,false);
  const ctx=contexts[0];assert.ok(sources.length>0);assert.ok(sources.every(s=>s.when+s.duration<=.18));
  ctx.currentTime=.2;tick(201);ctx.currentTime=.4;tick(401);
  const stalled=player.getDiagnostics();assert.equal(stalled.state.buffering,true);assert.ok(Math.abs(stalled.state.mediaClock-.16)<1e-6);
  ctx.currentTime=30;tick(30000);assert.equal(player.getDiagnostics().state.mediaClock,stalled.state.mediaClock);assert.equal(player.playing,true);
  videos.forEach(v=>v.emit());await settle();tick(30001);assert.equal(player.getDiagnostics().state.buffering,false);assert.equal(presented.at(-1),160000);
  player.pause();assert.equal(player.playing,false);assert.ok(sources.every(s=>s.stopped));
 });
});
test('native seeking stops old audio and muted playback retains synchronized timeline',async()=>{
 await harness(async({player,videos,contexts,sources,tick,settle})=>{
  videos.forEach(v=>v.emit());await settle();tick(0);await player.play();await settle();tick(1);
  const old=sources.slice();player.setMuted(false);player.setMuted(true);contexts[0].currentTime=.08;tick(81);
  assert.ok(player.getDiagnostics().state.mediaClock>0);assert.equal(player.getDiagnostics().audio.muted,true);
  player.seek(2);assert.ok(old.every(s=>s.stopped));await settle();videos.slice(2).forEach(v=>v.emit(Infinity));await settle();tick(82);
  assert.equal(player.getDiagnostics().state.mediaClock,2);assert.ok(player.getDiagnostics().audio.clock>=2);
  player.close();assert.equal(contexts[0].state,'closed');
 });
});

test('native AudioContext suspension preserves the elapsed audio instant when buffering',async()=>{
 await harness(async({player,videos,contexts,tick,settle})=>{
  videos.forEach(v=>v.emit());await settle();tick(0);await player.play();await settle();tick(1);
  const context=contexts[0];context.currentTime=.08;context.state='suspended';tick(81);
  const state=player.getDiagnostics().state;
  assert.equal(state.buffering,true);
  assert.ok(Math.abs(state.mediaClock-.06)<1e-7,`suspension rewound audio to ${state.mediaClock}`);
  context.state='running';tick(82);
  assert.ok(Math.abs(player.getDiagnostics().state.mediaClock-.06)<1e-7);
 });
});

test('native media advances on the renderer clock without relying on window animation frames',async()=>{
 await harness(async({player,videos,contexts,presented,tick,windowRequests,settle})=>{
  assert.equal(windowRequests(),0);
  videos.forEach(v=>v.emit());await settle();tick(0);assert.equal(presented.at(-1),0);
  await player.play();await settle();tick(1);contexts[0].currentTime=.1;tick(101);
  assert.ok(player.getDiagnostics().state.mediaClock>.07);assert.equal(presented.at(-1),80000);
  assert.equal(windowRequests(),0,'external advancement never registers a second window loop');
  player.close();const before=presented.length;tick(201);assert.equal(presented.length,before);
 },{manual:true});
});
test('native player forwards persistent volume independently of mute',async()=>{
 await harness(async({player,contexts,settle})=>{
  player.setVolume(.25);player.setMuted(false);
  assert.equal(player.audioState.volume,.25);assert.equal(player.audioState.muted,false);
  assert.equal(contexts.length,0);await player.play();await settle();
  assert.equal(player.audioState.volume,.25);player.setMuted(true);player.setVolume(.7);
  assert.equal(player.audioState.volume,.7);assert.equal(player.audioState.muted,true);
  player.setMuted(false);assert.equal(player.getDiagnostics().audio.volume,.7);
 });
});


test('live native position samples the audio clock between render frames',async()=>{
 await harness(async({player,videos,contexts,tick,settle})=>{
  videos.forEach(v=>v.emit());await settle();tick(0);await player.play();await settle();tick(1);
  contexts[0].currentTime=.08;
  assert.ok(Math.abs(player.currentTime-.06)<1e-7);assert.equal(player.getDiagnostics().state.mediaClock,0);
  player.pause();assert.ok(Math.abs(player.currentTime-.06)<1e-7);
 });
});

test('switching to spatial and back follows the live clock without restarting either video decoder',async()=>{
 await harness(async({player,videos,contexts,sources,tick,settle})=>{
  videos.forEach(v=>v.emit(8));await settle();tick(0);await player.play();await settle();tick(1);
  const ctx=contexts[0],node=()=>({connect(){},disconnect(){},setPosition(){},setOrientation(){},frequency:{},Q:{},threshold:{},knee:{},ratio:{},attack:{},release:{}});
  Object.assign(ctx,{listener:node(),createPanner:node,createBiquadFilter:node,createChannelSplitter:node,createDynamicsCompressor:node});
  const old=sources.slice(),seeks=player.getDiagnostics().counters.seeks;
  ctx.currentTime=.08;
  player.setAudioMode('ambisonic');
  assert.equal(player.audioState.mode,'ambisonic');assert.ok(old.every(s=>s.stopped));
  assert.ok(Math.abs(player.currentTime-.06)<1e-7);
  await settle();tick(81);
  assert.equal(sources[old.length].buffer.numberOfChannels,4);assert.equal(sources[old.length].offset,.06);
  ctx.currentTime=.14;
  player.setAudioMode('stereo');await settle();tick(141);
  assert.ok(Math.abs(player.currentTime-.10)<1e-7);assert.equal(sources.at(-1).buffer.numberOfChannels,2);
  assert.equal(player.getDiagnostics().counters.seeks,seeks);assert.equal(videos.length,2);assert.ok(videos.every(v=>v.state==='configured'));
 },{file:fixture({spatial:true})});
});

test('an unusable audio decoder at startup leaves video playable and can be retried while playing',async()=>{
 await harness(async({player,videos,contexts,sources,tick,settle})=>{
  videos.forEach(v=>v.emit(8));await settle();tick(0);
  const configure=AudioDecoder.prototype.configure;
  AudioDecoder.prototype.configure=()=>{throw Error('audio decoder unavailable');};
  await player.play();tick(1);tick(81);
  assert.equal(player.playing,true);assert.equal(player.audioState.available,false);
  assert.ok(Math.abs(player.currentTime-.08)<1e-7);assert.match(player.audioState.reason,/decoder unavailable/);
  AudioDecoder.prototype.configure=configure;
  player.setAudioMode('stereo');await settle();tick(82);contexts[0].currentTime=.08;tick(162);
  assert.equal(player.audioState.available,true);assert.ok(sources.length);assert.ok(player.currentTime>.08);
 });
});

test('a refused Play reports the device error, but refusing a switch during playback cannot strand video',async()=>{
 await harness(async({player,videos,contexts,tick,settle})=>{
  videos.forEach(v=>v.emit(8));await settle();tick(0);
  const resume=AudioContext.prototype.resume;
  AudioContext.prototype.resume=async()=>{throw Error('device denied');};
  await assert.rejects(player.play(),/device denied/);assert.equal(player.playing,false);
  AudioContext.prototype.resume=resume;
  await player.play();await settle();tick(1);contexts[0].currentTime=.08;
  let reject;contexts[0].state='suspended';contexts[0].resume=()=>new Promise((_,refuse)=>reject=refuse);
  player.setAudioMode('stereo');player.seek(.5);reject(Error('device denied'));await settle();
  assert.equal(player.audioState.available,false);assert.equal(player.playing,true);
  videos.slice(-2).forEach(v=>v.emit(Infinity));await settle();tick(82);tick(152);
  assert.ok(player.currentTime>.50);
 });
});

// Hold the audio device's start-up open, as a real AudioContext.resume() can.
function deferResume(){let release;AudioContext.prototype.resume=function(){return new Promise(resolve=>{release=()=>{this.state='running';resolve();};});};return async pending=>{release();await pending;};}
const decodeAll=async(videos,settle)=>{for(let i=0;i<10;i++){videos.slice(-2).forEach(v=>v.emit(Infinity));await settle();}};
for(const [name,act,expected] of [['a seek',p=>p.seek(1),1],['a backward seek after another',p=>{p.seek(3);p.seek(.5);},.5],['an audio-mode change',p=>p.setAudioMode('stereo'),0]])test(`${name} while Play waits for the audio device keeps the play request`,async()=>{
 await harness(async({player,videos,contexts,tick,settle})=>{
  videos.forEach(v=>v.emit());await settle();tick(0);const release=deferResume(),pending=player.play();
  act(player);assert.equal(player.playing,false,'playback still waits for the device');await release(pending);
  assert.equal(player.playing,true);assert.equal(player.currentTime,expected);
  await decodeAll(videos,settle);tick(1);contexts[0].currentTime=.1;tick(101);
  assert.ok(player.currentTime>expected,'the clock runs from the new position');
 });
});
for(const [name,act] of [['pause',p=>p.pause()],['seek then pause',p=>{p.seek(1);p.pause();}],['seek to the end',p=>p.seek(p.duration)],['close',p=>p.close()],['decoder failure',(p,videos)=>videos[0].o.error(new Error('Decode failed'))]])test(`${name} while Play waits for the audio device cancels the play request`,async()=>{
 await harness(async({player,videos,tick,settle})=>{
  videos.forEach(v=>v.emit());await settle();tick(0);const release=deferResume(),pending=player.play();
  act(player,videos);await release(pending);await settle();assert.equal(player.playing,false);
 });
});
test('replay from the end survives an audio-mode change before or during audio start-up',async()=>{
 for(const during of [false,true])await harness(async({player,videos,contexts,tick,settle})=>{
  player.seek(3.9);await decodeAll(videos,settle);await player.play();await settle();
  for(let i=0;i<20&&player.playing;i++){contexts[0].currentTime+=.05;tick(i*50);await settle();}
  assert.equal(player.playing,false);assert.equal(player.getDiagnostics().state.currentTime,4);
  if(!during)player.setAudioMode('stereo');const release=deferResume(),pending=player.play();if(during)player.setAudioMode('stereo');await release(pending);
  assert.equal(player.playing,true);assert.equal(player.currentTime,0,'the clip restarts instead of ending again at once');
 });
});
test('audio plays through a video tail that has no partner frames and ends the clip once',async()=>{
 await harness(async({player,videos,contexts,sources,presented,tick,settle})=>{
  await decodeAll(videos,settle);tick(0);await player.play();await settle();
  let now=0;for(;now<6000&&player.playing;now+=20){videos.forEach(v=>v.emit(Infinity));await settle();contexts[0].currentTime=now/1000;tick(now);}
  assert.equal(player.playing,false);assert.equal(player.getDiagnostics().state.currentTime,4);assert.ok(now>=4000&&now<4200,`ended after ${now} ms`);
  assert.equal(presented.at(-1),2400000);assert.equal(player.getDiagnostics().counters.bufferingEvents,1);assert.equal(player.getDiagnostics().audio.underruns,0);
  assert.ok(Math.abs(sources.reduce((sum,s)=>sum+s.duration,0)-4)<.02,'all audio is scheduled exactly once');
 },{file:fixture({video:[[[100,40]],[[60,40],[1,1600]]]})});
});

test('a paused preview beyond the audio decode window keeps the seek clock and resumes',async()=>{
 await harness(async({player,videos,contexts,presented,tick,settle})=>{
  await player.play();await settle();player.pause();player.seek(.5);await settle();
  // Track 1 holds the initial frame, so the first pair after seeking is at 2s.
  for(let n=0;n<12;n++){videos.slice(-2).forEach(v=>v.emit(12));tick(n);await settle();}
  assert.deepEqual(presented,[2000000]);assert.equal(player.currentTime,.5);
  await player.play();await settle();
  for(let n=0;n<300&&player.playing;n++){
   contexts[0].currentTime=n/60;videos.slice(-2).forEach(v=>v.emit());tick(20+n*1000/60);await settle();
  }
  assert.equal(player.playing,false);assert.equal(player.currentTime,player.duration);
 },{file:fixture({video:[[[100,40]],[[1,2000],[50,40]]]})});
});

test('spatial fallback during playback preserves live audio clock when rebuffering and exposes resumeAudio',async()=>{
 await harness(async({player,videos,contexts,tick,settle})=>{
  assert.equal(typeof player.resumeAudio,'function');
  assert.equal(player.resumeAudio(),undefined,'resumeAudio is a no-op while paused');
  videos.forEach(v=>v.emit(8));await settle();tick(0);
  await player.play({reason:'user'});await settle();tick(1);
  const ctx=contexts[0],node=()=>({connect(){},disconnect(){},setPosition(){},setOrientation(){},frequency:{},Q:{},threshold:{},knee:{},ratio:{},attack:{},release:{}});
  Object.assign(ctx,{listener:node(),createPanner:node,createBiquadFilter:node,createChannelSplitter:node,createDynamicsCompressor:node});
  player.setAudioMode('ambisonic');await settle();tick(2);
  ctx.currentTime=.09;
  // Trigger spatial fallback via a failing Web Audio listener update while live audio clock is ahead of last RAF mediaClock.
  ctx.listener.setOrientation=()=>{throw new Error('spatial device lost');};
  player.setViewRotation([0,0,1,0,1,0,-1,0,0]);
  assert.equal(player.audioState.mode,'stereo');assert.equal(player.audioState.fallback,true);
  // Delay AAC decoding so the next tick enters buffering before stereo is ready.
  const origDecode=AudioDecoder.prototype.decode;AudioDecoder.prototype.decode=()=>{};
  tick(91);
  AudioDecoder.prototype.decode=origDecode;
  assert.equal(player.getDiagnostics().state.buffering,true);
  assert.ok(Math.abs(player.getDiagnostics().state.mediaClock-.07)<1e-6,`buffering rewound clock to ${player.getDiagnostics().state.mediaClock}`);
  player.resumeAudio();
  player.close();assert.equal(player.resumeAudio(),undefined);
 },{file:fixture({spatial:true})});
});

function holdFirstDevice({blockReplacement=false}={}){
 const node=()=>({connect(){},disconnect(){},setPosition(){},setOrientation(){},frequency:{},Q:{},threshold:{},knee:{},ratio:{},attack:{},release:{}});
 const {prototype}=AudioContext,resume=prototype.resume;
 Object.assign(prototype,{listener:node(),createPanner:node,createChannelSplitter:node,createBiquadFilter:node,createDynamicsCompressor:node});
 let rejectFirst;
 prototype.resume=function(){
  if(!rejectFirst)return new Promise((_,reject)=>{rejectFirst=reject;});
  return blockReplacement?new Promise(()=>{}):resume.call(this);
 };
 return ()=>rejectFirst(Error('The old device closed'));
}
test('pending Play follows a new spatial device even if the old resume never settles',async()=>{
 await harness(async({player,videos,contexts,tick,settle,sources})=>{
  videos.forEach(v=>v.emit(8));await settle();tick(0);
  const rejectOld=holdFirstDevice(),pending=player.play();
  player.setAudioMode('ambisonic');await settle();
  assert.equal(contexts[0].state,'closed');assert.equal(contexts[1]?.sampleRate,44100);
  await pending;rejectOld();await settle();tick(1);
  assert.equal(player.audioState.mode,'ambisonic');assert.equal(sources[0].buffer.numberOfChannels,4);
  contexts[1].currentTime=.08;tick(81);assert.ok(player.currentTime>.05);
 },{file:fixture({spatial:true,pcmRate:44100})});
});
test('pause cancels pending Play across a device replacement',async()=>{
 await harness(async({player,contexts,settle})=>{
  const rejectOld=holdFirstDevice(),pending=player.play();
  player.setAudioMode('ambisonic');player.pause();rejectOld();await pending;await settle();
  assert.equal(player.playing,false);assert.equal(contexts.length,1);
 },{file:fixture({spatial:true,pcmRate:44100})});
});
test('automatic playback still times out when the replacement device cannot resume',async()=>{
 await harness(async({player,contexts})=>{
  const keep=setTimeout(()=>{},1000);
  try{
   const rejectOld=holdFirstDevice({blockReplacement:true});
   const pending=player.play({timeoutMs:30});player.setAudioMode('ambisonic');rejectOld();
   await assert.rejects(pending,/Audio device did not resume/);
   assert.equal(player.playing,false);assert.equal(contexts.length,2);
  }finally{clearTimeout(keep);}
 },{file:fixture({spatial:true,pcmRate:44100})});
});

test('diagnostics time each start-up step, with no names or paths',async()=>{
 await harness(async({player,videos,tick,settle})=>{
  const startup=()=>player.getDiagnostics().startup;
  assert.ok(startup().metadataMilliseconds>=0);assert.ok(startup().decodersReadyMilliseconds>=0);assert.equal(startup().firstPictureMilliseconds,null);
  videos.forEach(v=>v.emit());await settle();tick(0);const first=startup().firstPictureMilliseconds;assert.ok(first>=startup().metadataMilliseconds);
  await player.play();await settle();tick(1);assert.ok(startup().audioStartMilliseconds>=0);assert.ok(startup().playStartMilliseconds>=startup().audioStartMilliseconds);
  tick(2);assert.equal(startup().firstPictureMilliseconds,first);assert.ok(Object.entries(startup()).every(([name,value])=>name==="prepared"?value===false:Number.isFinite(value)));
 });
});

test('decoder timing includes configuring both decoders',async()=>{
 const now=performance.now;let clock=0;performance.now=()=>clock;
 try{
  await harness(async({player})=>{const {metadataMilliseconds,decodersReadyMilliseconds}=player.getDiagnostics().startup;assert.equal(metadataMilliseconds,0);assert.equal(decodersReadyMilliseconds,80);},{onConfigure(){clock+=40;}});
 }finally{performance.now=now;}
});
test('a pending, refused or canceled Play never shows the timings of an earlier one',async()=>{
 await harness(async({player,videos,contexts,tick,settle})=>{
  const times=()=>{const {audioStartMilliseconds,playStartMilliseconds}=player.getDiagnostics().startup;return [audioStartMilliseconds,playStartMilliseconds];};
  videos.forEach(v=>v.emit());await settle();tick(0);await player.play();await settle();tick(1);assert.ok(times().every(Number.isFinite));
  const recorded=times();player.play();assert.deepEqual(times(),recorded,'Play while playing is ignored');
  player.pause();const context=contexts[0],resume=context.resume;let refuse;
  context.state='suspended';context.resume=()=>new Promise((resolve,reject)=>refuse=reject);
  const refused=player.play();assert.deepEqual(times(),[null,null]);
  refuse(new Error('Synthetic refusal'));await assert.rejects(refused,/Synthetic refusal/);assert.deepEqual(times(),[null,null]);
  const canceled=player.play();player.pause();refuse(new Error('Too late'));await canceled.catch(()=>{});assert.deepEqual(times(),[null,null]);
  context.resume=resume;await player.play();await settle();tick(2);assert.ok(times().every(Number.isFinite));
 });
});
