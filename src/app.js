import {installDesktopFullscreenControls} from './desktop-fullscreen-controls.js';
import {resolvePlaylistSeek,readPlaylistSeekDuration} from './playlist-seek.js';
import {createNextClipPreloader,prepareNextClip,shouldPreloadNext} from './next-clip-preload.js';
import {installKeyboardControls} from './keyboard-controls.js';
import {createNativePlayer} from './native-player.js';
import {inspectFile,formatTime} from './inspect.js';
import {createRenderer,demoPanorama} from './renderer.js';
import {createPlaylistEntries,sortPlaylistEntries,PLAYLIST_SORTS} from './playlist-model.js';
import {createPlaylistBrowser} from './playlist-browser.js';
import {readPlaylistMetadata,createPlaylistThumbnail} from './playlist-media.js';
const $=id=>document.getElementById(id), video=$('video');
const fullscreenControls=installDesktopFullscreenControls({document,window});
function revealControls(){$('viewer').classList?.remove('controls-hidden');fullscreenControls.reveal();}
// Choosing a clip in a playlist window hides the controls. Bring them back whenever the user needs them to go on.
function problem(message){status(message);revealControls();}
// Store only explicit gallery choices, never filenames, media or audio state.
// Missing/invalid saved values take the current default; explicit false survives.
function readGalleryPreference(name,fallback){
 try{const value=window.localStorage.getItem(`gopro-max-vr-player.gallery.${name}`);return value==='true'?true:value==='false'?false:fallback;}catch{return fallback;}
}
function saveGalleryPreference(name,value){
 try{window.localStorage.setItem(`gopro-max-vr-player.gallery.${name}`,String(value));}catch{/* Storage may be blocked; keep the choice for this session. */}
}
// Audio preferences belong to this session, not the loaded media. Unsupported
// modes must never overwrite the preferred mode. A reload starts muted at
// full volume with stereo, whatever the browser restored into the controls.
const preferences={muted:true,volume:1,audioMode:'stereo',generateThumbnails:readGalleryPreference('generateThumbnails',true),doubleHeightRows:readGalleryPreference('doubleHeightRows',false)};
function syncAudioPreferences(){
 $('muted').checked=preferences.muted;$('volume').value=preferences.volume;
 video.muted=preferences.muted;video.volume=preferences.volume;
 nativePlayer?.setMuted(preferences.muted);nativePlayer?.setVolume?.(preferences.volume);syncAudioMode();
}
// `reason` and `fallback` come from the native audio state: why a type is missing or stopped, and
// whether spatial playback failed in use and switched itself to stereo. Reasons are only ever text.
function audioReason(state){const reason=String(state?.reason??'').trim().replace(/[.\s]+$/,'');return reason?` Reason: ${reason}.`:'';}
function supportsAudioMode(audio,mode){return !!audio?.modes?.includes(mode)||(mode==='stereo'&&!!audio?.modes?.includes('mono'));}
function resumeNativeAudio(){nativePlayer?.resumeAudio?.()?.catch?.(()=>{});}
function fellBack(state){return !!(state?.available&&state.fallback&&state.mode!=='ambisonic');}
function audioStatus(state){
 if(!state?.available)return `Audio is unavailable for this clip.${audioReason(state)}`;
 return `${state.mode==='ambisonic'?'Head-relative ambisonic headphones':state.mode+' audio'}${preferences.muted?' (muted). Uncheck Muted to hear it.':'.'}${fellBack(state)?` Spatial headphones stopped, so this clip switched to ${state.mode}.${audioReason(state)}`:''}`;
}
function syncAudioMode(state=nativePlayer?.audioState){
 // After a fallback show the type that is playing. The preference is kept, and choosing the failed type again is a change, which retries it.
 const fallback=fellBack(state),shown=fallback?'stereo':preferences.audioMode,select=$('audio-mode');
 select.hidden=false;if(select.value!==shown)select.value=shown;
 const detail=fallback?` Spatial headphones stopped, so this clip switched to ${state.mode}.${audioReason(state)}${state.modes.includes('ambisonic')?' Choose Spatial headphones again to retry.':''}`:state?.available&&!supportsAudioMode(state,preferences.audioMode)?` Preferred audio type is unavailable here; it is kept for the next compatible clip.${audioReason(state)}`:'';
 const message=state?.available?`Current clip: ${state.mode==='ambisonic'?'spatial headphones':state.mode+' audio'}.${detail}`:nativePlayer?`Audio is unavailable for this clip.${audioReason(state)} Your audio preference is kept.`:'Choose a preference for native MAX clips. Spatial headphones require supported spatial metadata; other clips use stereo when available. Browser-decoded clips use their normal audio.';
 const text=message+(preferences.muted&&(state?.available||!nativePlayer)?' Sound is muted: uncheck Muted to hear it.':''),note=$('audio-mode-note');if(note.textContent!==text)note.textContent=text;
}
function applyNativePreferences(player){
 // Once per opened clip. A type that already failed in it is only retried when the user chooses it.
 if(player.audioState?.modes.includes(preferences.audioMode) && player.audioState.mode!==preferences.audioMode && !player.audioState.fallback)player.setAudioMode(preferences.audioMode);
 syncAudioPreferences();syncAudioMode(player.audioState);
}

