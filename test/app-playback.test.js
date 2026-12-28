import {resolvePlaylistSeek} from '../src/playlist-seek.js';
import {createNativeAudio} from '../src/native-audio.js';
import {createNextClipPreloader,shouldPreloadNext} from '../src/next-clip-preload.js';
import {installKeyboardControls} from '../src/keyboard-controls.js';
import {createPlaylistEntries,sortPlaylistEntries,PLAYLIST_SORTS} from '../src/playlist-model.js';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
const source=readFileSync(new URL('../src/app.js',import.meta.url),'utf8').replace(/^import .*;\n/gm,'');
const settle=()=>new Promise(resolve=>setImmediate(resolve));
class Element{
 constructor(id){this.id=id;this.textContent='';this.hidden=false;this.disabled=['play','seek'].includes(id);this.value=0;this.checked=true;this.handlers={};
  const names=new Set();this.classList={add:n=>names.add(n),remove:n=>names.delete(n),toggle:(n,v)=>v?names.add(n):names.delete(n),contains:n=>names.has(n)};}
 addEventListener(name,fn){(this.handlers[name]??=[]).push(fn);}
 emit(name,extra={}){for(const fn of this.handlers[name]||[])fn({target:this,...extra});}
 focus(){this.focused=(this.focused||0)+1;}
 replaceChildren(...children){this.children=children;}
}
// Follows the media-element rules these tests depend on: a seek drops readyState until its frame
// is decoded, `loadeddata` is delivered once per load, and play() at the end restarts from zero.
class Video extends Element{
 constructor(){super('video');this.paused=true;this.readyState=0;this.duration=NaN;this.time=0;this.videoWidth=320;this.videoHeight=180;this.plays=0;this.playResult=()=>Promise.resolve();}
 canPlayType(){return '';}removeAttribute(){}
 get ended(){return this.readyState>0&&this.time>=this.duration;}
 get currentTime(){return this.time;}
 set currentTime(value){this.time=Math.min(value,Number.isNaN(this.duration)?0:this.duration);this.seeking=true;if(this.readyState>1)this.readyState=1;this.emit('seeking');}
 load(){this.readyState=0;this.duration=NaN;this.time=0;this.seeking=false;this.error=null;}
 play(){this.plays++;if(this.ended)this.time=0;if(this.paused){this.paused=false;this.emit('play');}return this.playResult();}
 pause(){if(!this.paused){this.paused=true;this.emit('pause');}}
 // Both events are already queued when the first handler runs, as in Chrome with local files.
 opened(duration=20){this.duration=duration;this.readyState=4;this.emit('loadedmetadata');this.emit('loadeddata');this.emit('canplay');}
 seekDone(){this.seeking=false;this.readyState=4;this.emit('seeked');this.emit('canplay');}
 fail(){this.error={code:4};this.emit('error');}
}
function setup({inspect,readDuration=async()=>20,native}={}){
 const elements=new Map(),players=[],windows={},revoked=[],reveals={count:0},previews=[];let urls=0,prepared=0;
 const el=id=>{if(!elements.has(id))elements.set(id,id==='video'?new Video():new Element(id));return elements.get(id);};
 const createNativePlayer=async(file,options)=>{
  const player={file,options,playing:false,currentTime:options.initialTime,duration:file.duration||20,modes:[],seeks:[],audioState:{available:true,modes:['stereo','ambisonic'],mode:'stereo'},
   notify(extra={}){options.onState({playing:this.playing,buffering:false,preparing:false,currentTime:this.currentTime,duration:this.duration,audio:this.audioState,...extra});},
   setMuted(v){this.muted=v;},setVolume(){},setAudioMode(mode){this.modes.push(mode);this.audioState={...this.audioState,mode};},getDiagnostics(){return {};},
   play(){this.playing=true;this.notify();return Promise.resolve();},pause(){this.playing=false;this.notify();},seek(t){this.seeks.push(t);this.currentTime=t;},close(){this.closed=true;}};
  native?.(player);players.push(player);return player;
 };
 const context=vm.createContext({resolvePlaylistSeek,createNextClipPreloader,shouldPreloadNext,installKeyboardControls,createPlaylistEntries,sortPlaylistEntries,PLAYLIST_SORTS,AbortController,createNativePlayer,
  installDesktopFullscreenControls:()=>({reveal(){reveals.count++;},hide(){},dispose(){}}),readPlaylistSeekDuration:readDuration,prepareNextClip:async()=>{prepared++;return null;},
  createPlaylistBrowser:()=>({render(){},close(){}}),readPlaylistMetadata:async()=>({}),createPlaylistThumbnail:async(file,options)=>{previews.push({file,...options});return null;},
  document:{getElementById:el,createElement:()=>({})},window:{addEventListener:(name,fn)=>(windows[name]??=[]).push(fn)},
  URL:{createObjectURL:()=>`blob:${++urls}`,revokeObjectURL:url=>revoked.push(url)},
  createRenderer:()=>({setSource(){},setMaxSources(){},refresh(){},hideXRControls(){}}),demoPanorama:()=>({}),formatTime:n=>`${Math.floor(n)}s`,
  inspectFile:inspect||(async file=>({nativeCandidate:/\.360$/.test(file.name),tracks:[],videoTracks:[{}]}))});
 vm.runInContext(source,context);
 const send=(name,event)=>{for(const fn of windows[name]||[])fn(event);};
 return {context,el,video:el('video'),players,revoked,reveals,previews,send,text:id=>el(id).textContent,get prepared(){return prepared;}};
}
const clips=['one.mp4','two.mp4','three.mp4'].map((name,i)=>({name,size:100+i}));
const natives=['one.360','two.360','three.360'].map((name,i)=>({name,size:100+i}));
/** Open a queue of ordinary clips with the first one ready and at `time`. */
async function openAt(h,files,time,{playing=false}={}){
 await h.context.setPlaylist(files);h.video.opened();if(playing)await h.context.togglePlayback();
 h.video.currentTime=time;h.video.seekDone();await settle();h.video.plays=0;
}

