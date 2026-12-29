import {test} from 'node:test';
import assert from 'node:assert/strict';
import {inspectFile,formatTime,readMovie} from '../src/inspect.js';
const box=(type,...payload)=>{const data=Buffer.concat(payload);const head=Buffer.alloc(8);head.writeUInt32BE(data.length+8);head.write(type,4);return Buffer.concat([head,data]);};
function track(codec='hvc1',type='vide'){
 const h=Buffer.alloc(12);h.write(type,8);const sample=Buffer.alloc(28);sample.writeUInt16BE(4096,24);sample.writeUInt16BE(1344,26);
 return box('trak',box('mdia',box('hdlr',h),box('minf',box('stbl',box('stsd',Buffer.from([0,0,0,0,0,0,0,1]),box(codec,sample))))));
}
const file=(data,name='clip.mp4')=>new File([data],name);
test('reads track codecs and dimensions',async()=>{const r=await inspectFile(file(box('moov',track())));assert.equal(r.videoTracks[0].codec,'hvc1');assert.equal(r.videoTracks[0].width,4096);assert.equal(r.videoTracks[0].height,1344);assert.equal(r.nativeCandidate,false);});
test('flags .360 files without assuming equirectangular projection',async()=>assert.equal((await inspectFile(file(box('moov',track()),'GS010001.360'))).nativeCandidate,true));
test('MP4 never selects native 360 projection, even with dual MAX-shaped tracks',async()=>assert.equal((await inspectFile(file(box('moov',track(),track())))).nativeCandidate,false));
test('reads ftyp and skips mdat',async()=>{const r=await inspectFile(file(Buffer.concat([box('ftyp',Buffer.from('mp42')),box('mdat',Buffer.alloc(1000)),box('moov',track('avc1'))])));assert.equal(r.brand,'mp42');assert.equal(r.videoTracks[0].codec,'avc1');});
test('rejects truncation and invalid box sizes',async()=>{await assert.rejects(()=>inspectFile(file(Buffer.from([0,0,0,2,109,111,111,118]))),/Invalid/);await assert.rejects(()=>inspectFile(file(Buffer.from([0,0,0,99,109,111,111,118]))),/Truncated/);await assert.rejects(()=>inspectFile(file(Buffer.from([0,0,0]))),/Truncated/);});
test('rejects absent movie metadata',async()=>await assert.rejects(()=>inspectFile(file(box('mdat',Buffer.alloc(1)))),/No MP4/));
test('supports extended size and zero-size final boxes',async()=>{const payload=track();const h=Buffer.alloc(16);h.writeUInt32BE(1);h.write('moov',4);h.writeBigUInt64BE(BigInt(payload.length+16),8);assert.equal((await inspectFile(file(Buffer.concat([h,payload])))).videoTracks.length,1);const zero=box('moov',track());zero.writeUInt32BE(0);assert.equal((await inspectFile(file(zero))).videoTracks.length,1);});
test('does not read video payloads',async()=>{const data=Buffer.concat([box('mdat',Buffer.alloc(1024*1024)),box('moov',track())]);const reads=[];const input={size:data.length,name:'large.mp4',slice(start,end){reads.push(end-start);return new Blob([data.subarray(start,end)]);}};await inspectFile(input);assert.ok(reads.reduce((a,b)=>a+b,0)<1024);});
test('formats finite time safely',()=>{assert.equal(formatTime(NaN),'0:00');assert.equal(formatTime(-1),'0:00');assert.equal(formatTime(125),'2:05');});
test('rejects oversized movie metadata without reading it',async()=>{const h=Buffer.alloc(8);h.writeUInt32BE(17*1024*1024);h.write('moov',4);let reads=0;const input={size:17*1024*1024,name:'large.360',slice(a,b){reads++;return new Blob([Buffer.concat([h,Buffer.alloc(24)]).subarray(0,b-a)]);}};await assert.rejects(()=>inspectFile(input),/16 MiB/);assert.equal(reads,1);});
test('rejects malformed nested sample entry',async()=>{const data=box('moov',track());data.writeUInt32BE(999999,data.length-36);await assert.rejects(()=>inspectFile(file(data)),/exceeds/);});
test('browser fallback leaves non-ISO containers to the HTML media decoder, but keeps .360 failures explicit',async()=>{
 for(const name of ['clip.webm','clip.ogv','clip.mkv','clip.mov','clip.mp4']){
  const info=await inspectFile(file(Buffer.from('not ISO BMFF'),name),{allowBrowser:true});assert.equal(info.browserFallback,true);assert.equal(info.nativeCandidate,false);
 }
 await assert.rejects(inspectFile(file(Buffer.from('bad'),'clip.360'),{allowBrowser:true}),/Truncated/);
});
test('multiple ordinary video tracks are not mistaken for the supported MAX layout',async()=>{
 const info=await inspectFile(file(box('moov',track('avc1'),track('avc1'))),{allowBrowser:true});assert.equal(info.nativeCandidate,false);
});

test('short header or moov reads are truncation, not partial metadata',async()=>{
 const data=Buffer.concat([box('ftyp',Buffer.from('mp42')),box('moov',track())]);
 const shortMoov={size:data.length,name:'clip.360',slice:(a,b)=>new Blob([data.subarray(a,Math.min(b,a+20))])};
 await assert.rejects(()=>inspectFile(shortMoov),/Truncated/);
 const shortHeader={size:data.length,name:'clip.360',slice:(a,b)=>new Blob([data.subarray(a,Math.min(b,a+4))])};
 await assert.rejects(()=>inspectFile(shortHeader),/Truncated/);
});

// Counts physical reads of one synthetic file.
function counted(data,{failFirst=false}={}){let reads=0;return {size:data.length,name:'clip.360',get reads(){return reads;},slice(a,b){const n=++reads;return {async arrayBuffer(){if(failFirst&&n===1)throw new Error('Transient read');return Uint8Array.from(data.subarray(a,b)).buffer;}};}};}
test('a clip reads its movie metadata from storage once, even for concurrent users',async()=>{
 const input=counted(Buffer.concat([box('mdat',Buffer.alloc(64)),box('moov',track())]));
 const [a,b]=await Promise.all([readMovie(input),readMovie(input)]);assert.equal(a.moov,b.moov);
 await inspectFile(input);assert.equal(input.reads,3,'two box headers and one movie box');
});
test('failed metadata reads are retried, and old clips are dropped before metadata exceeds its budget',async()=>{
 const moov=Buffer.concat([box('mdat',Buffer.alloc(64)),box('moov',track())]),flaky=counted(moov,{failFirst:true});
 await assert.rejects(readMovie(flaky),/Transient/);assert.equal((await inspectFile(flaky)).videoTracks.length,1);
 const large=Array.from({length:3},()=>counted(box('moov',box('free',Buffer.alloc(12*1024*1024)))));
 for(const input of large)await readMovie(input);
 await readMovie(large[2]);assert.equal(large[2].reads,2,'recent clips stay cached');
 await readMovie(large[0]);assert.equal(large[0].reads,4,'the oldest was dropped to stay within 16 MiB');
});
