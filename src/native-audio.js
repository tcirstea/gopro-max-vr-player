import {createSpatialAudio,listenerOrientation} from './spatial-audio.js';
const DECODE_AHEAD=1, MAX_PENDING=24, SCHEDULE_AHEAD=.15, START_DELAY=.02;
// Browsers round a slice's end up, or to the nearest frame. A quarter frame early
// yields exactly the intended frames either way; a rounding error late adds one.
const EARLY_STOP=.25;
export function pcm32ToPlanes(bytes,channels,frames){
 if(bytes.byteLength!==channels*frames*4)throw new Error('Truncated PCM audio.');
 const v=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength),planes=Array.from({length:channels},()=>new Float32Array(frames));
 for(let i=0;i<frames;i++)for(let c=0;c<channels;c++)planes[c][i]=v.getInt32((i*channels+c)*4,true)/2147483648;
 return planes;
}
// Our own errors are plain Errors with fixed text. A browser error can quote the
// file, so keep only its type, and the same for anything that looks like a path.
function technical(error){
 const {name='Error',message}=error||{};
 return name==='Error'&&message&&!/[\\/]|\.\w/.test(message)?message.slice(0,120).replace(/\.$/,''):/^\w{1,40}$/.test(name)?name:'Error';
}
export async function createNativeAudio(movie,{onChange=()=>{}}={}){
 const Context=globalThis.AudioContext||globalThis.webkitAudioContext;
 const tracks=[],issues=[...new Set(movie.audioIssues||[])];
 if(!Context&&movie.audioTracks?.length)issues.push('This browser has no Web Audio support.');
 if(Context)for(const track of movie.audioTracks||[]){
  if(track.kind==='pcm-s32le')tracks.push(track);
  else if(globalThis.AudioDecoder&&globalThis.EncodedAudioChunk){try{if((await AudioDecoder.isConfigSupported(track.config)).supported)tracks.push(track);}catch{/* Unsupported AAC does not prevent video or spatial PCM. */}}
  if(!tracks.includes(track)&&!issues.includes('This browser cannot decode AAC audio.'))issues.push('This browser cannot decode AAC audio.');
 }
 const flat=tracks.find(t=>t.mode==='stereo')||tracks.find(t=>t.mode==='mono'),hasSpatial=tracks.some(t=>t.mode==='ambisonic');
 // Why a kind of audio is missing from this clip, known before playback starts.
 const missing=flat&&hasSpatial?null:issues.join(' ')||(!tracks.length?'This clip has no audio track.':hasSpatial?null:'This clip has no spatial audio track.');
 let failures=[],fallback=false,selected=flat||tracks[0],context=null,gain=null,spatial=null,decoder=null,closed=false,failed=false,generation=0,reading=false,index=0,inputs=[],done=false,queue=[],time=0,muted=true,volume=1,orientation=null;
 let anchor=null,scheduledEnd=0,cancelResume=null,stalledSince=null,drainedEnd=0;const sources=new Set();
 const stats={decodedPackets:0,scheduledBuffers:0,underruns:0,stallRecoveries:0,maxQueuedBuffers:0,maxPending:0};
 const state=()=>({available:!!selected&&!failed&&!closed,mode:selected?.mode||'unavailable',modes:tracks.map(t=>t.mode),muted,volume,contextState:context?.state||'not-started',failed,fallback,reason:failures.join(' ')||missing,spatialMetadata:selected?.spatial?{order:1,ordering:'ACN',normalization:'SN3D'}:null});
 function stop(){for(const s of sources){try{s.stop();}catch{}s.disconnect();}sources.clear();anchor=null;scheduledEnd=time;}
 function closeDecoder(){if(decoder&&decoder.state!=='closed')decoder.close();decoder=null;}
 function releaseTrack(){
  movie.cancelTrack?.(selected.inputIndex);
  spatial?.close();spatial=null;
 }
 function fail(error,allowFallback=true){
  if(closed||failed)return;
  const wasSpatial=selected.mode==='ambisonic';failures.push(`${wasSpatial?'Spatial':selected.mode==='mono'?'Mono':'Stereo'} audio failed (${technical(error)}).`);
  // Spatial falls back to stereo or mono, never the reverse, so this ends.
  fallback=allowFallback&&wasSpatial&&!!flat;
  const at=clock();releaseTrack();
  if(fallback){selected=flat;seek(at);}
  else{failed=true;stop();closeDecoder();queue=[];inputs=[];}
  onChange();
 }
 function startSpatial(){
  spatial=createSpatialAudio(context,gain);
  if(orientation)spatial.setListenerOrientation(orientation);
 }
 const onStateChange=()=>{if(!closed)onChange();};
 function createContext(){
  try{return new Context({latencyHint:'interactive',sampleRate:selected.sampleRate});}
  catch{try{return new Context({latencyHint:'interactive'});}catch{return new Context();}}
 }
 function closeContext(){
  if(!context)return;
  const old=context;context=null;
  // Closing a device need not settle a blocked resume(). Wake the pending
  // Play so it can follow a replacement or notice that playback was canceled.
  cancelResume?.();cancelResume=null;
  old.removeEventListener?.('statechange',onStateChange);
  gain?.disconnect();gain=null;
  old.close?.().catch(()=>{});
 }
 function ensureContext(){
  if(context)return;
  context=createContext();
  context.addEventListener?.('statechange',onStateChange);
  gain=context.createGain();gain.gain.value=muted?0:volume;gain.connect(context.destination);
  if(selected.mode==='ambisonic')startSpatial();
 }
 function applyGain(){
  if(!gain)return;
  const target=muted?0:volume,now=context.currentTime;
  if(gain.gain.cancelScheduledValues&&gain.gain.linearRampToValueAtTime){
   gain.gain.cancelScheduledValues(now);
   gain.gain.setValueAtTime(gain.gain.value,now);
   gain.gain.linearRampToValueAtTime(target,now+.005);
  }else gain.gain.setValueAtTime(target,now);
 }
 function push(planes,start,sampleRate){
  if(!planes.length||!planes[0].length)return;
  const end=start+planes[0].length/sampleRate;if(end<=time+.000001)return;
  const buffer=context.createBuffer(planes.length,planes[0].length,sampleRate);planes.forEach((p,c)=>buffer.copyToChannel(p,c));queue.push({buffer,start,end});stats.decodedPackets++;stats.maxQueuedBuffers=Math.max(stats.maxQueuedBuffers,queue.length);
 }
 function configure(g){
  if(selected.kind!=='aac')return;
  decoder=new AudioDecoder({output(data){
   if(g!==generation||closed||failed){data.close();return;}
   // An output also settles any earlier input the decoder dropped without a word.
   stalledSince=null;
   do inputs.shift();while(inputs[0]<data.timestamp+1000);
   try{if(data.numberOfChannels!==selected.channels||data.sampleRate!==selected.sampleRate)throw new Error('Unexpected decoded audio format.');const planes=Array.from({length:data.numberOfChannels},(_,c)=>{const p=new Float32Array(data.numberOfFrames);data.copyTo(p,{planeIndex:c,format:'f32-planar'});return p;});push(planes,data.timestamp/1e6,data.sampleRate);}catch(error){fail(error);}finally{data.close();}pump(g);
  },error(error){if(g===generation)fail(error);}});decoder.configure(selected.config);decoder.ondequeue=()=>pump(g);
 }
 function pump(g=generation){
  if(reading||closed||failed||!selected||!context||g!==generation)return;
  reading=true;
  (async()=>{try{
   while(g===generation&&!closed&&!failed&&index<selected.samples.length&&inputs.length<MAX_PENDING&&queue.length+inputs.length<64&&(queue.at(-1)?.end??time)<time+DECODE_AHEAD&&(decoder?.decodeQueueSize||0)<8){
    const packetIndex=index++,sample=selected.samples[packetIndex],track=selected;
    const bytes=await movie.read(sample,track.inputIndex,packetIndex);if(g!==generation||closed||failed)return;
    if(track.kind==='aac'){inputs.push(sample.timestamp);stats.maxPending=Math.max(stats.maxPending,inputs.length);decoder.decode(new EncodedAudioChunk({type:'key',timestamp:sample.timestamp,duration:sample.duration,data:bytes}));}
    else push(pcm32ToPlanes(bytes,track.channels,sample.frames),sample.timestamp/1e6,track.sampleRate);
   }
   if(index===selected.samples.length&&!done&&g===generation&&!closed&&!failed){if(decoder)await decoder.flush();if(g===generation){inputs=[];done=true;}}
  }catch(error){if(g===generation)fail(error);}finally{if(g===generation)reading=false;}})();
 }
 function seek(seconds){
  if(closed)return;generation++;stop();closeDecoder();queue=[];inputs=[];reading=false;done=false;time=seconds;scheduledEnd=seconds;
  stalledSince=null;drainedEnd=0;
  if(!selected||failed)return;
  let low=0,high=selected.samples.length;while(low<high){const mid=(low+high)>>1;if((selected.samples[mid].timestamp+selected.samples[mid].duration)/1e6<=time)low=mid+1;else high=mid;}index=Math.max(0,low-(selected.kind==='aac'?2:0));
  if(context){try{configure(generation);pump();}catch(error){fail(error);}}
 }
 // The decoder accepted a full batch but produced no more output. Wait for
 // flush() to deliver delayed frames before counting the missing ones as silence.
 async function drainStalledAudio(g){
  reading=true;stalledSince=null;
  try{
   await decoder.flush();
   if(g!==generation||closed||failed)return;
   inputs=[];
   drainedEnd=selected.samples[index].timestamp/1e6;
   stats.stallRecoveries++;
  }catch(error){if(g===generation)fail(error);}
  finally{if(g===generation)reading=false;}
  pump(g);
 }
 function readyEnd(at=time){
  if(!selected||failed||at>=selected.duration-.000002)return movie.duration; // Preserve the full video when its audio track is shorter.
  // Audio is decoded in order, so anything missing before the last queued buffer,
  // or anywhere once decoding is done, never arrives. It is silence, not a stall.
  const end=done?movie.duration:Math.min(movie.duration,Math.max(at,drainedEnd,selected.samples[0]?.timestamp/1e6||0,queue.at(-1)?.end||0));
  // During buffering the player polls readiness without scheduling sources.
  // Leave normal backpressure alone until a whole scheduling window has passed.
  if(!closed&&!reading&&decoder?.decodeQueueSize===0&&inputs.length===MAX_PENDING&&end<Math.min(at+SCHEDULE_AHEAD,movie.duration)){
   stalledSince??=context.currentTime;
   if(context.currentTime-stalledSince>=SCHEDULE_AHEAD)void drainStalledAudio(generation);
  }else stalledSince=null;
  return end;
 }
 function clock(){if(!anchor)return time;return Math.min(scheduledEnd,anchor.media+Math.max(0,context.currentTime-anchor.context));}
 function pause(at=clock()){time=at;stop();return time;}
 function scheduleBuffers(at,videoEnd){
  if(closed)return;
  time=at;
  while(queue.length&&queue[0].end<=time+.000001)queue.shift();pump();
  if(!selected||failed||!context||context.state!=='running')return;
  const limit=Math.min(videoEnd,readyEnd(time),time+SCHEDULE_AHEAD,movie.duration);
  if(limit<=time+.000001)return;
  // If a throttled/background tab drained the scheduled horizon, re-anchor at
  // its exact end rather than racing to wall time or replaying past audio.
  const rate=selected.sampleRate,frame=seconds=>Math.round(seconds*rate);
  if(!anchor||context.currentTime>anchor.context+(scheduledEnd-anchor.media)+.0001){if(anchor)stats.underruns++;stop();anchor={media:time,context:frame(context.currentTime+START_DELAY)/rate};scheduledEnd=time;}
  // Cut slices on whole frames, never on seconds: packet times are rounded to
  // microseconds, and a slice edge off the frame grid makes the browser repeat
  // or drop one sample there, which is an audible click at every edge.
  const base=frame(anchor.context)-frame(anchor.media),last=Math.min(frame(limit),frame(selected.duration));
  // A fallback device may run at a different rate. Round absolute boundaries
  // on its output grid so adjacent slices share an edge without accumulating
  // rounding error. Buffer offsets still use the source sample rate.
  const outputRate=context.sampleRate||rate;
  const outputFrame=i=>outputRate===rate?base+i:Math.round((base+i)*outputRate/rate);
  let next=frame(scheduledEnd);
  for(const item of queue){
   const first=frame(item.start),from=Math.max(next,first),to=Math.min(last,first+item.buffer.length);if(to<=from)continue;
   const start=outputFrame(from),end=outputFrame(to);next=to;
   if(end<=start)continue;
   const source=context.createBufferSource();source.buffer=item.buffer;source.connect(spatial?.input||gain);sources.add(source);
   source.onended=()=>{source.disconnect();sources.delete(source);};
   source.start(start/outputRate,(from-first)/rate,(end-start-EARLY_STOP)/outputRate);stats.scheduledBuffers++;
   if(next>=last)break;
  }
  // Everything before limit is now scheduled or known silence (readyEnd). Use
  // limit itself, not its frame: up to half a frame short of the end of the clip,
  // the clock would stop there and playback would never end.
  scheduledEnd=Math.max(scheduledEnd,limit);
 }
 async function unlock(recovering=false,{timeoutMs=0}={}){
  if(!selected||failed||closed)return;
  try{ensureContext();if(!decoder&&!queue.length&&!done){configure(generation);pump();}}
  catch(error){
   fail(error);if(!failed)return unlock(recovering,{timeoutMs});
   if(!recovering)throw new Error(`Audio could not start: ${error.message}`);
   return;
  }
  // A seek replaces the decoder, but the device request still applies.
  // Only a newer resume() supersedes it.
  const ctx=context;
  cancelResume?.();
  let timer=null,cancel;
  const canceled=new Promise(resolve=>{cancel=resolve;});
  cancelResume=cancel;
  try{
   const pending=[ctx.resume(),canceled];
   if(timeoutMs>0&&ctx.state!=='running'){
    pending.push(new Promise((resolve,reject)=>{
     timer=setTimeout(()=>{
      if(ctx.state==='running')resolve();
      else reject(new Error('Audio device did not resume.'));
     },timeoutMs);
     timer.unref?.();
    }));
   }
   await Promise.race(pending);
  }catch(error){
   if(closed||cancel!==cancelResume||ctx!==context)return;
   if(!recovering)throw new Error(`Audio could not start: ${error.message}`);
   if(ctx.state!=='running')fail(error,false);
   return;
  }finally{
   if(timer!==null)clearTimeout(timer);
   if(cancelResume===cancel)cancelResume=null;
  }
  if(!closed&&ctx===context&&!cancelResume)onChange();
 }
 return {
  get available(){return !!selected&&!failed&&!closed;},get state(){return state();},get ready(){return !!context&&context.state==='running';},
  get hasContext(){return !!context;},
  unlock,seek,readyEnd,clock,pause,
  resumeContext(){
   if(closed||failed||!context||context.state==='running'||!context.resume)return;
   const ctx=context;
   try{Promise.resolve(ctx.resume()).then(()=>{if(!closed&&ctx===context)onChange();},()=>{});}catch{}
  },
  // Both methods run in the render loop. A device error here must not
  // interrupt animation or leave the old spatial graph connected.
  schedule(at,videoEnd){try{scheduleBuffers(at,videoEnd);}catch(error){fail(error);}},
  setViewRotation(value){
   if(closed||!hasSpatial||value==null)return;
   // Keep the last valid axes even before Play or while using stereo.
   // A bad tracking frame is transient. A failed Web Audio write needs fallback.
   try{orientation=listenerOrientation(value);}catch{return;}
   try{spatial?.setListenerOrientation(orientation);}catch(error){fail(error);}
  },
  setMuted(value){if(closed)return;muted=!!value;applyGain();onChange();},
  setVolume(value){if(closed||!Number.isFinite(value))return;volume=Math.max(0,Math.min(1,value));applyGain();onChange();},
  select(mode,at,playing=false){
   const next=tracks.find(t=>t.mode===mode)||(mode==='stereo'?flat:null);if(!next||closed)return false;
   const rateChanged=selected.sampleRate!==next.sampleRate;
   stop();releaseTrack();selected=next;failed=fallback=false;failures=[];
   if(rateChanged&&context&&Number.isFinite(context.sampleRate)&&context.sampleRate!==next.sampleRate)closeContext();
   try{
    if(context&&selected.mode==='ambisonic')startSpatial();
    seek(at);
   }catch(error){time=at;fail(error);}
   // A failed startup may have left the video playing silently. Retry from
   // the user's mode selection. A refused device resume affects both modes.
   if(playing&&!failed&&context?.state!=='running')void unlock(true);
   onChange();return !failed;
  },
  getDiagnostics(){return {...state(),issues,sampleRate:selected?.sampleRate||null,channels:selected?.channels||null,queuedBuffers:queue.length,pending:inputs.length,scheduledEnd,clock:clock(),done,...stats};},
  close(){if(closed)return;closed=true;generation++;stop();closeDecoder();queue=[];spatial?.close();closeContext();}
 };
}