for(const [direction,from,delta,expected] of [['next',18,5,3],['previous',2,-5,17]])for(const playing of [false,true])
test(`seeking into the ${direction} ordinary clip finishes after its start seek drops readyState (${playing?'playing':'paused'})`,async()=>{
 const h=setup(),files=direction==='next'?clips:[clips[1],clips[0]];
 await openAt(h,files,18);if(direction==='previous'){h.context.selectClip(1,false);await settle();h.video.opened();h.video.currentTime=from;h.video.seekDone();}
 if(playing)await h.context.togglePlayback();h.video.plays=0;
 let resolved=false;h.context.seekRelative(delta).then(()=>resolved=true);await settle();
 h.video.opened();await settle();
 assert.equal(h.video.readyState,1);assert.equal(resolved,false,'not ready while the start-time frame is still decoding');
 h.video.seekDone();await settle();
 assert.equal(resolved,true);assert.equal(h.video.currentTime,expected);assert.equal(h.el('seek').disabled,false);assert.equal(h.el('play').disabled,false);
 assert.match(h.text('status'),/^Seeked to/);assert.equal(h.video.plays,playing?1:0);assert.equal(h.video.paused,!playing);
});
test('later seeks and canplay events do not reopen an ordinary clip or restart playback',async()=>{
 const h=setup();await h.context.setPlaylist(clips);h.video.opened();const status=h.text('status');
 h.el('status').textContent='changed';h.video.currentTime=5;h.video.seekDone();await settle();
 assert.equal(h.text('status'),'changed');assert.equal(h.video.plays,0);
 await h.context.selectClip(1,true);assert.match(h.text('status'),/Loading local video/);h.video.opened();await settle();
 assert.equal(h.text('status'),status);assert.equal(h.video.plays,1,'the next source gets its own readiness');
});
test('seeking past the end of the playlist stops on the last ordinary clip instead of replaying it',async()=>{
 const h=setup();await openAt(h,clips.slice(0,2),18,{playing:true});
 const seeking=h.context.seekRelative(60);await settle();assert.equal(h.text('play'),'Pause');
 h.video.opened();h.video.seekDone();await seeking;await settle();
 assert.equal(h.text('playlist-position'),'2 / 2');assert.equal(h.video.currentTime,20);assert.equal(h.video.plays,0);assert.equal(h.video.paused,true);assert.equal(h.text('play'),'Play');
 await h.context.togglePlayback();assert.equal(h.video.currentTime,0,'Play still replays the last clip on request');assert.equal(h.text('play'),'Pause');
});
test('crossing into the end of the last native clip leaves playback stopped',async()=>{
 const h=setup();await h.context.setPlaylist(natives);await h.context.togglePlayback();
 h.players[0].currentTime=18;await h.context.seekRelative(60);
 assert.equal(h.text('playlist-position'),'3 / 3');assert.equal(h.players[1].options.initialTime,20);
 assert.equal(h.players[1].playing,false);assert.equal(h.text('play'),'Play');
});
test('a failed seek and failed restoration leave only playlist navigation available',async()=>{
 let opens=0;
 const h=setup({inspect:async()=>{if(++opens>1)throw Error('file unreadable');return {nativeCandidate:true,tracks:[]};}});
 await h.context.setPlaylist(natives);await h.context.togglePlayback();h.players[0].currentTime=18;
 await h.context.seekRelative(5);assert.match(h.text('status'),/Seeking failed/);
 assert.equal(h.el('play').disabled,true);assert.equal(h.text('play'),'Play');assert.equal(h.el('seek').disabled,true);
 await h.context.togglePlayback();assert.equal(h.video.plays,0);assert.equal(h.el('next').disabled,false);
});
test('ordinary videos decode their first frame before Play is pressed',()=>{
 const html=readFileSync(new URL('../index.html',import.meta.url),'utf8');
 assert.match(html,/<video id="video"[^>]* preload="auto"/,'Chrome reports a clip ready without any drawable frame when only metadata is preloaded');
});
test('a newly opened ordinary clip shows its length before playback',async()=>{
 const h=setup();await h.context.setPlaylist(clips);assert.equal(h.text('time'),'0:00 / 0:00');
 h.video.opened(20);assert.equal(h.text('time'),'0s / 20s');assert.equal(h.el('seek').value,0);
 h.context.selectClip(1);await settle();h.video.opened(7);assert.equal(h.text('time'),'0s / 7s');assert.equal(h.video.paused,true);
});
test('a video without a stored duration says so and enables seeking only once a duration is known',async()=>{
 const h=setup();await h.context.setPlaylist(clips);h.video.opened(Infinity);
 assert.equal(h.el('play').disabled,false);assert.equal(h.el('seek').disabled,true);assert.equal(h.text('time'),'0s / --:--');assert.match(h.text('status'),/does not store its duration/);
 await h.context.togglePlayback();assert.equal(h.context.seekRelative(5),undefined);assert.equal(h.video.currentTime,0);
 h.video.time=3;h.video.emit('timeupdate');assert.equal(h.text('time'),'3s / --:--');assert.equal(h.el('seek').value,0);
 h.video.duration=20;h.video.emit('durationchange');
 assert.equal(h.el('seek').disabled,false);assert.equal(h.text('time'),'3s / 20s');assert.equal(h.el('seek').value,150);assert.doesNotMatch(h.text('status'),/does not store/);
 h.context.seekRelative(5);assert.equal(h.video.currentTime,8);
});
test('a late duration cannot revive the controls of a clip that failed or is still loading',async()=>{
 const h=setup();await h.context.setPlaylist(clips);
 h.video.duration=20;h.video.emit('durationchange');assert.equal(h.el('seek').disabled,true,'loading');
 h.video.videoWidth=0;h.video.opened(Infinity);assert.match(h.text('status'),/No playable video picture/);
 h.video.duration=20;h.video.emit('durationchange');assert.equal(h.el('seek').disabled,true);assert.match(h.text('status'),/No playable video picture/);
 h.context.selectClip(1);await settle();h.video.videoWidth=320;h.video.opened(20);h.video.fail();
 h.video.duration=21;h.video.emit('durationchange');assert.equal(h.el('seek').disabled,true);assert.match(h.text('status'),/could not decode/);
});