let renderer,graphicsLost=false,objectURL=null,generation=0,pendingFile=null,nativePlayer=null,nativeTime=0,nativeAdvancing=false;
let playlist=[],playlistIndex=-1,playWhenReady=false,playlistEpoch=0,playlistVersion=0,playlistSort='added',playlistDescending=false;
let previewAbort=null,previewRunning=false,mediaOpening=false,pendingPlayback=0,pageStored=false;
// The clip whose first picture is still loading. Previews must not share the disk or decoder with it.
let pictureWait=0;
// How long reading the playlist's metadata took, for the diagnostics report.
let playlistTiming=null;
let relativeSeek=null,transportRevision=0,mediaReadyCallback=null,mediaStartTime=null,browserReady=false;
const seekDurations=new WeakMap();
function completeMediaReady(ready){const callback=mediaReadyCallback;mediaReadyCallback=null;callback?.(ready);}
function currentPlaybackTime(){return nativePlayer?(nativePlayer.currentTime??nativeTime):video.currentTime;}
function canSeekRelative(){return !!relativeSeek||!$('seek').disabled;}
function cancelRelativeSeek(restore=false){
 const job=relativeSeek;if(!job)return;
 relativeSeek=null;preloadResumeAfter=null;job.abort.abort();completeMediaReady(false);playbackStatus('');if($('seek').disabled)$('play').disabled=true;
 if(restore){status('Seeking across the playlist was canceled.');playWhenReady=job.playing;const current=generation;Promise.resolve().then(()=>{if(current===generation&&!relativeSeek&&!mediaOpening&&!$('play').disabled)resumeWhenReady(current);});}
 updateNextPreload();
}
function applySeek(target){
 transportRevision++;cancelPreloadForSeek(target);
 if(nativePlayer){nativePlayer.seek(target);nativeTime=target;}else video.currentTime=target;
}

