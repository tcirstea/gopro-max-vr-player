import {demuxNative} from './native-demux.js';
import {createNativeAudio} from './native-audio.js';
import {createMaxStabilization} from './max-stabilization.js';
// A codec can retain inputs internally after decodeQueueSize reaches zero. Do not
// confuse these with queued decode requests, or a small output budget deadlocks it.
const OUTPUT_BUFFER=6, MAX_IN_FLIGHT=24, DECODE_QUEUE=4, START_BUFFER=3;
export async function createNativePlayer(file,{onFrames,onState=()=>{},onError=()=>{},autoTick=true,preparedMovie=null,initialTime=0,startedAt=performance.now()}){
 if(!globalThis.isSecureContext||!globalThis.VideoDecoder){preparedMovie?.close();throw new Error('Native MAX playback needs WebCodecs in a secure context (HTTPS or localhost).');}
 // Where opening and starting a clip spend their time, for the diagnostics report.
 // The first four count from choosing the clip, the last two from the latest Play
 // and stay empty until it gets that far.
 const startup={prepared:!!preparedMovie,metadataMilliseconds:null,decodersReadyMilliseconds:null,firstReadMilliseconds:null,firstPictureMilliseconds:null,audioStartMilliseconds:null,playStartMilliseconds:null};
 const movie=preparedMovie||await demuxNative(file);startup.metadataMilliseconds=performance.now()-startedAt;
 const configs=movie.tracks.map(t=>({...t.config,hardwareAcceleration:'prefer-hardware',optimizeForLatency:true}));
 try{for(const config of configs){const result=await VideoDecoder.isConfigSupported(config);if(!result.supported)throw new Error(`This device cannot decode ${config.codec} at ${config.codedWidth} × ${config.codedHeight} through WebCodecs. Try a browser/OS with hardware HEVC support.`);}}catch(error){movie.close();throw error;}
 let audio=null,stabilization=null,playRequest=0,initializing=true,playAt=null;
 let generation=0,closed=false,playing=false,buffering=false,ended=false,currentTime=0,target=0,mediaClock=0,lastTick=null,streams=[],shown=[],shownEnd=0,raf=0,failed=false;
 const stats={presentedPairs:0,droppedPairs:0,unpairedFrames:0,bufferingEvents:0,seeks:0,uploadMilliseconds:0,maxUploadMilliseconds:0,animationTicks:0,maxAnimationGapMilliseconds:0};
 const notify=()=>onState({playing,buffering,preparing:movie.getInputState().preparing,inputStrategy:movie.getInputState().strategy,currentTime,duration:movie.duration,audio:audio?.state});
 const dispose=()=>{for(const s of streams){if(s.decoder.state!=='closed')s.decoder.close();s.frames.forEach(f=>f.frame.close());}streams=[];};
 function fail(error){if(closed||failed)return;failed=true;playing=false;buffering=false;generation++;playRequest++;if(raf){cancelAnimationFrame(raf);raf=0;}dispose();shown.forEach(f=>f.frame.close());shown=[];audio?.close();stabilization?.close();movie.close();if(!initializing){notify();onError(error);}}
 // Reordered input is rejected, so outputs keep decode order: an older input that
 // is still in flight was skipped by the decoder without an error. Duplicate or
 // early timestamps never consume a future in-flight entry.
 function skip(s){s.skipped++;}
 function takeInput(s,timestamp){if(!s.inFlight.length||timestamp<s.inFlight[0].timestamp-2)return null;let input=s.inFlight.shift();while(input.timestamp<timestamp-2&&s.inFlight[0]?.timestamp<=timestamp+2){skip(s);input=s.inFlight.shift();}return input;}
 function pump(s,g){
  if(s.reading||closed||failed||g!==generation)return;
  s.reading=true;
  (async()=>{try{
   while(g===generation&&!closed&&!failed&&s.index<s.track.samples.length&&s.frames.length<OUTPUT_BUFFER&&s.inFlight.length+s.frames.length<MAX_IN_FLIGHT&&(s.decoder.decodeQueueSize||0)<DECODE_QUEUE){
    const sample=s.track.samples[s.index++];
    let rotation=null;
    if(s.trackIndex===0){rotation=await stabilization?.prepare(sample.timestamp);if(g!==generation||closed||failed)return;}
    const data=await movie.read(sample,s.trackIndex,s.index-1);if(g!==generation||closed||failed)return;
    startup.firstReadMilliseconds??=performance.now()-startedAt;
    s.inFlight.push({timestamp:sample.timestamp,duration:sample.duration,stabilization:rotation,submittedAt:performance.now()});s.submitted++;s.maxInFlight=Math.max(s.maxInFlight,s.inFlight.length+s.frames.length);
    s.decoder.decode(new EncodedVideoChunk({type:sample.key?'key':'delta',timestamp:sample.timestamp,duration:sample.duration,data}));
   }
   if(s.index===s.track.samples.length&&!s.flushed&&g===generation&&!closed&&!failed){s.flushed=true;await s.decoder.flush();if(g===generation){s.done=true;s.inFlight.splice(0).forEach(()=>skip(s));}}
  }catch(error){if(g===generation)fail(error);}finally{s.reading=false;}})();
 }
 function seek(seconds){
  if(closed||failed)return;
  // A pending Play follows the seek unless it reaches the end. Decode the last
  // picture while paused and wait for a new Play before replaying from zero.
  ended=!playing&&seconds>=movie.duration;
  if(ended)playRequest++;
  generation++;dispose();movie.reset();stabilization?.reset();stats.seeks++;target=Math.max(0,Math.min(movie.duration-0.000001,Number(seconds)||0));currentTime=mediaClock=target;lastTick=null;buffering=playing;shownEnd=target;audio?.seek(target);
  shown.forEach(f=>f.frame.close());shown=[];
  const g=generation;
  try { for(const [trackIndex,track] of movie.tracks.entries()){
   let index=0;for(let i=0;i<track.samples.length;i++){if(track.samples[i].timestamp/1e6>target)break;if(track.samples[i].key)index=i;}
   const s={track,trackIndex,index,inFlight:[],frames:[],reading:false,flushed:false,done:false,submitted:0,decoded:0,skipped:0,maxInFlight:0,decodeMilliseconds:0,maxDecodeMilliseconds:0};
   s.decoder=new VideoDecoder({output(frame){if(g!==generation||closed||failed){frame.close();return;}s.decoded++;const input=takeInput(s,frame.timestamp);if(input&&Math.abs(input.timestamp-frame.timestamp)<=2){const elapsed=performance.now()-input.submittedAt;s.decodeMilliseconds+=elapsed;s.maxDecodeMilliseconds=Math.max(s.maxDecodeMilliseconds,elapsed);}const duration=frame.duration||input?.duration||33367;if((frame.timestamp+duration)/1e6<=target){frame.close();}else{s.frames.push({frame,duration,stabilization:input?.stabilization||null});}pump(s,g);},error(error){if(g===generation)fail(error);}});
   streams.push(s);s.decoder.configure(configs[trackIndex]);
   s.decoder.ondequeue=()=>pump(s,g);
  }} catch(error){fail(error);throw error;}
  startup.decodersReadyMilliseconds??=performance.now()-startedAt;
  streams.forEach(s=>pump(s,g));notify();
 }
 function setBuffering(value){if(buffering===value)return;buffering=value;if(value){stats.bufferingEvents++;if(audio?.available){const pauseAt=Math.max(mediaClock,audio.clock());mediaClock=pauseAt;audio.pause(pauseAt);}else audio?.pause(mediaClock);}notify();}
 function tick(now){
  if(closed||failed)return;
  if(playing&&lastTick!==null){stats.animationTicks++;stats.maxAnimationGapMilliseconds=Math.max(stats.maxAnimationGapMilliseconds,now-lastTick);}
  const elapsed=lastTick===null?0:Math.max(0,Math.min(.1,(now-lastTick)/1000));lastTick=now;
  if(!failed&&streams.length===2){
   const g=generation,[a,b]=streams.map(s=>s.frames);
   // Discard unmatched moments; never combine different timestamps.
   while(a.length&&b.length&&Math.abs(a[0].frame.timestamp-b[0].frame.timestamp)>2){const queue=a[0].frame.timestamp<b[0].frame.timestamp?a:b;queue.shift().frame.close();stats.unpairedFrames++;}
   // Once a flushed track has nothing beyond its partner's newest picture, every
   // pair that can still be formed is already queued: the partner may even have
   // a full output buffer of unpairable pictures and never finish decoding.
   // Hold the last pair to the end instead of waiting for one that cannot come.
   const complete=streams.some((s,i)=>{const last=s.frames.at(-1),other=streams[1-i].frames.at(-1);return s.done&&(!last||other?.frame.timestamp>=last.frame.timestamp-2);});
   let resumed=false;
   // A suspended context retains its exact elapsed audio clock. Capture it
   // before pause() clears the anchor; the previous RAF mediaClock is stale.
   if(playing&&audio?.available&&!audio.ready){if(!buffering)mediaClock=audio.clock();setBuffering(true);}
   const audioEnd=audio?.available?audio.readyEnd(mediaClock):movie.duration;
   if(playing&&buffering&&(complete||streams.every(s=>s.frames.length>=START_BUFFER||s.done))&&(!audio?.available||(audio.ready&&audioEnd>=Math.min(movie.duration,mediaClock+.04)-.000002))){setBuffering(false);resumed=true;if(playAt!==null){startup.playStartMilliseconds=performance.now()-playAt;playAt=null;}}
   let desired=playing?(buffering?mediaClock:audio?.available?audio.clock():mediaClock+(resumed?0:elapsed)):Math.max(target,currentTime);
   // Freeze at the end of available paired media, not the wall clock. A slow
   // decoder must never cause a seek-like rush through frames or a false EOF.
   const end=f=>(f.frame.timestamp+f.duration)/1e6;
   const videoEnd=complete?movie.duration:a.length&&b.length?Math.min(end(a.at(-1)),end(b.at(-1)),movie.duration):shownEnd;
   const bufferedEnd=Math.min(videoEnd,audioEnd);
   if(playing)desired=Math.min(desired,Math.max(mediaClock,bufferedEnd));
   let next=null;
   while(a.length&&b.length){
    if(Math.abs(a[0].frame.timestamp-b[0].frame.timestamp)>2){const queue=a[0].frame.timestamp<b[0].frame.timestamp?a:b;queue.shift().frame.close();stats.unpairedFrames++;continue;}
    if(a[0].frame.timestamp/1e6>desired+.002&&(playing||shown.length||next))break;
    if(next){next.forEach(f=>f.frame.close());stats.droppedPairs++;}
    next=[a.shift(),b.shift()];
   }
   // At most one GPU upload per animation frame, even after an interrupted tab.
   if(next){let uploaded=false;try{const start=performance.now();onFrames(next[0].frame,next[1].frame,{stabilization:next[0].stabilization||null});const cost=performance.now()-start;if(closed||failed||g!==generation){next.forEach(f=>f.frame.close());}else{stats.uploadMilliseconds+=cost;stats.maxUploadMilliseconds=Math.max(stats.maxUploadMilliseconds,cost);shown.forEach(f=>f.frame.close());shown=next;shownEnd=Math.min(...next.map(end),movie.duration);
    // A paused preview may be ahead of the seek target and the decoded audio.
    // Keep the seek clock so resuming can start with the buffered samples.
    const frameTime=next[0].frame.timestamp/1e6;
    currentTime=playing?frameTime:Math.min(desired,frameTime);
    stats.presentedPairs++;uploaded=true;startup.firstPictureMilliseconds??=performance.now()-startedAt;}}catch(error){next.forEach(f=>f.frame.close());fail(error);}if(uploaded&&!closed&&!failed)notify();}
   if(!closed&&!failed&&g===generation){
    mediaClock=desired;
    if(playing){
     if((complete||shownEnd>=movie.duration-.000002)&&mediaClock>=movie.duration-.000002){playing=false;buffering=false;ended=true;currentTime=movie.duration;audio?.pause(movie.duration);notify();}
     else if(mediaClock>=bufferedEnd-.000002)setBuffering(true);
     if(!buffering)audio?.schedule(mediaClock,videoEnd);
    }
    streams.forEach(s=>pump(s,generation));
   }
  }
  if(autoTick&&!failed&&!closed)raf=requestAnimationFrame(tick);
 }
 try{stabilization=await createMaxStabilization(file,movie.tracks[0].samples,(sample,index)=>movie.read(sample,movie.telemetry.inputIndex,index),movie.telemetry);
 audio=await createNativeAudio(movie,{onChange:notify});}catch(error){audio?.close();stabilization?.close();movie.close();throw error;}
 try{seek(initialTime);}catch(error){closed=true;dispose();shown.forEach(f=>f.frame.close());shown=[];audio?.close();stabilization?.close();movie.close();throw error;}initializing=false;if(autoTick)raf=requestAnimationFrame(tick);
 // The renderer can drive this from its active window/XR loop instead.
 return {advance:tick,duration:movie.duration,get currentTime(){return Math.min(movie.duration,Math.max(target,playing&&!buffering&&audio.available?audio.clock():mediaClock));},get playing(){return playing;},get audioState(){return audio.state;},play(options){
  if(closed||failed||playing)return;
  playAt=performance.now();startup.audioStartMilliseconds=startup.playStartMilliseconds=null;
  const begin=()=>{if(ended||currentTime>=movie.duration)seek(0);mediaClock=Math.max(target,currentTime);lastTick=null;playing=true;setBuffering(true);notify();};
  if(!audio.available){begin();return;}
  const request=++playRequest;
  // A failed track leaves video playable without sound. A refused device
  // resume still requires a user gesture, so report it to the caller.
  // Selecting a different sample rate can retire the device while Play is
  // waiting. Follow the current device without extending the autoplay deadline.
  const deadline=options?.timeoutMs>0?performance.now()+options.timeoutMs:null;
  return (async()=>{
   do{
    const timeoutMs=deadline===null?0:Math.max(1,deadline-performance.now());
    try{await audio.unlock(false,{timeoutMs});}
    catch(error){if(request===playRequest&&audio.available&&audio.hasContext)throw error;}
    if(request!==playRequest||closed||failed)return;
   }while(audio.available&&!audio.hasContext);
   if(audio.available)startup.audioStartMilliseconds=performance.now()-playAt;
   begin();
  })();
 },pause(){if(closed||failed)return;playRequest++;if(audio.available&&!buffering)mediaClock=audio.clock();playing=false;buffering=false;target=currentTime=mediaClock;audio.pause(mediaClock);lastTick=null;notify();},seek,
 setMuted(value){if(closed||failed)return;audio.setMuted(value);},setVolume(value){if(closed||failed)return;audio.setVolume(value);},setViewRotation(value){if(closed||failed)return;audio.setViewRotation(value);},
 resumeAudio(){if(!closed&&!failed&&playing)return audio.resumeContext?.();},
 setAudioMode(mode){
  if(closed||failed)return;
  // The device may have played another slice since the last render tick.
  // Refill only audio there. Keep both video decoders and their queued frames.
  const at=playing&&!buffering&&audio.available?audio.clock():mediaClock;
  if(audio.select(mode,at,playing)){mediaClock=at;if(playing)setBuffering(true);}
 },
 getDiagnostics(){return {version:8,startup:{...startup},audio:audio.getDiagnostics(),stabilization:stabilization.getDiagnostics(),inputState:movie.getInputState(),input:movie.getReadDiagnostics(),limits:{outputFrames:OUTPUT_BUFFER,inFlight:MAX_IN_FLIGHT,decodeQueue:DECODE_QUEUE,startFrames:START_BUFFER},state:{playing,buffering,failed,currentTime,mediaClock,duration:movie.duration},counters:{...stats},tracks:streams.map(s=>({codec:s.track.config.codec,width:s.track.config.codedWidth,height:s.track.config.codedHeight,hardwareAcceleration:'prefer-hardware',submitted:s.submitted,decoded:s.decoded,skipped:s.skipped,pending:s.inFlight.length,queued:s.decoder.decodeQueueSize||0,bufferedFrames:s.frames.length,maxInFlight:s.maxInFlight,decodeMilliseconds:s.decodeMilliseconds,maxDecodeMilliseconds:s.maxDecodeMilliseconds,done:s.done}))};},
 close(){closed=true;playRequest++;generation++;audio?.close();stabilization?.close();if(raf){cancelAnimationFrame(raf);raf=0;}dispose();movie.close();shown.forEach(f=>f.frame.close());shown=[];}};
}
