import {test} from 'node:test';
import assert from 'node:assert/strict';
import {parseGpmfOrientation} from '../src/gpmf.js';
import {createMovieInput,SMALL_FILE_PRELOAD_BYTES} from '../src/native-demux.js';
import {maxSamplingQuaternion,createMaxStabilization} from '../src/max-stabilization.js';
import {normalizeQuaternion,multiplyQuaternion,conjugateQuaternion,quaternionMatrix,multiplyMatrix3,viewRotationMatrix} from '../src/quaternion.js';
const near=(a,b,e=1e-6)=>{assert.equal(a.length,b.length);a.forEach((x,i)=>assert.ok(Math.abs(x-b[i])<e,`${i}: ${x} != ${b[i]}`));};
const identity=[1,0,0,0],axis=(axis,angle)=>[Math.cos(angle/2),...Array.from({length:3},(_,i)=>i===axis?Math.sin(angle/2):0)];
const box=(type,...parts)=>{const p=Buffer.concat(parts),h=Buffer.alloc(8);h.writeUInt32BE(p.length+8);h.write(type,4);return Buffer.concat([h,p]);};
const words=(...n)=>{const b=Buffer.alloc(n.length*4);n.forEach((x,i)=>b.writeUInt32BE(x,i*4));return b;};
const klv=(key,type,size,count,raw)=>{const h=Buffer.alloc(8),data=Buffer.alloc(Math.ceil(raw.length/4)*4);h.write(key);h[4]=type.charCodeAt(0);h[5]=size;h.writeUInt16BE(count,6);raw.copy(data);return Buffer.concat([h,data]);};
const nested=(key,...items)=>{const raw=Buffer.concat(items);return klv(key,'\0',1,raw.length,raw);};
function packet(cori,iori=cori.map(()=>identity),total=cori.length,{scale=32767,stamp=151599}={}){
 const stream=(key,values)=>{const raw=Buffer.alloc(values.length*8);values.flat().forEach((x,i)=>raw.writeInt16BE(Math.round(x*scale),i*2));const scal=Buffer.alloc(2);scal.writeInt16BE(scale);const stmp=Buffer.alloc(8);stmp.writeBigUInt64BE(BigInt(stamp));return nested('STRM',klv('STMP','J',8,1,stmp),klv('TSMP','L',4,1,words(total)),klv('SCAL','s',2,1,scal),klv(key,'s',8,values.length,raw));};
 return nested('DEVC',stream('CORI',cori),stream('IORI',iori));
}
function fixture(packets,{offset=8,delta=1000}={}){
 const data=Buffer.concat(packets),stbl=box('stbl',box('stsd',words(0,1),box('gpmd',Buffer.alloc(8))),box('stsz',words(0,0,packets.length,...packets.map(x=>x.length))),box('stts',words(0,1,packets.length,delta)),box('stsc',words(0,1,1,packets.length,1)),box('stco',words(0,1,offset)));
 return new File([box('mdat',data),box('moov',box('trak',box('mdia',box('mdhd',words(0,0,0,1000,packets.length*delta)),box('minf',stbl))))],'synthetic.360');
}
const frames=n=>Array.from({length:n},(_,i)=>({timestamp:i*40000,duration:40000}));
test('GPMF scalar divisor and stream-local counters decode signed scalar-first quaternions',()=>{
 const streams=parseGpmfOrientation(packet([identity,axis(0,.3)]));assert.deepEqual(streams.map(s=>[s.key,s.total,s.values.length]),[['CORI',2,2],['IORI',2,2]]);near(streams[0].values[1],axis(0,.3),1/32767);assert.equal(streams[0].stamp,151599);
});
test('GPMF malformed nesting, zero scale and non-unit quaternion are rejected',()=>{
 const p=packet([identity]);assert.throws(()=>parseGpmfOrientation(p.subarray(0,p.length-1)),/length/);assert.throws(()=>parseGpmfOrientation(packet([identity],undefined,1,{scale:0})),/shape/);assert.throws(()=>parseGpmfOrientation(packet([[0,0,0,0]])),/norm/);let deep=klv('SCAL','s',2,1,Buffer.from([0,1]));for(let i=0;i<10;i++)deep=nested('DEVC',deep);assert.throws(()=>parseGpmfOrientation(deep),/nesting/);
});
test('sampling quaternion implements inverse CORI/IORI camera product, with noncommuting axes',()=>{
 const c=axis(0,.4),i=axis(1,.8),source=q=>[q[0],-q[1],q[2],q[3]];
 const expected=conjugateQuaternion(multiplyQuaternion(source(c),source(i)));
 near(maxSamplingQuaternion(c,i),expected);assert.ok(Math.abs(maxSamplingQuaternion(c,i)[3]-maxSamplingQuaternion(i,c)[3])>.1);
});
test('quaternion normalization and matrix composition agree',()=>{
 const q=axis(1,.7);near(normalizeQuaternion(q.map(x=>x*3)),q);
 near(multiplyMatrix3(quaternionMatrix(q),quaternionMatrix(axis(0,.2))),quaternionMatrix(multiplyQuaternion(q,axis(0,.2))));near(viewRotationMatrix(.7,.2),quaternionMatrix(multiplyQuaternion(q,axis(0,.2))));assert.throws(()=>normalizeQuaternion([0,0,0,0]),/Zero/);assert.throws(()=>normalizeQuaternion([1,NaN,0,0]),/Invalid/);
});
test('frame ordinal alignment ignores STMP offset and padded metadata packet duration',async()=>{
 const qs=[axis(0,.1),axis(0,.2),axis(0,.3),axis(0,.4),axis(0,.5)];
 const file=fixture([packet(qs.slice(0,2),undefined,102),packet(qs.slice(2),undefined,105,{stamp:2222222})]);
 let reads=0;const s=await createMaxStabilization(file,frames(4),async p=>{reads++;return new Uint8Array(await file.slice(p.offset,p.offset+p.size).arrayBuffer());});
 assert.equal(reads,0,'metadata initialization does not scan payloads');near(await s.prepare(0),identity);
 near(await s.prepare(120000),axis(0,.3),.0001);near(await s.prepare(40000),axis(0,.1),.0001);
 assert.equal(reads,2);assert.equal(s.getDiagnostics().frameAlignment,'encoded-frame-ordinal');assert.equal(s.getDiagnostics().horizonLeveling,false);s.close();assert.equal(await s.prepare(0),null);
});
test('missing and malformed metadata fail open rather than break video',async()=>{
 const absent=new File([box('moov')],'no-telemetry.360'),s=await createMaxStabilization(absent,frames(2));assert.equal(await s.prepare(0),null);assert.equal(s.getDiagnostics().status,'absent');
 const broken=await createMaxStabilization(fixture([packet([identity])],{offset:999999}),frames(2));assert.equal(await broken.prepare(0),null);assert.match(broken.getDiagnostics().reason,/outside/);
 const corrupt=await createMaxStabilization(fixture([Buffer.alloc(16)]),frames(2));assert.equal(await corrupt.prepare(0),null);assert.equal(corrupt.getDiagnostics().status,'unavailable');
});
test('stabilization diagnostics distinguish truncated metadata, sample windows and chunks',async()=>{
 const broken=await createMaxStabilization(new Blob([Buffer.alloc(4)]),frames(2));
 assert.equal(broken.getDiagnostics().reason,'Truncated MP4 box header.');broken.close();
 for(const [size,reason] of [[64,'Truncated video sample read window.'],[SMALL_FILE_PRELOAD_BYTES+1,'Truncated video input chunk.']]){
  const file={size,slice:()=>new Blob([Buffer.alloc(1)])};
  const metadata={samples:[{offset:0,size:8,timestamp:0}]};
  const input=createMovieInput(file,[metadata]);
  const s=await createMaxStabilization(file,frames(2),sample=>input.read(sample,0,0),metadata);
  try{
   assert.equal(await s.prepare(0),null);
   assert.equal(s.getDiagnostics().reason,reason);
  }finally{s.close();input.close();}
 }
});
test('stabilization diagnostics omit private paths from metadata and packet read errors',async()=>{
 for(const failure of [new DOMException('Cannot open /private/Trip.360','NotReadableError'),Error('Could not read Trip.360'),Error('Truncated video input chunk. Trip.360')]){
  const fail=async()=>{throw failure;};
  const unreadable={size:100,slice:()=>({arrayBuffer:fail})};
  for(const file of [unreadable,fixture([packet([identity])])]){
   const s=await createMaxStabilization(file,frames(2),fail);
   assert.equal(await s.prepare(0),null);
   const report=s.getDiagnostics();
   assert.equal(report.status,'unavailable');
   assert.doesNotMatch(JSON.stringify(report),/private|Trip/);
   assert.match(report.reason,/read.*telemetry/i);
   s.close();
  }
 }
});
test('bounded telemetry cache handles distant seeks and close during pending input',async()=>{
 const qs=Array.from({length:10},(_,i)=>axis(0,i*.02));const file=fixture(qs.map((q,i)=>packet([q],undefined,i+1)),{delta:40});
 let reads=0;const s=await createMaxStabilization(file,frames(10),async p=>{reads++;return new Uint8Array(await file.slice(p.offset,p.offset+p.size).arrayBuffer());});
 for(let i=0;i<10;i++){near(await s.prepare(i*40000),axis(0,i*.02),.0001);assert.ok(s.getDiagnostics().cachedPackets<=4);}near(await s.prepare(40000),axis(0,.02),.0001);assert.equal(reads,11);s.close();
 let finish;const pending=await createMaxStabilization(file,frames(10),p=>new Promise(resolve=>{finish=async()=>resolve(new Uint8Array(await file.slice(p.offset,p.offset+p.size).arrayBuffer()));}));const result=pending.prepare(0);pending.close();await finish();assert.equal(await result,null);assert.equal(pending.getDiagnostics().cachedPackets,0);
});
test('concurrent preparation shares its initial read and consistently retains first-frame reference',async()=>{
 const file=fixture([packet([axis(2,.1),axis(2,.2)])]);let reads=0;
 const s=await createMaxStabilization(file,frames(2),async p=>{reads++;await new Promise(resolve=>setImmediate(resolve));return new Uint8Array(await file.slice(p.offset,p.offset+p.size).arrayBuffer());});
 const [a,b]=await Promise.all([s.prepare(0),s.prepare(40000)]);near(a,identity);near(b,axis(2,-.1),.0001);assert.equal(reads,1);s.close();
});
test('a canceled input read does not permanently disable stabilization after seeking',async()=>{
 const file=fixture([packet([identity,axis(1,.2)])]);let first=true;
 const s=await createMaxStabilization(file,frames(2),async p=>{if(first){first=false;throw new DOMException('Seek canceled','AbortError');}return new Uint8Array(await file.slice(p.offset,p.offset+p.size).arrayBuffer());});
 assert.equal(await s.prepare(0),null);assert.equal(s.getDiagnostics().enabled,true);near(await s.prepare(40000),axis(1,-.2),.0001);s.close();
});