test('a browser load error releases the rest of the playlist for previews and ignores late readiness',async()=>{
 const h=setup();await h.context.setPlaylist(clips);await settle();
 assert.equal(h.previews.length,0,'loading the first clip blocks previews');
 h.video.fail();await settle();
 assert.deepEqual(h.previews.map(item=>item.file),clips);
 assert.equal(h.revoked.length,1);
 h.video.opened();await settle();
 assert.equal(h.el('play').disabled,true);assert.match(h.text('status'),/could not decode/);
 assert.equal(h.el('next').disabled,false);
});

/** Pick a clip as the playlist windows do, which hides the controls. */
const pick=(h,index)=>h.context.selectPlaylistItem(h.context.playlistState().items[index].id);
const hidden=h=>h.el('viewer').classList.contains('controls-hidden');
for(const [name,files,options,fail] of [
 ['cannot be inspected',clips,{inspect:async file=>{if(file===clips[1])throw Error('bad file');return {tracks:[],videoTracks:[{}]};}},()=>{}],
 ['has no video track',clips,{inspect:async file=>({tracks:[],videoTracks:file===clips[1]?[]:[{}]})},()=>{}],
 ['cannot be decoded by the browser',clips,{},h=>h.video.fail()],
 ['has no picture',clips,{},h=>{h.video.videoWidth=0;h.video.opened();}],
 ['is refused playback',clips,{},h=>{h.video.playResult=()=>Promise.reject(Error('gesture required'));h.video.opened();}],
 ['stops its native decoder',natives,{},h=>h.players.at(-1).options.onError(Error('decoder reset'))]
])test(`controls return when a clip picked in a playlist window ${name}`,async()=>{
 const h=setup(options);await h.context.setPlaylist(files);const picked=pick(h,1);
 assert.equal(hidden(h),true);const reveals=h.reveals.count;
 await picked;fail(h);await settle();
 assert.equal(hidden(h),false);assert.ok(h.reveals.count>reveals,'the fullscreen dock is revealed too');assert.equal(h.el('next').disabled,false);
});
test('controls stay hidden while a clip picked in a playlist window plays, and an old clip failing cannot reveal them',async()=>{
 for(const files of [clips,natives]){
  const h=setup();await h.context.setPlaylist(files);if(files===clips)h.video.opened();const old=h.players[0];
  await pick(h,1);if(files===clips)h.video.opened();await settle();old?.options.onError(Error('stale'));
  assert.equal(h.text('play'),'Pause');assert.equal(hidden(h),true);
 }
});
test('the clip dropdown starts a clip without hiding controls or taking keyboard focus',async()=>{
 const h=setup();await h.context.setPlaylist(clips);h.video.opened();const select=h.el('playlist-select');
 for(const [value,position] of [['1','2 / 3'],['2','3 / 3']]){
  select.value=value;select.emit('change');await settle();h.video.opened();await settle();
  assert.equal(h.text('playlist-position'),position);assert.equal(h.video.paused,false);assert.equal(hidden(h),false);assert.equal(h.el('canvas').focused,undefined);
 }
});
test('a new selection opens paused with its controls visible, even after a playlist window hid them',async()=>{
 const h=setup();await h.context.setPlaylist(natives);await pick(h,1);assert.equal(hidden(h),true);
 await h.context.setPlaylist([]);assert.equal(hidden(h),true,'a canceled file picker changes nothing');
 await h.context.setPlaylist(natives.slice(1));assert.equal(h.text('play'),'Play');assert.equal(hidden(h),false);
});

