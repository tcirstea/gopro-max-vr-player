import {test} from 'node:test';
import assert from 'node:assert/strict';
import {VIRTUAL_SPEAKERS,SPATIAL_GAIN,LIMITER,CROSSOVER_HZ,listenerOrientation,createSpatialAudio} from '../src/spatial-audio.js';
const approx=(actual,expected)=>{assert.equal(actual.length,expected.length);actual.forEach((v,i)=>assert.ok(Math.abs(v-expected[i])<1e-8,`${v} != ${expected[i]}`));};
test('ACN/SN3D cube decode maps front, left and up to viewer axes without channel swapping',()=>{
 assert.equal(VIRTUAL_SPEAKERS.length,8);
 for(const [channel,axis]of [[3,[0,0,-1]],[1,[-1,0,0]],[2,[0,1,0]]]){
  const centroid=[0,0,0];for(const s of VIRTUAL_SPEAKERS)for(let i=0;i<3;i++)centroid[i]+=s.gains[channel]*s.position[i];
  approx(centroid,axis.map(x=>x/3));
 }
 approx(VIRTUAL_SPEAKERS.reduce((sum,s)=>sum.map((v,i)=>v+s.gains[i]),[0,0,0,0]),[1,0,0,0]);
});
test('identity, yaw, pitch and roll listener axes follow camera-to-source columns',()=>{
 assert.deepEqual(listenerOrientation(),{forward:[0,0,-1],up:[0,1,0]});
 assert.deepEqual(listenerOrientation([0,0,-1,0,1,0,1,0,0]),{forward:[-1,0,0],up:[0,1,0]});
 assert.deepEqual(listenerOrientation([1,0,0,0,0,1,0,-1,0]),{forward:[0,1,0],up:[0,0,1]});
 assert.deepEqual(listenerOrientation([0,1,0,-1,0,0,0,0,1]),{forward:[0,0,-1],up:[-1,0,0]});
});
test('nonfinite, scaled, sheared and mirrored orientation matrices are rejected',()=>{
 for(const matrix of [[],[NaN,0,0,0,1,0,0,0,1],[2,0,0,0,1,0,0,0,1],[1,0,0,1,1,0,0,0,1],[-1,0,0,0,1,0,0,0,1]])assert.throws(()=>listenerOrientation(matrix),/rotation/);
});
function fakeContext({legacy=false,failAt=Infinity}={}){
 const nodes=[];const parameter=()=>({value:0,events:[],setValueAtTime(value,time){this.value=value;this.events.push([value,time]);}});
 const spatial=()=>legacy?{setPosition(...v){this.position=v;},setOrientation(...v){this.orientation=v;}}:Object.fromEntries(['positionX','positionY','positionZ','forwardX','forwardY','forwardZ','upX','upY','upZ'].map(k=>[k,parameter()]));
 const create=type=>{if(nodes.length===failAt)throw Error('allocation failed');const node={kind:type,connections:[],disconnects:0,gain:parameter(),...Object.fromEntries(['frequency','Q','threshold','knee','ratio','attack','release'].map(k=>[k,parameter()])),...spatial(),connect(...args){this.connections.push(args);},disconnect(){this.disconnects++;}};nodes.push(node);return node;};
 return {nodes,currentTime:7,destination:{},listener:spatial(),createGain:()=>create('gain'),createPanner:()=>create('panner'),createBiquadFilter:()=>create('filter'),createDynamicsCompressor:()=>create('limiter'),createChannelSplitter:n=>{const node=create('splitter');node.outputs=n;return node;}};
}
test('graph preserves four discrete channels and routes 8 mono HRTF panners through one limiter',()=>{
 const c=fakeContext(),output={},audio=createSpatialAudio(c,output),panners=c.nodes.filter(n=>n.kind==='panner'),splitters=c.nodes.filter(n=>n.kind==='splitter');
 assert.equal(audio.input.channelCount,4);assert.equal(audio.input.channelInterpretation,'discrete');assert.equal(splitters.length,2);assert.equal(panners.length,8);
 for(const p of panners){assert.equal(p.panningModel,'HRTF');assert.equal(p.rolloffFactor,0);assert.equal(p.channelCount,1);assert.deepEqual(p.connections.map(x=>x[0].kind),['limiter']);}
 const limiters=c.nodes.filter(n=>n.kind==='limiter');assert.equal(limiters.length,1);assert.deepEqual(c.nodes.filter(n=>n.connections.some(x=>x[0]===output)),limiters);
 for(const [name,value] of Object.entries(LIMITER))assert.equal(limiters[0][name].value,value);
 for(const splitter of splitters){assert.equal(splitter.outputs,4);assert.deepEqual(splitter.connections.map(x=>x[1]),[0,1,2,3]);}
 for(const f of c.nodes.filter(n=>n.kind==='filter')){assert.equal(f.channelCount,4);assert.equal(f.channelCountMode,'explicit');assert.equal(f.channelInterpretation,'discrete');}
 audio.setViewRotation([0,0,-1,0,1,0,1,0,0]);assert.equal(c.listener.forwardX.value,-1);assert.equal(c.listener.forwardZ.value,0);assert.equal(c.listener.upY.value,1);
 audio.close();audio.close();assert.ok(c.nodes.every(n=>n.disconnects===1));audio.setViewRotation([]);
});
test('spatial level is matched to stereo, allowing for the make-up gain the limiter node adds itself',()=>{
 const makeup=-LIMITER.threshold*(1-1/LIMITER.ratio)*.6,level=20*Math.log10(SPATIAL_GAIN)+makeup;
 // A hard-knee limiter below full scale; ~+2 dB replaces what HRTF filtering takes away.
 assert.ok(LIMITER.threshold<0&&LIMITER.knee===0&&LIMITER.ratio>=20);assert.ok(level>1&&level<3,`${level} dB`);
});
// Complex signal each panner receives for one frequency, following the real connections.
const mul=(a,b)=>[a[0]*b[0]-a[1]*b[1],a[0]*b[1]+a[1]*b[0]],add=(a,b)=>[a[0]+b[0],a[1]+b[1]],angle=v=>Math.atan2(v[1],v[0]);
function biquad(node,f,rate=48000){ // Web Audio definition; Q is in dB for these two types
 const w=2*Math.PI*node.frequency.value/rate,c=Math.cos(w),alpha=Math.sin(w)/(2*10**(node.Q.value/20)),low=node.type==='lowpass';assert.ok(low||node.type==='highpass');
 const z=n=>[Math.cos(-2*Math.PI*f*n/rate),Math.sin(-2*Math.PI*f*n/rate)],poly=k=>k.reduce((sum,v,n)=>add(sum,mul([v,0],z(n))),[0,0]);
 const b=low?[(1-c)/2,1-c,(1-c)/2]:[(1+c)/2,-(1+c),(1+c)/2],top=poly(b),bottom=poly([1+alpha,-2*c,1-alpha]),m=bottom[0]**2+bottom[1]**2;return mul(top,[bottom[0]/m,-bottom[1]/m]);
}
function feeds(c,input,f,channels){
 const from=new Map();for(const n of c.nodes)for(const [to,output]of n.connections)from.set(to,[...(from.get(to)||[]),[n,output]]);
 const signal=(node,channel)=>{if(node===input)return [channels[channel],0];let sum=[0,0];for(const [n,output]of from.get(node))sum=add(sum,n.kind==='splitter'?signal(n,output):signal(n,channel));return node.kind==='filter'?mul(sum,biquad(node,f)):node.kind==='gain'?mul(sum,[node.gain.value,0]):sum;};
 return c.nodes.filter(n=>n.kind==='panner').map(p=>signal(p,0));
}
test('low frequencies are decoded with basic gains and high ones with max-rE, without a phase shift between W and Y,Z,X',()=>{
 const c=fakeContext(),{input}=createSpatialAudio(c,{}),left=[1,1,0,0];
 for(const [f,ratio,level]of [[40,3,1],[15000,Math.sqrt(3),Math.sqrt(3)]])feeds(c,input,f,left).forEach((v,i)=>{
  const y=VIRTUAL_SPEAKERS[i].direction[1],want=level*SPATIAL_GAIN*(1+ratio*y)/8;assert.ok(Math.abs(Math.hypot(...v)-Math.abs(want))<.002*SPATIAL_GAIN,`${f} Hz, speaker ${i}: ${Math.hypot(...v)} != ${want}`);
 });
 // All speakers must agree on phase through the crossover, or sources move as the head turns.
 let previous=0;for(const f of [100,300,700,CROSSOVER_HZ,2000,4000,9000]){
  const w=feeds(c,input,f,[1,0,0,0])[0],y=feeds(c,input,f,[0,1,0,0]).find((_,i)=>VIRTUAL_SPEAKERS[i].direction[1]>0);
  assert.ok(Math.abs(angle(w)-angle(y))<1e-9,`${f} Hz: W and Y differ by ${angle(w)-angle(y)} rad`);
  const level=Math.hypot(...w)/Math.hypot(...y)*Math.sqrt(3);assert.ok(level>=1-1e-9&&level<=Math.sqrt(3)+1e-9&&level>previous);previous=level;
 }
});
test('legacy orientation APIs are supported and partial construction failures disconnect nodes',()=>{
 const c=fakeContext({legacy:true}),audio=createSpatialAudio(c);assert.deepEqual(c.listener.orientation,[0,0,-1,0,1,0]);assert.deepEqual(c.listener.position,[0,0,0]);audio.close();
 const failed=fakeContext({failAt:8});assert.throws(()=>createSpatialAudio(failed),/allocation failed/);assert.ok(failed.nodes.every(n=>n.disconnects===1));
});
test('listener orientation skips redundant writes, cancels prior events at frozen time, and does not poison cache on error',()=>{
 const c=fakeContext(),cancels=[];
 for(const k of ['forwardX','forwardY','forwardZ','upX','upY','upZ']){
  const p=c.listener[k];
  p.cancelScheduledValues=t=>{cancels.push([k,t]);p.events=p.events.filter(([,at])=>at<t);};
 }
 const audio=createSpatialAudio(c);
 assert.equal(c.listener.forwardZ.events.length,1);assert.equal(cancels.length,6);
 // Identical or within-1e-6 poses skip AudioParam writes.
 audio.setListenerOrientation({forward:[0,0,-1],up:[0,1,0]});
 audio.setListenerOrientation({forward:[5e-7,0,-1],up:[0,1,-5e-7]});
 assert.equal(c.listener.forwardZ.events.length,1);assert.equal(cancels.length,6);
 // Changing pose at the same frozen currentTime cancels prior events instead of accumulating.
 const f=[-1,0,0],u=[0,1,0];
 audio.setListenerOrientation({forward:f,up:u});
 f[0]=1; // mutating caller array must not corrupt cache
 audio.setListenerOrientation({forward:[-1,0,0],up:[0,1,0]});
 assert.equal(c.listener.forwardX.events.length,1);assert.equal(c.listener.forwardX.value,-1);assert.equal(cancels.length,12);
 // A throwing write must not update the cache, so retrying writes once it succeeds.
 const orig=c.listener.upZ.setValueAtTime;let fail=true;
 c.listener.upZ.setValueAtTime=(v,t)=>{if(fail)throw Error('write failed');return orig.call(c.listener.upZ,v,t);};
 assert.throws(()=>audio.setListenerOrientation({forward:[0,1,0],up:[0,0,1]}),/write failed/);
 fail=false;
 audio.setListenerOrientation({forward:[0,1,0],up:[0,0,1]});
 assert.equal(c.listener.upZ.value,1);
 audio.close();
});