test('seek during initial telemetry read cannot inherit an obsolete promise or delete its replacement',async()=>{
 const file=fixture([packet([axis(0,.1),axis(0,.3)])]),requests=[];
 const s=await createMaxStabilization(file,frames(2),sample=>new Promise(resolve=>requests.push(async()=>resolve(new Uint8Array(await file.slice(sample.offset,sample.offset+sample.size).arrayBuffer())))));
 const stale=s.prepare(0);assert.equal(requests.length,1);s.reset();const current=s.prepare(40000);assert.equal(requests.length,2);
 await requests[0]();assert.equal(await stale,null);assert.equal(s.getDiagnostics().pendingPackets,1);assert.equal(s.getDiagnostics().cachedPackets,0);
 await requests[1]();near(await current,axis(0,.2),.0001);assert.equal(s.getDiagnostics().enabled,true);assert.equal(s.getDiagnostics().packetsRead,1);s.close();
});

test('seek during a later telemetry read keeps the first-frame reference and rejects stale cache writes',async()=>{
 const file=fixture([.1,.2,.3].map((a,i)=>packet([axis(0,a)],undefined,i+1)),{delta:40}),requests=[];
 const s=await createMaxStabilization(file,frames(3),(sample,index)=>new Promise(resolve=>requests.push({index,finish:async()=>resolve(new Uint8Array(await file.slice(sample.offset,sample.offset+sample.size).arrayBuffer()))})));
 const first=s.prepare(0);await requests[0].finish();near(await first,identity);
 const stale=s.prepare(40000);s.reset();const current=s.prepare(80000);
 assert.deepEqual(requests.map(r=>r.index),[0,1,2]);await requests[1].finish();assert.equal(await stale,null);assert.equal(s.getDiagnostics().pendingPackets,1);
 await requests[2].finish();near(await current,axis(0,.2),.0001);assert.equal(s.getDiagnostics().cachedPackets,2);assert.equal(s.getDiagnostics().enabled,true);s.close();
});