/** Hold native play() the way a pending audio-context unlock does; release() lets it start. */
function slowStart(player){let release;const unlocked=new Promise(resolve=>release=resolve);const play=player.play.bind(player);let canceled=false;
 player.play=()=>unlocked.then(()=>canceled||player.closed?undefined:play());const pause=player.pause.bind(player);player.pause=()=>{canceled=true;pause();};player.release=release;}
test('Pause while native Play is waiting cancels it and the next clip stays paused',async()=>{
 const h=setup({native:slowStart});await h.context.setPlaylist(natives);
 const playback=h.context.togglePlayback();h.players[0].notify();assert.equal(h.text('play'),'Pause');
 h.el('canvas').emit('xrtoggleplay');assert.equal(h.text('play'),'Play');
 const next=h.context.selectClip(1);await settle();h.players.forEach(p=>p.release());await Promise.all([playback,next]);
 assert.equal(h.players[1].playing,false);assert.equal(h.text('play'),'Play');
});
test('an interrupted native start cannot override the next Play on the same clip',async()=>{
 const h=setup();await h.context.setPlaylist(natives);const player=h.players[0],play=player.play;
 let reject;player.play=()=>new Promise((_,no)=>reject=no);
 const start=h.context.togglePlayback();player.play=play;
 await h.context.togglePlayback();assert.equal(player.playing,false);
 await h.context.togglePlayback();assert.equal(player.playing,true);
 const status=h.text('status');reject(Error('late error'));await start;
 assert.equal(h.text('status'),status);assert.equal(h.text('play'),'Pause');
});
test('switching clips while native playback is still starting keeps playing',async()=>{
 const h=setup({native:slowStart});await h.context.setPlaylist(natives);
 h.context.togglePlayback();const next=h.context.selectClip(1);await settle();assert.equal(h.players[1].playing,false);
 h.context.selectClip(2);await settle();h.players[1].release();h.players[2].release();await next;await settle();
 assert.equal(h.players[1].playing,false);assert.equal(h.players[2].playing,true);assert.equal(h.text('play'),'Pause');
});
test('seeking while native playback is still starting keeps the pending play, within a clip and across clips',async()=>{
 const h=setup({native:slowStart});await h.context.setPlaylist(natives);
 h.context.togglePlayback();h.context.seekRelative(5);h.el('seek').value=250;h.el('seek').emit('input');assert.deepEqual(h.players[0].seeks,[5,5]);
 h.players[0].release();await settle();assert.equal(h.players[0].playing,true);
 h.players[0].currentTime=18;h.context.seekRelative(5);await settle();assert.equal(h.players[1].playing,false);
 h.context.seekRelative(20);await settle();h.players[1].release();h.players[2].release();await settle();
 assert.equal(h.text('playlist-position'),'3 / 3');assert.equal(h.players[2].options.initialTime,3);assert.equal(h.players[2].playing,true);
});
test('a play request that Pause interrupts is not reported as blocked and does not carry over',async()=>{
 const h=setup();await h.context.setPlaylist(clips);h.video.opened();const status=h.text('status');
 let reject;h.video.playResult=()=>new Promise((_,no)=>reject=no);
 const playing=h.context.togglePlayback();await h.context.togglePlayback();
 h.context.selectClip(1);await settle();h.context.selectClip(0);await settle();h.video.opened();await settle();assert.equal(h.video.paused,true,'paused intent wins while the rejection is pending');
 reject(Object.assign(Error('interrupted by a call to pause()'),{name:'AbortError'}));await playing;assert.equal(h.text('status'),status);
 const again=h.context.togglePlayback();await h.context.togglePlayback();reject(Object.assign(Error('interrupted by a call to pause()'),{name:'AbortError'}));await again;assert.equal(h.text('status'),status);
 h.video.playResult=()=>Promise.reject(Object.assign(Error('needs a gesture'),{name:'NotAllowedError'}));
 await h.context.togglePlayback();assert.match(h.text('status'),/^Playback blocked: needs a gesture/);
});
test('canceling a pending cross-clip seek by sorting no longer leaves the page saying it is seeking',async()=>{
 const h=setup({readDuration:()=>new Promise(()=>{})});await h.context.setPlaylist(natives);h.players[0].currentTime=18;
 h.context.seekRelative(5);assert.match(h.text('status'),/^Seeking across/);h.context.sortPlaylist('size',true);await settle();assert.match(h.text('status'),/canceled/);
});
function loseGraphics(h){
 h.el('canvas').emit('webglcontextlost',{preventDefault(){}});
 h.el('canvas').emit('webglcontextrestored');
}
test('a failed browser texture upload stops sound and still allows skipping to the next clip',async()=>{
 const h=setup();await openAt(h,clips,3,{playing:true});
 h.el('canvas').emit('rendererror',{detail:'upload failed'});
 assert.equal(h.video.paused,true);assert.equal(h.el('play').disabled,true);
 assert.equal(h.el('seek').disabled,true);assert.match(h.text('status'),/upload failed/);
 h.video.opened();assert.equal(h.el('play').disabled,true);
 assert.equal(h.el('next').disabled,false);await h.context.selectClip(1);h.video.opened();
 await h.context.togglePlayback();assert.equal(h.text('playlist-position'),'2 / 3');assert.equal(h.video.paused,false);
});
test('graphics loss stops media and prevents Play, Next and new clips behind a blank viewer',async()=>{
 for(const files of [clips,natives]){
  const h=setup();await h.context.setPlaylist(files);if(files===clips)h.video.opened();
  await h.context.togglePlayback();loseGraphics(h);
  if(files===clips){assert.equal(h.video.paused,true);assert.deepEqual(h.revoked,['blob:1']);}
  else assert.equal(h.players[0].closed,true);
  const plays=h.video.plays,players=h.players.length;
  h.el('canvas').emit('xrtoggleplay');h.el('next').emit('click');await h.context.setPlaylist(clips);
  await h.context.selectClip(1,true);h.video.opened();await h.context.togglePlayback();await settle();
  assert.equal(h.video.plays,plays);assert.equal(h.players.length,players);
  assert.equal(h.el('play').disabled,true);assert.equal(h.el('seek').disabled,true);assert.match(h.text('status'),/Reload this page/);
 }
});
test('late inspection and browser readiness after graphics loss cannot resume autoplay',async()=>{
 let finish;
 const h=setup({inspect:async file=>file===natives[0]?new Promise(resolve=>finish=resolve):{tracks:[],videoTracks:[{}]}});
 await h.context.setPlaylist([clips[0],natives[0]]);const pending=h.context.selectClip(1,true);
 loseGraphics(h);finish({nativeCandidate:true,tracks:[]});await pending;
 assert.equal(h.players.length,0);assert.equal(h.el('play').disabled,true);assert.match(h.text('status'),/Reload this page/);
 const flat=setup();await flat.context.setPlaylist(clips);await flat.context.selectClip(1,true);
 loseGraphics(flat);flat.video.opened();flat.video.seekDone();await settle();
 assert.equal(flat.video.plays,0);assert.equal(flat.el('play').disabled,true);assert.match(flat.text('status'),/Reload this page/);
});
test('a page kept in memory for Back only pauses, and the player still works when it returns',async()=>{
 for(const files of [clips,natives]){
  const native=files===natives,h=setup();await h.context.setPlaylist(files);if(!native)h.video.opened();await h.context.togglePlayback();await settle();const previews=h.previews.length;
  h.send('pagehide',{persisted:true});await settle();
  assert.equal(native?h.players[0].playing:!h.video.paused,false);assert.equal(h.text('play'),'Play');assert.equal(h.previews.length,previews,'no preview work while stored');assert.deepEqual(h.revoked,[]);
  h.send('pageshow',{persisted:true});await settle();assert.ok(h.previews.length>previews);assert.equal(h.context.playlistState().items.length,3);
  await h.context.togglePlayback();assert.equal(native?h.players[0].playing:!h.video.paused,true);assert.equal(h.players[0]?.closed,undefined);
  h.el('next').emit('click');await settle();if(!native)h.video.opened();await settle();assert.equal(h.text('filename'),files[1].name);assert.equal(h.text('play'),'Pause');
 }
});
test('leaving during a load or cross-clip seek finishes it paused; a page that will not return is torn down',async()=>{
 let read;const h=setup({readDuration:()=>new Promise(resolve=>read=resolve)});await h.context.setPlaylist(natives);await h.context.togglePlayback();h.players[0].currentTime=18;
 h.context.seekRelative(5);await settle();h.send('pagehide',{persisted:true});h.send('pageshow',{persisted:true});read(20);await settle();
 assert.equal(h.text('playlist-position'),'2 / 3');assert.equal(h.players[1].options.initialTime,3);assert.equal(h.players[1].playing,false);assert.equal(h.text('play'),'Play');
 h.send('pagehide',{persisted:false});assert.equal(h.players[1].closed,true);assert.equal(h.context.playlistState().items.length,0);
 const flat=setup();await flat.context.setPlaylist(clips);await flat.context.selectClip(1,true);flat.send('pagehide',{persisted:true});flat.send('pageshow',{persisted:true});flat.video.opened();await settle();
 assert.equal(flat.video.plays,0);assert.equal(flat.el('play').disabled,false);flat.send('pagehide',{persisted:false});assert.deepEqual(flat.revoked,['blob:1','blob:2']);
});

