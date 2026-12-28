// Shared compressed-input cache. The budget includes reads still in flight:
// Blob.arrayBuffer() cannot be aborted, even when a seek cancels its consumer.
// Nothing can be shown until every chunk that holds the first samples has arrived:
// one, or a few when the tracks or telemetry lie apart. So chunk size sets how long a
// clip takes to open. Lookahead, not chunk size, protects playback from stalls.
export const LARGE_FILE_CHUNK_BYTES=8*1024*1024;
export const LARGE_FILE_CACHE_CHUNKS=32;
const MAX_SAMPLE_BYTES=32*1024*1024;
const aborted=()=>new DOMException('Local video read was canceled.','AbortError');

export function createChunkedInput(file,{chunkBytes=LARGE_FILE_CHUNK_BYTES,maxChunks=LARGE_FILE_CACHE_CHUNKS,maxConcurrentReads=2,lookaheadChunks=Math.max(1,Math.floor(maxChunks/4)),tracks=[]}={}){
 if(!Number.isSafeInteger(file.size)||file.size<1||!Number.isSafeInteger(chunkBytes)||chunkBytes<1||!Number.isInteger(maxChunks)||maxChunks<4||!Number.isInteger(maxConcurrentReads)||maxConcurrentReads<1||maxConcurrentReads>2||!Number.isInteger(lookaheadChunks)||lookaheadChunks<1)throw new Error('Invalid local input buffer limits.');
 const budget=chunkBytes*maxChunks;
 if(!Number.isSafeInteger(budget))throw new Error('Invalid local input buffer budget.');
 const consumerCount=Math.max(2,tracks.length);
 if(consumerCount>8)throw new Error('Too many local media consumers.');
 const entries=new Map(),requests=new Map(),current=Array.from({length:consumerCount},()=>[]),ahead=Array.from({length:consumerCount},()=>[]),hints=Array(consumerCount).fill(null);
 let generation=0,closed=false,prepared=false,scheduled=false,clock=0,reservedBytes=0,activeReads=0;
 const stats={readOperations:0,bytesRead:0,cacheHits:0,readMilliseconds:0,maxReadMilliseconds:0,prefetchReadOperations:0,prefetchHits:0,canceledReads:0,discardedReads:0,maxReservedBytes:0,maxActiveReads:0,sampleBytesCopied:0};
 const keysFor=sample=>{
  const first=Math.floor(sample.offset/chunkBytes),last=Math.floor((sample.offset+sample.size-1)/chunkBytes);
  return Array.from({length:last-first+1},(_,i)=>first+i);
 };
 // How soon some track needs this chunk: 0 is its very next one, Infinity is not wanted.
 const distance=key=>Math.min(...ahead.map(keys=>{const at=keys.indexOf(key);return at<0?Infinity:at;}));
 const wanted=key=>distance(key)<Infinity;
 const protectedKey=key=>current.some(keys=>keys.includes(key));
 function entryFor(key){
  let entry=entries.get(key);
  if(!entry){const start=key*chunkBytes;entry={key,start,end:Math.min(file.size,start+chunkBytes),state:'queued',refs:0,lastUse:++clock,data:null,generation};entries.set(key,entry);}
  return entry;
 }
 function releaseRequest(request,error,data){
  if(requests.get(request.trackIndex)!==request)return;
  requests.delete(request.trackIndex);request.entries.forEach(entry=>entry.refs--);
  if(error)request.reject(error);else request.resolve(data);
 }
 function finishRequests(){
  for(const request of requests.values()){
   const failed=request.entries.find(entry=>entry.state==='error');
   if(failed){releaseRequest(request,failed.error);continue;}
   // Return an exact sample-owned buffer: a tiny sample must not keep an
   // evicted cache chunk alive while WebCodecs copies its input.
   // Copy and release each chunk as soon as it is ready. Holding one while
   // waiting for the next lets four distant readers fill the budget and deadlock.
   try{
    const {offset,size}=request.sample;
    for(const entry of request.entries.filter(entry=>entry.state==='ready')){
     request.data??=new Uint8Array(size);
     const start=Math.max(offset,entry.start),end=Math.min(offset+size,entry.end);request.data.set(new Uint8Array(entry.data,start-entry.start,end-start),start-offset);
     entry.lastUse=++clock;entry.refs--;request.entries.splice(request.entries.indexOf(entry),1);
    }
    if(!request.entries.length){stats.sampleBytesCopied+=size;prepared=true;releaseRequest(request,null,request.data);}
   }catch(error){releaseRequest(request,error);}
  }
 }
 function makeRoom(entry,demand){
  const size=entry.end-entry.start;
  while(reservedBytes+size>budget){
   // Speculation cannot evict any track's current or upcoming chunks. A demand
   // may, but it gives up the chunk that is needed last.
   const ready=[...entries.values()].filter(other=>other.state==='ready'&&!other.refs).map(other=>({other,distance:distance(other.key)}));
   const order=(a,b)=>(a.distance===b.distance?0:b.distance-a.distance)||a.other.lastUse-b.other.lastUse;
   let victim=ready.filter(({other,distance})=>!protectedKey(other.key)&&(demand||distance===Infinity)).sort(order)[0]?.other;
   // Audio can occupy a third distant region. Previously-used current keys
   // are only a preference. Ready chunks were already copied to their readers
   // and at most two of the four or more slots are loading, so a demand always
   // finds room here: every distant reader can progress.
   if(!victim&&demand)victim=ready.sort((a,b)=>a.other.lastUse-b.other.lastUse)[0]?.other;
   if(!victim)return false;
   entries.delete(victim.key);reservedBytes-=victim.end-victim.start;victim.data=null;
  }
  return true;
 }
 function queueDrain(){if(!scheduled&&!closed){scheduled=true;queueMicrotask(drain);}}
 function startRead(entry){
  entry.state='loading';entry.speculative=!entry.refs;
  const bytes=entry.end-entry.start;reservedBytes+=bytes;activeReads++;
  stats.readOperations++;if(entry.speculative)stats.prefetchReadOperations++;
  stats.maxReservedBytes=Math.max(stats.maxReservedBytes,reservedBytes);stats.maxActiveReads=Math.max(stats.maxActiveReads,activeReads);
  const start=performance.now();
  // Attach both handlers immediately, including for speculative reads.
  Promise.resolve().then(()=>file.slice(entry.start,entry.end).arrayBuffer()).then(data=>settled(data,null),error=>settled(null,error));
  function settled(data,error){
   activeReads--;const elapsed=performance.now()-start;stats.readMilliseconds+=elapsed;stats.maxReadMilliseconds=Math.max(stats.maxReadMilliseconds,elapsed);stats.bytesRead+=data?.byteLength||0;
   if(closed||entry.generation!==generation||entries.get(entry.key)!==entry){reservedBytes-=bytes;stats.discardedReads++;queueDrain();return;}
   if(!error&&data?.byteLength!==bytes)error=new Error('Truncated video input chunk.');
   if(error){
    reservedBytes-=bytes;
    // A reader may already be waiting when a prefetch fails. All such readers
    // share one foreground retry, whose failure reaches finishRequests().
    if(entry.speculative||!entry.refs)entry.state='retry';
    else{entry.state='error';entry.error=error;}
   }else{entry.state='ready';entry.data=data;entry.lastUse=++clock;}
   queueDrain();
  }
 }
 function drain(){
  scheduled=false;if(closed)return;
  finishRequests();
  // Bound queued work as well as allocations. Only declared consumers and their
  // next sample-table transitions can request background work.
  for(const [key,entry] of entries){
   // Current readers have received the foreground error. A later request
   // may try again, but lookahead alone must never trigger a retry.
   if(entry.state==='error'){entry.state='retry';delete entry.error;}
   if(!entry.refs&&!wanted(key)&&(entry.state==='queued'||entry.state==='retry'))entries.delete(key);
  }
  for(const keys of ahead)for(const key of keys)entryFor(key);
  while(activeReads<maxConcurrentReads){
   const all=[...entries.values()];
   let queued=all.filter(entry=>entry.refs>0&&(entry.state==='retry'||entry.state==='queued')).sort((a,b)=>a.lastUse-b.lastUse);
   // While a reader is waiting, lookahead must not share the disk with it. Then
   // fill every track evenly, nearest chunks first.
   if(!queued.length&&!all.some(entry=>entry.refs>0&&entry.state==='loading'))queued=all.filter(entry=>entry.state==='queued'&&wanted(entry.key)).sort((a,b)=>distance(a.key)-distance(b.key)||a.lastUse-b.lastUse);
   let started=false;
   for(const entry of queued){if(makeRoom(entry,Boolean(entry.refs))){startRead(entry);started=true;break;}}
   if(!started)break;
  }
 }
 function updateAhead(sample,trackIndex,sampleIndex,keys){
  const samples=tracks[trackIndex]?.samples;
  if(!samples){const next=keys.at(-1)+1,left=Math.ceil(file.size/chunkBytes)-next;ahead[trackIndex]=Array.from({length:Math.max(0,Math.min(lookaheadChunks,left))},(_,i)=>next+i);return;}
  const previous=hints[trackIndex],signature=keys.join(',');
  if(previous&&previous.signature===signature&&sampleIndex>=previous.index&&sampleIndex<previous.nextIndex){ahead[trackIndex]=previous.keys;return;}
  const next=[];let nextIndex=samples.length,seen=-1;
  for(let index=sampleIndex+1;index<samples.length&&next.length<lookaheadChunks;index++){
   const {offset,size}=samples[index],first=Math.floor(offset/chunkBytes),last=Math.floor((offset+size-1)/chunkBytes);
   if(first===seen&&last===seen)continue;
   for(let key=first;key<=last&&next.length<lookaheadChunks;key++)if(!keys.includes(key)&&!next.includes(key)){next.push(key);if(nextIndex===samples.length)nextIndex=index;}
   seen=last;
  }
  ahead[trackIndex]=next;hints[trackIndex]={signature,index:sampleIndex,nextIndex,keys:next};
 }
 // Switching audio releases one consumer immediately. Its physical read may
 // still serve the video tracks, or a quick switch back to the same audio.
 function cancelTrack(trackIndex){
  const request=requests.get(trackIndex);
  if(request){stats.canceledReads++;releaseRequest(request,aborted());}
  current[trackIndex]=[];ahead[trackIndex]=[];hints[trackIndex]=null;
 }
 function reset(){
  generation++;
  for(let i=0;i<consumerCount;i++)cancelTrack(i);
  for(const [key,entry] of entries){
   if(entry.state==='ready'&&!closed)entry.generation=generation;
   else{entries.delete(key);if(entry.state==='ready'){reservedBytes-=entry.end-entry.start;entry.data=null;}}
  }
  // Loading entries removed above still own their reservations until settled.
 }
 return {
  read(sample,trackIndex=0,sampleIndex=0,prefetch=true){
   if(closed)return Promise.reject(new Error('Local video input is closed.'));
   const {offset,size}=sample;
   if(!Number.isSafeInteger(offset)||!Number.isSafeInteger(size)||offset<0||size<=0||size>MAX_SAMPLE_BYTES||!Number.isSafeInteger(offset+size)||offset+size>file.size)return Promise.reject(new Error('Sample points outside the local file or exceeds the safety limit.'));
   if(!Number.isInteger(trackIndex)||trackIndex<0||trackIndex>=consumerCount)return Promise.reject(new Error('Invalid video track index.'));
   if(requests.has(trackIndex))return Promise.reject(new Error('A video track already has a pending sample read.'));
   const keys=keysFor(sample);
   if(keys.length>maxChunks)return Promise.reject(new Error('Sample exceeds the chunk buffer safety limit.'));
   current[trackIndex]=keys;
   const needed=keys.map(entryFor);
   needed.forEach(entry=>{if(entry.state==='error'&&!entry.refs){entry.state='retry';delete entry.error;}entry.refs++;entry.lastUse=++clock;});
   if(needed.every(entry=>entry.state==='ready'))stats.cacheHits++;
   if(needed.some(entry=>entry.speculative&&(entry.state==='ready'||entry.state==='loading')))stats.prefetchHits++;
   if(prefetch)updateAhead(sample,trackIndex,sampleIndex,keys);
   const result=new Promise((resolve,reject)=>requests.set(trackIndex,{sample,trackIndex,entries:needed,resolve,reject}));
   queueDrain();return result;
  },
  reset,cancelTrack,
  close(){if(closed)return;closed=true;reset();},
  getDiagnostics(){return {...stats,cachedBytes:[...entries.values()].reduce((sum,entry)=>sum+(entry.data?.byteLength||0),0),reservedBytes,activeReads,readAheadBytes:chunkBytes,cacheLimitBytes:budget,maxConcurrentReads};},
  getInputState(){return {strategy:'chunked-prefetch',preparing:!prepared&&!closed,chunkBytes,cacheLimitBytes:budget,maxConcurrentReads};}
 };
}