test('concurrent preparations serialize distinct packets for the dedicated shared-input consumer',async()=>{
 const file=fixture([0,.1,.2].map((a,i)=>packet([axis(0,a)],undefined,i+1)),{delta:40});let active=0,maxActive=0;
 const s=await createMaxStabilization(file,frames(3),async sample=>{active++;maxActive=Math.max(maxActive,active);await new Promise(resolve=>setImmediate(resolve));const bytes=new Uint8Array(await file.slice(sample.offset,sample.offset+sample.size).arrayBuffer());active--;return bytes;});
 await s.prepare(0);const [a,b]=await Promise.all([s.prepare(40000),s.prepare(80000)]);near(a,axis(0,.1),.0001);near(b,axis(0,.2),.0001);assert.equal(maxActive,1);assert.equal(s.getDiagnostics().pendingPackets,0);s.close();
});

// Telemetry and video may stop on different frames. counts: samples per packet.
const spinning=(counts,{gapAt=-1,gap=0}={})=>{let n=0;return fixture(counts.map((count,i)=>{if(i===gapAt)n+=gap;const qs=Array.from({length:count},(_,k)=>axis(0,(n+k)*.01));n+=count;return packet(qs,undefined,n);}));};
for(const [name,counts,last] of [['one sample short',[25,25,25,24],98],['a whole final packet short',[25,25,25],74],['three samples long',[25,25,25,28],99],['one packet long',[25,25,25,50],99]])test(`telemetry ${name} keeps the final view and stays enabled`,async()=>{
 const s=await createMaxStabilization(spinning(counts),frames(100)),held=99-last;
 near(await s.prepare(99*40000),axis(0,last*.01),.0001);assert.equal(s.getDiagnostics().enabled,true,'seeking straight to the end is safe');
 for(let i=0;i<100;i++)near(await s.prepare(i*40000),axis(0,Math.min(i,last)*.01),.0001);
 near(await s.prepare(0),identity);near(await s.prepare(50*40000),axis(0,.5),.0001);
 const d=s.getDiagnostics();assert.equal(d.status,'ready');assert.equal(d.heldTailFrames,held?held+1:0);s.close();
});
test('short clips tolerate a small telemetry mismatch in either direction',async()=>{
 for(const count of [9,8,12]){const s=await createMaxStabilization(spinning([count]),frames(10));near(await s.prepare(9*40000),axis(0,Math.min(9,count-1)*.01),.0001);near(await s.prepare(0),identity);assert.equal(s.getDiagnostics().enabled,true);s.close();}
});
test('telemetry that is not frame-aligned is still rejected',async()=>{
 for(const [name,file,video,frame,reason] of [
  ['more than one packet short',spinning([25,25,25]),101,100,/cover/],
  ['more than one packet long',spinning([25,25,25,51]),100,99,/counters/],
  ['a gap between packets',spinning([25,25,25,22],{gapAt:2,gap:3}),100,51,/cover/],
  ['half as many samples as frames',spinning([15]),30,25,/cover/],
  ['twice as many samples as frames',spinning([60]),30,0,/counters/],
  ['a counter that restarts',fixture([packet([identity,identity],undefined,102),packet([identity,identity],undefined,2)]),4,3,/counters/],
  ['a truncated final packet',fixture([packet([identity,identity]),Buffer.alloc(16)]),40,39,/record|streams/]
 ]){
  const s=await createMaxStabilization(file,frames(video));assert.equal(await s.prepare(frame*40000),null,name);
  const d=s.getDiagnostics();assert.equal(d.status,'unavailable',name);assert.match(d.reason,reason,name);assert.equal(await s.prepare(0),null,name);s.close();
 }
});
test('empty telemetry timescale and edit-list boxes report fixed reasons, not DataView errors',async()=>{
 const stbl=box('stbl',box('stsd',words(0,1),box('gpmd',Buffer.alloc(8))));
 const emptyMdhd=new File([box('moov',box('trak',box('mdia',box('minf',stbl),box('mdhd'))))],'synthetic.360');
 const s=await createMaxStabilization(emptyMdhd,frames(2));
 assert.equal(await s.prepare(0),null);assert.equal(s.getDiagnostics().reason,'Invalid telemetry timescale.');s.close();
 const mdhd=box('mdhd',words(0,0,0,1000,2000));
 const emptyElst=new File([box('moov',box('trak',box('mdia',mdhd,box('minf',stbl)),box('edts',box('elst'))))],'synthetic.360');
 const t=await createMaxStabilization(emptyElst,frames(2));
 assert.equal(await t.prepare(0),null);assert.equal(t.getDiagnostics().reason,'Truncated telemetry edit list.');t.close();
});
test('a canceled packet read does not fail a different packet waiting for the read slot',async()=>{
 const file=fixture([packet([identity]),packet([axis(0,.1)],undefined,2),packet([axis(0,.2)],undefined,3)],{delta:40});
 let abortOnce=true;
 const s=await createMaxStabilization(file,frames(3),async(sample,index)=>{
  if(index===1&&abortOnce){abortOnce=false;await new Promise(resolve=>setImmediate(resolve));throw new DOMException('Seek canceled','AbortError');}
  return new Uint8Array(await file.slice(sample.offset,sample.offset+sample.size).arrayBuffer());
 });
 near(await s.prepare(0),identity);
 const [canceled,waiting]=await Promise.all([s.prepare(40000),s.prepare(80000)]);
 assert.equal(canceled,null);near(waiting,axis(0,.2),.0001);
 assert.equal(s.getDiagnostics().enabled,true);s.close();
});