const spatial={available:true,modes:['stereo','ambisonic'],mode:'ambisonic'};
test('native playback status and the audio note say when sound is muted, and follow Mute in both directions',async()=>{
 const h=setup();assert.match(h.text('audio-mode-note'),/uncheck Muted to hear it/,'also before the first clip opens');
 await h.context.setPlaylist(natives);const player=h.players[0];player.setMuted=function(){this.notify();};
 h.el('audio-mode').value='ambisonic';h.el('audio-mode').emit('change');await h.context.togglePlayback();
 assert.equal(h.text('playback-state'),'Playing locally · Head-relative ambisonic headphones (muted). Uncheck Muted to hear it.');assert.match(h.text('audio-mode-note'),/^Current clip: spatial headphones\. Sound is muted/);
 h.el('muted').checked=false;h.el('muted').emit('change');
 assert.equal(h.text('playback-state'),'Playing locally · Head-relative ambisonic headphones.');assert.equal(h.text('audio-mode-note'),'Current clip: spatial headphones.');
 h.el('canvas').emit('xrpanelaction',{detail:{action:'mute'}});assert.match(h.text('playback-state'),/\(muted\)/);assert.match(h.text('audio-mode-note'),/Sound is muted/);
});
test('audio texts give the reason a type is unavailable, and stay neutral without one',async()=>{
 const reason='The spatial track has <b>no</b> SA3D metadata.';
 const h=setup({native:player=>{player.audioState=player.file===natives[0]?{available:true,modes:['stereo'],mode:'stereo',reason}:{available:false,modes:[],mode:'unavailable',reason:player.file===natives[1]?'AAC is not supported here':undefined};}});
 h.el('muted').checked=false;h.el('muted').emit('change');h.el('audio-mode').value='ambisonic';h.el('audio-mode').emit('change');
 await h.context.setPlaylist(natives);
 assert.equal(h.text('audio-mode-note'),'Current clip: stereo audio. Preferred audio type is unavailable here; it is kept for the next compatible clip. Reason: The spatial track has <b>no</b> SA3D metadata.');
 assert.match(h.text('status'),/using stereo\. Reason: The spatial track.*metadata\. Your preference is kept/);assert.equal(h.el('audio-mode').value,'ambisonic');assert.equal(h.players[0].modes.length,0);
 h.el('audio-mode').value='stereo';h.el('audio-mode').emit('change');assert.equal(h.text('audio-mode-note'),'Current clip: stereo audio.','a missing spatial track is no news to someone who prefers stereo');
 await h.context.selectClip(1,true);await settle();h.players[1].notify();
 assert.equal(h.text('playback-state'),'Playing locally · Audio is unavailable for this clip. Reason: AAC is not supported here.');assert.match(h.text('audio-mode-note'),/^Audio is unavailable for this clip\. Reason: AAC is not supported here\. Your/);
 await h.context.selectClip(2,true);await settle();h.players[2].notify();assert.equal(h.text('playback-state'),'Playing locally · Audio is unavailable for this clip.');
});
test('a spatial failure is shown as a stereo fallback that only an explicit choice retries',async()=>{
 const failed={...spatial,mode:'stereo',fallback:true,reason:'Reading the spatial track failed'};let works=false;
 const h=setup({native:player=>{player.audioState={...spatial,mode:'stereo'};player.setAudioMode=function(mode){this.modes.push(mode);this.audioState=mode==='ambisonic'&&!works&&this.file===natives[0]?failed:{...spatial,mode};this.notify();};}});
 h.el('muted').checked=false;h.el('muted').emit('change');h.el('audio-mode').value='ambisonic';h.el('audio-mode').emit('change');
 await h.context.setPlaylist(natives);await h.context.togglePlayback();const player=h.players[0];
 for(let i=0;i<3;i++)player.notify();h.el('muted').emit('change');h.el('volume').value=.5;h.el('volume').emit('input');
 assert.deepEqual(player.modes,['ambisonic'],'no state update or other preference may start a retry');
 assert.equal(h.text('playback-state'),'Playing locally · stereo audio. Spatial headphones stopped, so this clip switched to stereo. Reason: Reading the spatial track failed.');
 assert.match(h.text('audio-mode-note'),/^Current clip: stereo audio\. Spatial headphones stopped.*failed\. Choose Spatial headphones again to retry\.$/);
 assert.equal(h.el('audio-mode').value,'stereo','choosing Spatial headphones must be a change, or the browser sends no event');
 h.el('audio-mode').value='ambisonic';h.el('audio-mode').emit('change');assert.deepEqual(player.modes,['ambisonic','ambisonic']);assert.equal(h.el('audio-mode').value,'stereo');
 works=true;h.el('audio-mode').value='ambisonic';h.el('audio-mode').emit('change');assert.equal(h.el('audio-mode').value,'ambisonic');assert.equal(h.text('playback-state'),'Playing locally · Head-relative ambisonic headphones.');
 player.audioState=failed;player.notify();await h.context.selectClip(1,true);await settle();assert.deepEqual(h.players[1].modes,['ambisonic'],'the preference survives for the next clip');assert.equal(h.el('audio-mode').value,'ambisonic');
});
test('npm start serves the checkout to this computer only',()=>{
 const {scripts}=JSON.parse(readFileSync(new URL('../package.json',import.meta.url),'utf8'));
 assert.match(scripts.start,/--bind 127\.0\.0\.1\b/,'the folder can hold recordings and .git, and http.server lists directories');
});
test('error-recovery restore in runRelativeSeek ignores replan input and requires restored === true',async()=>{
 let opens=0;
 const h=setup({inspect:async file=>{opens++;if(file===clips[1])throw Error('dest broken');return {nativeCandidate:false,tracks:[],videoTracks:[{}]};}});
 await openAt(h,clips,18,{playing:false});
 // Force destination open attempt on clip 1, which fails and restores clip 0 (browser video)
 const seeking=h.context.seekRelative(5);await settle();
 // Extra seek input arrives while clip 0 is restoring as a browser video
 h.context.seekRelative(5);await settle();
 assert.equal(h.text('filename'),'one.mp4');
 h.video.opened();h.video.seekDone();await seeking;await settle();
 assert.match(h.text('status'),/Kept the original position/);
 assert.equal(h.text('filename'),'one.mp4');assert.equal(h.video.currentTime,18);
});
test('native openFile clears mediaOpening before resuming and leaves manual Play unbounded',async()=>{
 const calls=[];let release,openingDuringPlay;
 const h=setup({native:player=>{
  const origPlay=player.play.bind(player);
  player.play=options=>{
   calls.push(options);
   openingDuringPlay=vm.runInContext('mediaOpening',h.context);
   return new Promise(r=>{release=()=>{r(origPlay());};});
  };
 }});
 await h.context.setPlaylist(natives);
 const manual=h.context.togglePlayback();
 assert.equal(calls.at(-1),undefined,'manual play has no timeout');
 release();await manual;
 const auto=h.context.selectClip(1,true);await settle();
 assert.equal(openingDuringPlay,false,'mediaOpening cleared before resumeWhenReady awaits play()');
 assert.equal(calls.at(-1)?.timeoutMs,5000,'clip changes have a five-second audio resume timeout');
 release();await auto;
});
test('Next tolerates a two-second audio resume but releases playback if the device stays blocked',async t=>{
 t.mock.timers.enable({apis:['setTimeout']});
 const saved=globalThis.AudioContext;
 t.after(()=>{if(saved===undefined)delete globalThis.AudioContext;else globalThis.AudioContext=saved;});
 let blocked=false;
 globalThis.AudioContext=class{
  state='suspended';
  createGain(){return {gain:{},connect(){},disconnect(){}};}
  resume(){return new Promise(resolve=>{if(!blocked)setTimeout(()=>{this.state='running';resolve();},2000);});}
 };
 const h=setup({native:player=>{
  if(player.file===natives[0])return;
  const play=player.play.bind(player);
  player.play=async options=>{
   const audio=await createNativeAudio({audioTracks:[{kind:'pcm-s32le',mode:'stereo',sampleRate:48000,samples:[]}]});
   try{await audio.unlock(false,options);}finally{audio.close();}
   return play();
  };
 }});
 await h.context.setPlaylist(natives);await h.context.togglePlayback();
 h.el('next').emit('click');await settle();
 t.mock.timers.tick(1500);await settle();
 assert.doesNotMatch(h.text('status'),/Playback blocked/);
 t.mock.timers.tick(500);await settle();
 assert.equal(h.players[1].playing,true);assert.equal(h.text('play'),'Pause');
 assert.doesNotMatch(h.text('status'),/Playback blocked/);
 blocked=true;h.el('next').emit('click');await settle();
 t.mock.timers.tick(5000);await settle();
 assert.equal(h.players[2].playing,false);assert.equal(h.text('play'),'Play');
 assert.match(h.text('status'),/Playback blocked: .*Audio device did not resume\. Press Play to continue\./);
 assert.equal(vm.runInContext('pendingPlayback',h.context),0);
});
test('suspended/interrupted AudioContext shows resume message and user controls invoke resumeAudio()',async()=>{
 let resumes=0;
 const h=setup({native:player=>{
  player.resumeAudio=()=>{resumes++;return Promise.reject(Error('ignored'));};
 }});
 await h.context.setPlaylist(natives);
 const player=h.players[0];
 for(const contextState of ['suspended','interrupted']){
  player.notify({playing:true,buffering:true,audio:{available:true,modes:['stereo'],mode:'stereo',contextState}});
  assert.equal(h.text('playback-state'),'Audio device suspended… Click the video to resume, or pause and press Play again.');
 }
 player.notify({playing:true,buffering:true,audio:{available:true,modes:['stereo'],mode:'stereo',contextState:'running'}});
 assert.match(h.text('playback-state'),/^Buffering paired video frames/);
 h.el('muted').checked=false;h.el('muted').emit('change');
 h.el('volume').value=.5;h.el('volume').emit('input');
 h.el('seek').value=250;h.el('seek').emit('input');
 h.el('audio-mode').value='stereo';h.el('audio-mode').emit('change');
 assert.equal(resumes,4);
});
test('canvas clicks and XR mute and seek can resume suspended native audio without pausing',async()=>{
 let resumes=0;
 const h=setup({native:player=>{player.resumeAudio=()=>{resumes++;};}});
 await h.context.setPlaylist(natives);await h.context.togglePlayback();
 const player=h.players[0];
 player.audioState.contextState='suspended';player.notify({buffering:true});
 assert.equal(h.text('play'),'Pause');
 h.el('canvas').emit('click');assert.equal(resumes,1);
 h.el('canvas').emit('xrpanelaction',{detail:{action:'mute'}});assert.equal(resumes,2);
 h.el('canvas').emit('xrpanelaction',{detail:{action:'seek',value:.25}});assert.equal(resumes,3);
 h.el('canvas').emit('xrseek',{detail:5});assert.equal(resumes,4);
 assert.equal(player.playing,true);
 assert.deepEqual(player.seeks,[5,10]);
});
test('mono track satisfies stereo preference and allows switching back from ambisonic',async()=>{
 const h=setup({native:player=>{
  player.audioState=player.file===natives[0]?{available:true,modes:['mono'],mode:'mono'}:{available:true,modes:['mono','ambisonic'],mode:'mono'};
 }});
 h.el('muted').checked=false;h.el('muted').emit('change');
 await h.context.setPlaylist(natives);
 assert.doesNotMatch(h.text('status'),/unavailable/);
 assert.equal(h.text('audio-mode-note'),'Current clip: mono audio.');
 await h.context.selectClip(1,false);
 h.el('audio-mode').value='ambisonic';h.el('audio-mode').emit('change');
 assert.deepEqual(h.players[1].modes,['ambisonic']);
 h.el('audio-mode').value='stereo';h.el('audio-mode').emit('change');
 assert.deepEqual(h.players[1].modes,['ambisonic','stereo']);
});
test('canceled or failed cross-playlist seek resets preloadResumeAfter so preloading can resume',async()=>{
 const h=setup({readDuration:async()=>{throw Error('no duration');}});
 await h.context.setPlaylist(natives);await h.context.togglePlayback();
 h.players[0].currentTime=18;await h.context.seekRelative(5);
 assert.equal(vm.runInContext('preloadResumeAfter',h.context),null);
 h.players[0].notify({playing:true,buffering:false,preparing:false,currentTime:18,duration:20});await settle();
 assert.equal(h.prepared,1,'preload runs after failed cross-clip seek staying on current clip');
 const h2=setup({readDuration:()=>new Promise(()=>{})});
 await h2.context.setPlaylist(natives);await h2.context.togglePlayback();
 h2.players[0].currentTime=18;h2.context.seekRelative(5);await settle();
 h2.context.cancelRelativeSeek(true);
 assert.equal(vm.runInContext('preloadResumeAfter',h2.context),null);
});
test('browser video at readyState 2 near EOF keeps preload only when buffered to within 0.25s of duration',async()=>{
 const h=setup();await openAt(h,clips,19,{playing:true});
 h.video.time=19.5;h.video.readyState=3;h.video.emit('timeupdate');await settle();
 assert.equal(h.prepared,1);
 h.video.readyState=2;h.video.buffered={length:1,end:()=>19.8};
 h.video.emit('timeupdate');await settle();
 assert.equal(h.prepared,1,'buffered to within 0.25s does not discard preload');
 // Now simulate unbuffered readyState 2 -> discards preload, so returning to readyState 3 starts a new one
 h.video.buffered={length:1,end:()=>19.0};h.video.emit('timeupdate');await settle();
 h.video.readyState=3;h.video.emit('timeupdate');await settle();
 assert.equal(h.prepared,2,'unbuffered readyState 2 canceled the preload');
});
test('finishBrowserLoad does not complete while video.seeking is true and failed browser load does not leak blob',async()=>{
 const h=setup();await h.context.setPlaylist(clips);
 h.video.duration=20;h.video.readyState=2;h.video.seeking=true;h.video.emit('loadeddata');
 assert.equal(h.el('play').disabled,true,'seeking prevents premature finishBrowserLoad');
 h.video.seeking=false;h.video.emit('seeked');
 assert.equal(h.el('play').disabled,false);
 // Ensure no pendingBlob survives a failed loadBrowserVideo
 let closed=0;
 const prepared={info:{nativeCandidate:false,tracks:[],videoTracks:[{}]},blob:{size:32*1024*1024},close(){closed++;this.blob=null;}};
 const origCreate=h.context.URL.createObjectURL;
 h.context.URL.createObjectURL=()=>{throw Error('oom');};
 await h.context.openFile(clips[1],{prepared});
 h.context.URL.createObjectURL=origCreate;
 assert.equal(closed,1);assert.equal(prepared.blob,null);
 assert.equal(vm.runInContext('typeof pendingBlob',h.context),'undefined');
});