const nextClipPreload=createNextClipPreloader({prepare:prepareNextClip});
let preloadResumeAfter=null,latestPlayback=null;
function updateNextPreload(state=latestPlayback){
 latestPlayback=state;
 if(preloadResumeAfter!==null&&state?.playing&&!state.buffering&&!state.preparing&&state.currentTime>=preloadResumeAfter)preloadResumeAfter=null;
 const next=playlist[playlistIndex+1];
 if(!relativeSeek&&preloadResumeAfter===null&&!document.hidden&&!mediaOpening&&!playWhenReady&&!(objectURL&&!browserReady&&(video.paused||video.readyState<2))&&next&&state&&shouldPreloadNext(state))nextClipPreload.consider(next.id,next.file);
 else nextClipPreload.cancel();
}
function cancelPreloadForSeek(target){preloadResumeAfter=Number.isFinite(target)?target+.25:Infinity;nextClipPreload.cancel();}
function playlistState(){return {items:playlist,selectedId:playlist[playlistIndex]?.id,sort:playlistSort,descending:playlistDescending,version:playlistVersion,generateThumbnails:preferences.generateThumbnails,doubleHeightRows:preferences.doubleHeightRows};}
const playlistBrowser=createPlaylistBrowser({getState:playlistState,onSelect:selectPlaylistItem,onSort:sortPlaylist,onDirection:()=>sortPlaylist(playlistSort,!playlistDescending)});
function stopPreview(){previewAbort?.abort();}
function isPlaying(){return !!(nativePlayer?.playing||(!video.paused&&objectURL));}
// What the next clip should inherit. A native play() first waits for its audio context, so `playing` alone misses it.
function playIntent(){return relativeSeek?relativeSeek.playing:isPlaying()||playWhenReady||(!!nativePlayer&&pendingPlayback>0);}
function schedulePreviews(){
 if(!preferences.generateThumbnails||pageStored||pictureWait===generation||relativeSeek||previewRunning||mediaOpening||pendingPlayback>0||playWhenReady||(!!objectURL&&!browserReady)||isPlaying()||!playlist.length)return;
 const epoch=playlistEpoch;
 previewRunning=true;previewAbort=new AbortController();const signal=previewAbort.signal;
 (async()=>{
  try{for(const item of playlist.slice()){
   if(!preferences.generateThumbnails||signal.aborted||epoch!==playlistEpoch||isPlaying()||mediaOpening||playWhenReady||(!!objectURL&&!browserReady))break;
   if(item.thumbnailDone||!item.metadataDone)continue;
   let thumbnail=null;try{thumbnail=await createPlaylistThumbnail(item.file,{signal,generate:preferences.generateThumbnails,metadata:item});}catch{}
   if(!preferences.generateThumbnails||signal.aborted||epoch!==playlistEpoch)break;
   item.thumbnail=thumbnail;item.thumbnailSource=thumbnail?.thumbnailSource||(thumbnail?'Generated frame':null);item.thumbnailDone=true;playlistVersion++;playlistBrowser.render();
  }}finally{
   previewRunning=false;previewAbort=null;
   // Metadata can arrive for an item this pass had already skipped, and an aborted pass leaves items behind.
   if(playlist.some(item=>item.metadataDone&&!item.thumbnailDone))schedulePreviews();
  }
 })();
}
async function enrichPlaylist(epoch){
 // Two readers at a time: each clip needs a few small reads that mostly wait on the disk.
 const items=playlist.slice(),startedAt=window.performance?.now();let read=0;playlistTiming=null;
 async function reader(){while(read<items.length){
  const item=items[read++];
  try{Object.assign(item,await readPlaylistMetadata(item.file));}catch{}
  if(epoch!==playlistEpoch)return;
  item.metadataDone=true;playlistVersion++;
  if(playlistSort==='dateTaken'){
   const next=sortPlaylistEntries(playlist,playlistSort,playlistDescending);
   if(next.some((entry,index)=>entry.id!==playlist[index]?.id)){
    cancelRelativeSeek(true);transportRevision++;
    const selected=playlist[playlistIndex]?.id;playlist=next;
    playlistIndex=playlist.findIndex(entry=>entry.id===selected);syncPlaylist();updateNextPreload();
   }else playlistBrowser.render();
  }else playlistBrowser.render();
 }}
 await Promise.all([reader(),reader()]);
 if(epoch!==playlistEpoch)return;
 playlistTiming={clips:items.length,metadataMilliseconds:window.performance?.now()-startedAt};
 schedulePreviews();
}
function sortPlaylist(key,descending=playlistDescending){
 if(!PLAYLIST_SORTS.includes(key))return;
 cancelRelativeSeek(true);transportRevision++;
 const selected=playlist[playlistIndex]?.id;playlistSort=key;playlistDescending=!!descending;
 playlist=sortPlaylistEntries(playlist,key,playlistDescending);
 playlistIndex=playlist.findIndex(item=>item.id===selected);playlistVersion++;syncPlaylist();updateNextPreload();
}
function selectPlaylistItem(id,{hideControls=true}={}){
 const index=playlist.findIndex(item=>item.id===id);if(index<0)return;
 playlistBrowser.close();renderer?.hideXRControls?.();
 if(hideControls){$('viewer').classList?.add('controls-hidden');$('canvas').focus?.();fullscreenControls.hide();}
 return selectClip(index,true);
}
// Rebuilding the options closes an open dropdown, so only do it when the clips or their order change.
let optionOrder='';
function syncPlaylist(){
 $('previous').disabled=playlistIndex<=0;
 $('next').disabled=playlistIndex<0||playlistIndex>=playlist.length-1;
 $('playlist').hidden=playlist.length===0;
 $('playlist-position').textContent=playlist.length?`${playlistIndex+1} / ${playlist.length}`:'';
 const order=playlist.map(item=>item.id).join();
 if(order!==optionOrder){optionOrder=order;$('playlist-select').replaceChildren(...playlist.map((item,index)=>{const option=document.createElement('option');option.value=String(index);option.textContent=`${item.added}. ${item.name}`;return option;}));}
 $('playlist-select').value=String(playlistIndex);$('open-playlist').disabled=!playlist.length;playlistBrowser.render();
}
function setPlaylist(files){
 if(graphicsLost||!files.length)return;
 const startedAt=window.performance?.now();
 revealControls();cancelRelativeSeek();stopPreview();playlistEpoch++;playlistVersion++;playlist=createPlaylistEntries(files,playlistEpoch);playlistIndex=-1;
 playlist=sortPlaylistEntries(playlist,playlistSort,playlistDescending);
 const opened=selectClip(0,false,false,null,startedAt);enrichPlaylist(playlistEpoch);return opened;
}
function selectClip(index,autoplay=playIntent(),automatic=false,seekOptions=null,startedAt=window.performance?.now()){
 if(!Number.isInteger(index)||index<0||index>=playlist.length)return;
 if(!seekOptions)cancelRelativeSeek();transportRevision++;
 // However this clip was reached, use its input if it is already prepared. take() drops any other.
 const item=playlist[index],prepared=nextClipPreload.take(item.id,item.file);
 playlistIndex=index;playWhenReady=!!autoplay;syncPlaylist();
 return openFile(item.file,{prepared,startedAt,preserveFrame:automatic||!!seekOptions,...seekOptions});
}
function advancePlaylist(current){
 // Run outside a decoder callback: closing its player synchronously would
 // otherwise invalidate the frames that the callback is still presenting.
 const revision=transportRevision;
 Promise.resolve().then(()=>{if(!relativeSeek&&revision===transportRevision&&current===generation&&playlistIndex>=0&&playlistIndex<playlist.length-1)selectClip(playlistIndex+1,true,true);});
}
// An audio-device unlock can outlive Pause and even a second Play on the same clip.
// Only the current request can report a failure or clear the pending state.
let playRequest=0;
function pausePlayback(){
 playRequest++;pendingPlayback=0;
 if(nativePlayer)nativePlayer.pause();else video.pause();
}
async function startPlayback(current,hint='',options){
 const request=++playRequest;
 pendingPlayback=1;stopPreview();
 if(nativePlayer)$('play').textContent='Pause';
 try{if(nativePlayer)await (options?nativePlayer.play(options):nativePlayer.play());else await video.play();}
 catch(error){
  if(current===generation&&request===playRequest&&error.name!=='AbortError'){
   const message=hint?String(error.message).replace(/\.$/,''):error.message;
   problem(`Playback blocked: ${message}${hint}`);
  }
 }
 finally{
  if(current===generation&&request===playRequest){
   pendingPlayback=0;
   if(nativePlayer)$('play').textContent=nativePlayer.playing?'Pause':'Play';
   schedulePreviews();
  }
 }
}
function resumeWhenReady(current){
 if(!playWhenReady||current!==generation)return;
 // Next, playlist picks and cross-clip seeks can also open a fresh AudioContext.
 // Allow a slow resume without waiting forever if autoplay is blocked.
 playWhenReady=false;return startPlayback(current,'. Press Play to continue.',{timeoutMs:5000});
}
$('previous').addEventListener('click',()=>selectClip(playlistIndex-1));
$('next').addEventListener('click',()=>selectClip(playlistIndex+1));
$('playlist-select').addEventListener('change',event=>selectClip(Number(event.target.value),true));
for(const type of ['pointerdown','keydown'])$('canvas').addEventListener(type,revealControls);
$('canvas').addEventListener('click',resumeNativeAudio);
syncPlaylist();
const status=message=>$('status').textContent=message;
let viewHelpFlat=null;
function syncViewHelp(flat=false){
 if(viewHelpFlat===flat)return;viewHelpFlat=flat;
 $('view-mode').textContent=flat?'2D':'360°';$('viewer').setAttribute?.('aria-label',flat?'Flat video viewer':'360 degree viewer');
 $('canvas').setAttribute?.('aria-label',flat?'Flat video. Space plays or pauses. Left and right arrows seek five seconds. Scroll or plus and minus zoom. Middle click resets zoom. Rotation is disabled.':'360 panorama. Drag to look around, right-drag to roll, scroll to zoom. Space plays or pauses. Left and right arrows seek.');
 $('view-help').textContent=flat?'Flat video · Scroll to zoom · Middle-click resets zoom · Space plays/pauses · ←/→ seek':'Left-drag to pan · Right-drag horizontally to roll · Scroll to zoom · Middle-click resets zoom · Space plays/pauses · ←/→ seek';
}