test('GPMF allows empty KLV records and ignores unsupported SCAL/TSMP/STMP in unrelated sensor streams',()=>{
 const emptyKlv=klv('EMPT','L',0,0,Buffer.alloc(0));
 // A named empty record is valid. An all-zero header starts trailing padding.
 assert.throws(()=>parseGpmfOrientation(Buffer.concat([packet([identity]),Buffer.alloc(8),emptyKlv])),/length/);
 const weirdGps=nested('STRM',klv('SCAL','?',1,4,Buffer.from('junk')),klv('TSMP','c',1,2,Buffer.from('no')),klv('STMP','J',8,1,Buffer.from([0xff,0xff,0xff,0xff,0xff,0xff,0xff,0xff])),klv('GPS5','l',20,0,Buffer.alloc(0)));
 const hugeStmp=Buffer.from([0xff,0xff,0xff,0xff,0xff,0xff,0xff,0xff]);
 const raw=Buffer.alloc(8);raw.writeInt16BE(32767,0);
 const orient=key=>nested('STRM',klv('STMP','J',8,1,hugeStmp),klv('TSMP','L',4,1,words(1)),klv('SCAL','s',2,1,Buffer.from([127,255])),klv(key,'s',8,1,raw));
 const pkt=nested('DEVC',emptyKlv,weirdGps,orient('CORI'),orient('IORI'));
 const streams=parseGpmfOrientation(pkt);
 assert.deepEqual(streams.map(s=>[s.key,s.total,s.values.length]),[['CORI',1,1],['IORI',1,1]]);
 // size===0 with count>0 is still rejected; empty CORI is still rejected
 assert.throws(()=>parseGpmfOrientation(nested('DEVC',klv('BADK','L',0,2,Buffer.alloc(0)))),/length/);
 assert.throws(()=>parseGpmfOrientation(nested('DEVC',nested('STRM',klv('TSMP','L',4,1,words(1)),klv('SCAL','s',2,1,Buffer.from([127,255])),klv('CORI','s',0,0,Buffer.alloc(0))))),/type/);
});

test('telemetry sample table rejects non-unit elst rate, unsafe stts timestamps, and invalid ctts',async()=>{
 const pkt=packet([identity]);
 function custom({elst,count=2,stts=box('stts',words(0,1,count,1000)),ctts,scale=1000}={}){
  const stbl=box('stbl',box('stsd',words(0,1),box('gpmd',Buffer.alloc(8))),box('stsz',words(0,0,count,...Array(count).fill(pkt.length))),stts,box('stsc',words(0,1,1,count,1)),box('stco',words(0,1,8)),...(ctts?[ctts]:[]));
  return new File([box('mdat',Buffer.concat(Array(count).fill(pkt))),box('moov',box('trak',...(elst?[box('edts',elst)]:[]),box('mdia',box('mdhd',words(0,0,0,scale,2000)),box('minf',stbl))))],'synthetic.360');
 }
 const elstV0=(dur,media,rateInt,rateFrac)=>{const b=Buffer.alloc(20);b.writeUInt32BE(1,4);b.writeUInt32BE(dur,8);b.writeInt32BE(media,12);b.writeInt16BE(rateInt,16);b.writeInt16BE(rateFrac,18);return box('elst',b);};
 for(const [name,file,reason] of [
  ['elst non-unit rate integer',custom({elst:elstV0(2000,0,2,0)}),/edit/],
  ['elst nonzero rate fraction',custom({elst:elstV0(2000,0,1,1)}),/edit/],
  ['stts unsafe microsecond timestamp',custom({count:3,scale:1,stts:box('stts',words(0,1,3,0xffffffff))}),/timing/],
  ['ctts version > 1',custom({ctts:box('ctts',words(0x02000000,1,2,0))}),/composition/],
  ['ctts zero count entry',custom({ctts:box('ctts',words(0,2,0,0,2,0))}),/composition/],
  ['ctts mismatched sample count',custom({ctts:box('ctts',words(0,1,1,0))}),/composition/]
 ]){
  const s=await createMaxStabilization(file,frames(2));
  assert.equal(await s.prepare(0),null,name);
  assert.equal(s.getDiagnostics().status,'unavailable',name);
  assert.match(s.getDiagnostics().reason,reason,name);
  s.close();
 }
});