function playbackStatus(message){const element=$('playback-state');if(element.textContent!==message)element.textContent=message;element.hidden=!message;}
try{renderer=createRenderer($('canvas'));renderer.setSource(demoPanorama());renderer.onBeforeRender?.(time=>nativePlayer?.advance(time));renderer.onViewOrientation?.(rotation=>nativePlayer?.setViewRotation(rotation));}catch(error){status(error.message);}
// Explicit, session-only opt-in: never restore sharing a headset view on reload.
$('desktop-mirror').checked=false;
$('desktop-mirror').disabled=!renderer;
$('desktop-mirror').addEventListener('change',()=>renderer?.setDesktopMirror?.($('desktop-mirror').checked));
$('desktop-mirror-quality').value='performance';
$('desktop-mirror-quality').disabled=!renderer;
$('desktop-mirror-quality').addEventListener('change',()=>renderer?.setDesktopMirrorQuality?.($('desktop-mirror-quality').value));
$('canvas').addEventListener('xrmirrorchange',event=>{
 $('desktop-mirror').checked=event.detail.enabled;
 if(event.detail.quality)$('desktop-mirror-quality').value=event.detail.quality;
 $('viewer').classList?.toggle('xr-mirror-active',event.detail.active);
});
$('canvas').addEventListener('xrmirrorerror',event=>status(event.detail));
// Read live transport state each XR frame; buffering must not consume the
// panel's two seconds of actual playback. The provider also works in demo mode.
renderer?.onXRPanelState?.(()=>({
 mediaId:generation,playing:relativeSeek?relativeSeek.playing:nativePlayer?nativePlayer.playing||pendingPlayback>0:!!objectURL&&!video.paused&&!video.ended,
 advancing:!relativeSeek&&(nativePlayer?nativeAdvancing:!!objectURL&&!video.paused&&!video.ended&&!video.seeking&&video.readyState>=3),
 currentTime:nativePlayer?nativeTime:video.currentTime,duration:nativePlayer?nativePlayer.duration:video.duration,
 canPlay:!!relativeSeek||!$('play').disabled,canSeek:!$('seek').disabled,canMute:!$('muted').disabled,muted:preferences.muted,
 canPrevious:!$('previous').disabled,canNext:!$('next').disabled,playlist:playlistState()
}));
$('canvas').addEventListener('xrpanelaction',event=>{
 const {action,value}=event.detail||{};
 if(action==='playlist-select')selectPlaylistItem(value,{hideControls:false});
 else if(action==='playlist-sort')sortPlaylist(value);
 else if(action==='playlist-direction')sortPlaylist(playlistSort,!playlistDescending);
 else if(action==='play')togglePlayback();
 else if(action==='mute'&&!$('muted').disabled){preferences.muted=!preferences.muted;syncAudioPreferences();resumeNativeAudio();}
 else if(action==='previous')selectClip(playlistIndex-1);
 else if(action==='next')selectClip(playlistIndex+1);
 else if(action==='seek'&&!$('seek').disabled&&Number.isFinite(value)){
  const duration=nativePlayer?nativePlayer.duration:video.duration;
  if(!Number.isFinite(duration)||duration<=0)return;
  resumeNativeAudio();
  const target=Math.max(0,Math.min(1,value))*duration;
  try{cancelRelativeSeek(true);applySeek(target);}
  catch(error){status(`Seeking failed: ${error.message}`);}
 }
});
const hasHEVC=video.canPlayType('video/mp4; codecs="hvc1.1.6.L153.B0"');
$('capabilities').textContent=`This browser: WebGL ${renderer?'available':'unavailable'} · WebCodecs ${'VideoDecoder' in window?'available':'unavailable'} · HEVC media hint: ${hasHEVC||'not reported'}. These hints do not validate native MAX playback.`;
function clearMedia({preserveFrame=false}={}){nativeTime=0;nativeAdvancing=false;nativePlayer?.close();nativePlayer=null;$('diagnostics-panel').hidden=true;playbackStatus('');$('play').textContent=relativeSeek?.playing?'Pause':'Play';$('muted').disabled=false;syncAudioPreferences();video.pause();video.removeAttribute('src');video.load();if(objectURL)URL.revokeObjectURL(objectURL);objectURL=null;pendingFile=null;$('play').disabled=!relativeSeek;$('seek').disabled=true;$('seek').value=0;$('time').textContent='0:00 / 0:00';if(!preserveFrame){renderer?.setSource(demoPanorama());$('source').textContent='DEMO PANORAMA';$('view-title').textContent='Take a look around';syncViewHelp();}}
async function openFile(file,{prepared=null,startedAt=window.performance?.now(),preserveFrame=false,initialTime=null,onReady=null,onBrowserPending=null}={}){
 if(graphicsLost){prepared?.close();onReady?.(false);return;}
 completeMediaReady(false);mediaStartTime=initialTime;mediaReadyCallback=onReady;
 nextClipPreload.cancel();preloadResumeAfter=null;latestPlayback=null;stopPreview();mediaOpening=true;pendingPlayback=0;const current=++generation;let ended=false;clearMedia({preserveFrame});$('filename').textContent=file.name;$('metadata').textContent='';status('Inspecting local container metadata…');
 try{const info=prepared?.info||await inspectFile(file,{allowBrowser:true});if(current!==generation)return;
 $('metadata').textContent=info.browserFallback?`${(file.size/1024/1024).toFixed(1)} MiB · Container and codecs checked by the browser.`:`${(file.size/1024/1024).toFixed(1)} MiB · Container brand: ${info.brand||'unknown'}\n`+info.tracks.map((t,i)=>`Track ${i+1}: ${t.type} / ${t.codec}${t.width?` / ${t.width} × ${t.height}`:''}`).join('\n');
 if(info.nativeCandidate){
  if(!renderer)throw new Error('WebGL is required for native playback.');
  status('Native dual-track candidate detected. Checking HEVC decoders and loading paired frames locally…');
  const preparedMovie=prepared?.movie;prepared=null;
  const player=await createNativePlayer(file,{autoTick:false,preparedMovie,startedAt,initialTime:initialTime??0,
   onFrames(a,b,options){if(current!==generation)return;renderer.setMaxSources(a,b,options);$('source').textContent='LOCAL MAX · EXPERIMENTAL EAC';$('view-title').textContent='Your point of view';syncViewHelp();},
   onState(state){if(current!==generation)return;pictureWait=state.preparing?current:0;nativeTime=state.currentTime;nativeAdvancing=state.playing&&!state.buffering&&!state.preparing;playbackStatus(relativeSeek?'Seeking across the playlist…':state.preparing?(state.inputStrategy==='chunked-prefetch'?'Loading the first pictures into local memory…':'Preparing this short clip in local memory…'):state.buffering?(state.audio?.available&&(state.audio.contextState==='suspended'||state.audio.contextState==='interrupted')?'Audio device suspended… Click the video to resume, or pause and press Play again.':'Buffering paired video frames… Playback time is held until frames are ready.'):state.playing?`Playing locally · ${audioStatus(state.audio)}`:'');$('play').textContent=(relativeSeek?relativeSeek.playing:state.playing||pendingPlayback>0)?'Pause':'Play';if(state.playing)stopPreview();else schedulePreviews();if(state.currentTime<state.duration)updateNextPreload(state);$('time').textContent=`${formatTime(state.currentTime)} / ${formatTime(state.duration)}`;$('seek').value=state.currentTime/state.duration*1000;if(state.audio){$('muted').disabled=!state.audio.available;syncAudioMode(state.audio);}if(state.currentTime<state.duration)ended=false;if(!relativeSeek&&!state.playing&&state.duration>0&&state.currentTime>=state.duration&&!ended){ended=true;advancePlaylist(current);}},
   onError(error){if(current===generation){pictureWait=0;completeMediaReady(false);playbackStatus('');$('play').disabled=true;$('seek').disabled=true;playWhenReady=false;latestPlayback=null;nextClipPreload.cancel();problem(`Native decoder stopped: ${error.message}. Use Next to skip this clip.`);schedulePreviews();}}
  });
  if(current!==generation){player.close();return;}nativePlayer=player;seekDurations.set(file,player.duration);$('diagnostics-panel').hidden=false;$('play').disabled=false;$('seek').disabled=false;applyNativePreferences(player);$('muted').disabled=!player.audioState?.available;syncAudioMode(player.audioState);
  status('Experimental native MAX pipeline opened locally. Press Play. Dual HEVC frames are mapped as EAC; overlap blending is included; native audio is synchronized when supported. Your audio preferences are retained; headphone mode uses verified spatial metadata. Optical-flow seam correction is not implemented. Codec support does not guarantee real-time playback.'+(player.audioState?.available&&!supportsAudioMode(player.audioState,preferences.audioMode)?` Preferred ${preferences.audioMode} audio is unavailable in this clip; using ${player.audioState.mode}.${audioReason(player.audioState)} Your preference is kept for the next compatible clip.`:''));completeMediaReady(true);mediaOpening=false;await resumeWhenReady(current);return;
 }
 if(!info.browserFallback&&!info.videoTracks.length){completeMediaReady(false);playWhenReady=false;problem('No video track found in this container. Use Next to skip this clip.');return;}
 pendingFile=file;loadBrowserVideo(prepared?.blob||null);onBrowserPending?.();
 }catch(error){if(current===generation){pictureWait=0;completeMediaReady(false);playWhenReady=false;problem(`Cannot open this file: ${error.message}. Use Next to skip this clip.`);}}
 finally{prepared?.close();if(current===generation){mediaOpening=false;schedulePreviews();if(latestPlayback)updateNextPreload();}}
}
$('download-diagnostics').addEventListener('click',()=>{
 if(!nativePlayer)return;
 try{
  // Only the player's allowlisted technical snapshot and two playlist numbers are exported; never DOM text or the File.
  const report={reportFormat:'max-playback-diagnostics-v1',privacy:'No media, filenames, paths or audio. Created locally; not uploaded.',playback:nativePlayer.getDiagnostics(),playlist:playlistTiming};
  const url=URL.createObjectURL(new Blob([JSON.stringify(report,null,2)],{type:'application/json'}));
  const link=document.createElement('a');link.href=url;link.download='max-playback-diagnostics.json';document.body.append(link);
  try{link.click();}finally{link.remove();setTimeout(()=>URL.revokeObjectURL(url),1000);}
 }catch{status('Could not save the local diagnostics report. Playback has not been changed.');}
});
$('file').addEventListener('change',e=>{setPlaylist(e.target.files);e.target.value='';});
function syncBrowserVideo(){
 if(video.readyState>=2)renderer?.setSource(video,{projection:'flat'});
 $('source').textContent='LOCAL FLAT VIDEO';$('view-title').textContent='Your video';syncViewHelp(true);
}
function loadBrowserVideo(blob=null){
 if(!pendingFile)return;
 if(!renderer)throw new Error('WebGL is required for video playback in this viewer.');
 syncBrowserVideo();objectURL=URL.createObjectURL(blob||pendingFile);browserReady=false;
 video.src=objectURL;video.load();status('Loading local video with the browser decoder…');
}
function applyMediaStart(){if(mediaStartTime!==null&&Number.isFinite(video.duration)){video.currentTime=Math.max(0,Math.min(video.duration,mediaStartTime));mediaStartTime=null;}}
video.addEventListener('loadedmetadata',()=>{if(objectURL){try{applyMediaStart();}catch(error){completeMediaReady(false);problem(`Seeking failed: ${error.message}`);}}});
function syncBrowserTime(){
 const {currentTime,duration}=video,known=Number.isFinite(duration);
 $('time').textContent=`${formatTime(currentTime)} / ${known?formatTime(duration):'--:--'}`;$('seek').value=known&&duration>0?currentTime/duration*1000:0;
}
// Recordings written as a live stream store no duration, so there is nothing to seek against
// until the browser has read to their end and reports one through `durationchange`.
function syncBrowserDuration(){
 const known=Number.isFinite(video.duration);if(known&&pendingFile)seekDurations.set(pendingFile,video.duration);
 $('seek').disabled=!known;syncBrowserTime();
}
function browserStatus(){status(`Video decoded locally: ${video.videoWidth} × ${video.videoHeight}. Flat 2D playback. Browser-video 360 projections are not supported.${Number.isFinite(video.duration)?'':' This file does not store its duration. Seeking becomes available if the browser works it out.'}`);}
// `loadedmetadata` and `loadeddata` can arrive back to back. A start-time seek made in the first drops
// readyState before the second is delivered, and `loadeddata` never repeats: finish on the next event instead.
function finishBrowserLoad(){
 if(!objectURL||browserReady||video.readyState<2||video.seeking||(video.currentSrc&&video.currentSrc!==objectURL))return;
 browserReady=true;
 if(video.videoWidth===0||video.videoHeight===0){completeMediaReady(false);playWhenReady=false;problem('No playable video picture found in this file. Use Next to skip this clip.');schedulePreviews();return;}
 try{applyMediaStart();}catch(error){completeMediaReady(false);problem(`Seeking failed: ${error.message}`);schedulePreviews();return;}
 if(video.readyState<2||video.seeking){browserReady=false;return;}
 syncBrowserVideo();$('play').disabled=false;syncBrowserDuration();browserStatus();
 completeMediaReady(true);resumeWhenReady(generation);schedulePreviews();
}
for(const name of ['loadeddata','seeked','canplay'])video.addEventListener(name,finishBrowserLoad);
video.addEventListener('durationchange',()=>{
 if(!objectURL||!browserReady||$('play').disabled)return;
 const learned=$('seek').disabled&&Number.isFinite(video.duration);syncBrowserDuration();if(learned)browserStatus();
});
video.addEventListener('error',()=>{
 if(!objectURL||!video.error)return;
 completeMediaReady(false);playWhenReady=false;latestPlayback=null;nextClipPreload.cancel();
 // Retire the failed load so late readiness cannot revive it or block other clips' previews.
 playRequest++;pendingPlayback=0;clearMedia({preserveFrame:true});$('play').disabled=true;
 problem('This browser could not decode this video. Container and codec support depend on your browser, OS, and hardware (including HEVC). Use Next to skip this clip. No transcoding or upload was attempted.');
 schedulePreviews();
});
async function togglePlayback(){
 if(relativeSeek){relativeSeek.playing=!relativeSeek.playing;$('play').textContent=relativeSeek.playing?'Pause':'Play';return;}
 if($('play').disabled)return;
 if(nativePlayer?nativePlayer.playing||pendingPlayback>0:!video.paused){pausePlayback();schedulePreviews();return;}
 return startPlayback(generation);
}
$('play').addEventListener('click',togglePlayback);
$('canvas').addEventListener('xrtoggleplay',togglePlayback);
$('canvas').addEventListener('xrseek',event=>seekRelative(event.detail));
installKeyboardControls({target:window,document,togglePlayback,seek:seekRelative,
 canPlay:()=>!!relativeSeek||!$('play').disabled,canSeek:canSeekRelative,
 revealControls:()=>{$('viewer').classList?.remove('controls-hidden');fullscreenControls.reveal();}
});
function seekRelative(seconds){
 if(!canSeekRelative()||!Number.isFinite(seconds)||seconds===0)return;
 resumeNativeAudio();
 if(relativeSeek){relativeSeek.delta+=seconds;relativeSeek.revision++;if(pendingFile&&$('seek').disabled)relativeSeek.wake?.();return relativeSeek.promise;}
 try{
  const duration=nativePlayer?nativePlayer.duration:video.duration,time=currentPlaybackTime();
  if(!Number.isFinite(duration)||duration<0||!Number.isFinite(time))return;
  const target=time+seconds;
  if(playlistIndex<0||(target>=0&&(target<duration||playlistIndex===playlist.length-1))||(target<0&&playlistIndex===0)){
   applySeek(Math.max(0,Math.min(duration,target)));return;
  }
  const job={items:playlist.slice(),index:playlistIndex,time,delta:seconds,revision:0,playing:playIntent(),abort:new AbortController()};
  seekDurations.set(job.items[job.index].file,duration);relativeSeek=job;transportRevision++;playWhenReady=false;
  cancelPreloadForSeek();stopPreview();pausePlayback();
  $('play').textContent=job.playing?'Pause':'Play';status('Seeking across the playlist… Reading local clip durations.');
  job.promise=runRelativeSeek(job);return job.promise;
 }catch(error){status(`Seeking failed: ${error.message}`);}
}
async function runRelativeSeek(job){
 const active=()=>relativeSeek===job&&!job.abort.signal.aborted;
 const durationFor=async item=>{
  if(!seekDurations.has(item.file))seekDurations.set(item.file,await readPlaylistSeekDuration(item.file,{signal:job.abort.signal}));
  return seekDurations.get(item.file);
 };
 const openTarget=(index,time,{replan=true}={})=>new Promise(resolve=>{
  let finished=false;const revision=job.revision;
  const done=value=>{if(finished)return;finished=true;job.wake=null;resolve(value);};
  // New seek input may abandon a browser clip while its decoder is loading.
  job.wake=replan?()=>{mediaReadyCallback=null;done('replan');}:null;
  selectClip(index,false,false,{initialTime:time,onReady:done,onBrowserPending:()=>{if(replan&&active()&&revision!==job.revision)job.wake?.();}});
 });
 try{
  while(active()){
   const revision=job.revision;
   const target=await resolvePlaylistSeek(job.items,job.index,job.time+job.delta,{getDuration:durationFor,signal:job.abort.signal});
   if(!active())return;if(revision!==job.revision)continue;
   if(playlist[playlistIndex]?.id!==job.items[target.index].id||$('seek').disabled){
    const opened=await openTarget(target.index,target.time);if(opened==='replan')continue;
    if(!opened){if(active())throw new Error('The destination clip could not be opened.');return;}
    if(!active())return;
    // Duration from the opened decoder is authoritative. Re-resolve if it
    // differs or more held-stick/key input arrived while the file opened.
    if(revision!==job.revision||seekDurations.get(job.items[target.index].file)!==target.duration)continue;
   }
   if(Math.abs(currentPlaybackTime()-target.time)>.000001)applySeek(target.time);
   else cancelPreloadForSeek(target.time);
   // Only the end of the playlist resolves to a clip's exact end. Play there would restart from zero.
   const atEnd=target.time>=target.duration;
   relativeSeek=null;playWhenReady=job.playing&&!atEnd;if(atEnd)$('play').textContent='Play';playbackStatus('');status(`Seeked to ${formatTime(target.time)} in clip ${target.index+1} of ${job.items.length}.`);
   await resumeWhenReady(generation);schedulePreviews();return;
  }
 }catch(error){
  if(!active())return;
  // A failed duration read never leaves the current video. If opening the
  // destination fails, try to return to the original position instead.
  if(playlist[playlistIndex]?.id!==job.items[job.index].id){
   const restored=await openTarget(job.index,job.time,{replan:false});if(!active())return;
   if(restored!==true){cancelRelativeSeek();playWhenReady=false;$('play').textContent='Play';problem(`Seeking failed: ${error.message} Use Previous or Next to choose a playable clip.`);return;}
  }
  if(!active())return;relativeSeek=null;preloadResumeAfter=null;playWhenReady=job.playing;const current=generation;
  await resumeWhenReady(current);
  if(current===generation&&!relativeSeek){problem(`Seeking failed: ${error.message} Kept the original position; use Previous or Next to choose a clip.`);updateNextPreload();}
  schedulePreviews();
 }
}
function browserBufferedToEnd(){
 if(!Number.isFinite(video.duration)||video.duration<=0)return false;
 const ranges=video.buffered;if(!ranges?.length)return false;
 try{return ranges.end(ranges.length-1)>=video.duration-.25;}catch{return false;}
}
for(const name of ['play','pause','ended'])video.addEventListener(name,()=>{if(name==='play')stopPreview();else schedulePreviews();if(name==='pause'&&!video.ended&&!nativePlayer){nextClipPreload.cancel();if(latestPlayback)latestPlayback={...latestPlayback,playing:false};}if(objectURL&&!nativePlayer)$('play').textContent=(relativeSeek?relativeSeek.playing:!video.paused)?'Pause':'Play';});
video.addEventListener('seeking',()=>{if(objectURL&&!nativePlayer)cancelPreloadForSeek(video.currentTime);});
for(const name of ['waiting','stalled'])video.addEventListener(name,()=>{if(objectURL&&!nativePlayer){nextClipPreload.cancel();if(latestPlayback)latestPlayback={...latestPlayback,buffering:true};}});
document.addEventListener?.('visibilitychange',()=>{if(document.hidden)nextClipPreload.cancel();else updateNextPreload();});
video.addEventListener('ended',()=>{if(objectURL&&!nativePlayer&&video.ended)advancePlaylist(generation);});
video.addEventListener('timeupdate',()=>{if(!objectURL||nativePlayer)return;if(!video.ended)updateNextPreload({playing:!video.paused,buffering:video.seeking||video.readyState<2||(video.readyState===2&&!browserBufferedToEnd()),currentTime:video.currentTime,duration:video.duration});syncBrowserTime();});
$('seek').addEventListener('input',()=>{resumeNativeAudio();try{cancelRelativeSeek(true);const duration=nativePlayer?nativePlayer.duration:video.duration;if(!Number.isFinite(duration))return;const target=$('seek').value/1000*duration;applySeek(target);}catch(error){status(`Seeking failed: ${error.message}`);}});video.addEventListener('seeked',()=>renderer?.refresh());
$('muted').addEventListener('change',()=>{preferences.muted=$('muted').checked;syncAudioPreferences();resumeNativeAudio();});
$('volume').addEventListener('input',()=>{const value=Number($('volume').value);if(Number.isFinite(value)){preferences.volume=Math.max(0,Math.min(1,value));syncAudioPreferences();}resumeNativeAudio();});
$('audio-mode').addEventListener('change',()=>{const mode=$('audio-mode').value;if(!['stereo','ambisonic'].includes(mode))return;preferences.audioMode=mode;if(supportsAudioMode(nativePlayer?.audioState,mode))nativePlayer.setAudioMode(mode);syncAudioMode();resumeNativeAudio();});
$('generate-thumbnails').checked=preferences.generateThumbnails;
$('generate-thumbnails').addEventListener('change',()=>{
 preferences.generateThumbnails=$('generate-thumbnails').checked;saveGalleryPreference('generateThumbnails',preferences.generateThumbnails);stopPreview();
 if(preferences.generateThumbnails)for(const item of playlist)if(!item.thumbnail)item.thumbnailDone=false;
 playlistVersion++;playlistBrowser.render();schedulePreviews();
});
$('double-height-rows').checked=preferences.doubleHeightRows;
$('double-height-rows').addEventListener('change',()=>{
 preferences.doubleHeightRows=$('double-height-rows').checked;saveGalleryPreference('doubleHeightRows',preferences.doubleHeightRows);
 playlistVersion++;playlistBrowser.render();
});
syncAudioPreferences();
function discardSelection(){
 cancelRelativeSeek();completeMediaReady(false);nextClipPreload.cancel();latestPlayback=null;++generation;
 stopPreview();playlistEpoch++;playlistVersion++;playlist=[];playlistIndex=-1;playWhenReady=false;mediaOpening=false;pendingPlayback=0;
 playlistBrowser.close();$('viewer').classList?.remove('controls-hidden');syncPlaylist();$('playlist-select').replaceChildren();
 clearMedia({preserveFrame:graphicsLost});
}
$('demo').addEventListener('click',()=>{
 if(graphicsLost)return;
 discardSelection();$('filename').textContent='Generated demo panorama';$('metadata').textContent='';status('This is a synthetic panorama for testing navigation—not GoPro footage.');
});
$('reset').addEventListener('click',()=>renderer?.reset());
$('fullscreen').addEventListener('click',async()=>{try{if(document.fullscreenElement)await document.exitFullscreen();else await $('viewer').requestFullscreen();}catch{status('Full screen is unavailable in this browser or embedded context.');}});
$('canvas').addEventListener('webglcontextlost',e=>{
 // The renderer cannot draw again until reload. Retire pending loads as well
 // as active media so browser audio cannot restart behind a blank viewer.
 e.preventDefault();graphicsLost=true;discardSelection();
 $('file').disabled=true;$('demo').disabled=true;
 problem('Graphics context lost. Reload this page to restore the viewer.');
});
$('canvas').addEventListener('xrerror',e=>status(`VR unavailable: ${e.detail} Close any existing immersive session in your headset or another tab, then try Enter VR again. Desktop playback is still available.`));
$('canvas').addEventListener('rendererror',e=>{
 // A failed flat video upload drops the renderer's source. Stop that clip's
 // independent media element too, but leave the other playlist items usable.
 if(objectURL&&browserReady){
  cancelRelativeSeek();completeMediaReady(false);nextClipPreload.cancel();latestPlayback=null;
  ++generation;playWhenReady=false;pendingPlayback=0;clearMedia({preserveFrame:true});
 }
 problem(`Video texture unavailable: ${e.detail}`);
});
window.addEventListener('pagehide',event=>{
 // Browsers may keep the page in memory and restore it on Back. Only pause then: the queue, players and object URL are still needed.
 if(event?.persisted){pageStored=true;stopPreview();nextClipPreload.cancel();if(relativeSeek)relativeSeek.playing=false;playWhenReady=false;pausePlayback();$('play').textContent='Play';return;}
 cancelRelativeSeek();completeMediaReady(false);nextClipPreload.close();stopPreview();playlistEpoch++;playlist=[];++generation;playWhenReady=false;nativePlayer?.close();if(objectURL)URL.revokeObjectURL(objectURL);
});
window.addEventListener('pageshow',event=>{if(event.persisted){pageStored=false;schedulePreviews();}});
