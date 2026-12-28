/**
 * First-order ACN/SN3D (W,Y,Z,X) to eight virtual-speaker HRTF headphones.
 * Only connect metadata-verified ambisonics, never ordinary quad/stereo audio.
 * AmbiX: +X front, +Y left, +Z up. Viewer/Web Audio: +x right,+y up,-z front.
 * Reference: https://github.com/google/spatial-media/blob/master/docs/spatial-audio-rfc.md
 * Web Audio graph semantics: https://www.w3.org/TR/webaudio/#PannerNode
 */
const IDENTITY=Object.freeze([1,0,0,0,1,0,0,0,1]);
// Speaker feeds are (a·W + b·r·[X,Y,Z])/8 for eight unit directions r.
// b/a=3 ("basic") reproduces the low-frequency time difference between the ears,
// the main left/right cue. b/a=sqrt(3) (first-order max-rE) suits high frequencies,
// where only level differences can survive; alone it shrinks the time difference.
// High frequencies add up as power, not amplitude, across the eight speakers, which
// measured 4.6 dB dull against one HRTF source; a further sqrt(3) on that band makes
// up 4.8 dB. Together only W differs between the bands.
export const DECODE_BANDS=Object.freeze({low:Object.freeze([1,3,3,3]),high:Object.freeze([Math.sqrt(3),3,3,3])});
// Headphone listeners always sit at the centre, so basic decoding may extend above
// the usual ~700 Hz for loudspeakers: time cues improve up to about here.
export const CROSSOVER_HZ=1200;
// Level: matched by measurement to the stereo path playing the same programme.
// The limiter only acts near full scale, scales both ears equally, so it cannot move
// the image, and delays the sound by 6 ms. DynamicsCompressorNode also always adds
// its own make-up gain, 0.6 x 5.7 = 3.4 dB at these settings: changing a setting
// changes the loudness, so measure both together.
export const SPATIAL_GAIN=.85;
export const LIMITER=Object.freeze({threshold:-6,knee:0,ratio:20,attack:.002,release:.1});
export const VIRTUAL_SPEAKERS=Object.freeze([-1,1].flatMap(x=>[-1,1].flatMap(y=>[-1,1].map(z=>{
 const r=1/Math.sqrt(3),direction=Object.freeze([x*r,y*r,z*r]);
 return Object.freeze({direction,position:Object.freeze([-y*r,z*r,-x*r]),gains:Object.freeze([1,y*r,z*r,x*r].map(v=>v/8))});
}))));

/** Convert a column-major camera-to-source rotation to listener axes.
 * Includes view rotation and the same stabilization applied to panorama rays.
 * Translation is intentionally absent: the panorama is at infinity.
 */
export function listenerOrientation(rotation=IDENTITY){
 if(!rotation||rotation.length!==9||!Array.from(rotation).every(Number.isFinite))throw new Error('Audio view rotation must be a finite 3 × 3 rotation.');
 const columns=[0,3,6].map(i=>Array.from(rotation).slice(i,i+3));
 const dot=(a,b)=>a.reduce((sum,v,i)=>sum+v*b[i],0);
 if(columns.some(c=>Math.abs(dot(c,c)-1)>.002)||Math.abs(dot(columns[0],columns[1]))>.002||Math.abs(dot(columns[0],columns[2]))>.002||Math.abs(dot(columns[1],columns[2]))>.002)throw new Error('Audio view rotation must be orthonormal.');
 const [a,b,c]=columns,det=a[0]*(b[1]*c[2]-b[2]*c[1])-b[0]*(a[1]*c[2]-a[2]*c[1])+c[0]*(a[1]*b[2]-a[2]*b[1]);
 if(det<.998)throw new Error('Audio view rotation must preserve handedness.');
 return {forward:columns[2].map(v=>v===0?0:-v),up:columns[1]};
}
function discrete(node,channels){node.channelCount=channels;node.channelCountMode='explicit';node.channelInterpretation='discrete';return node;}
function coordinates(node,kind,values,time){
 const names=kind==='position'?['positionX','positionY','positionZ']:kind==='forward'?['forwardX','forwardY','forwardZ']:['upX','upY','upZ'];
 if(names.every(name=>node[name]?.setValueAtTime)){names.forEach((name,i)=>{node[name].cancelScheduledValues?.(time);node[name].setValueAtTime(values[i],time);});return true;}
 return false;
}

/** The caller owns the AudioContext, its listener, destination and input sources.
 * close() disconnects our graph only; it does not close/suspend the context.
 */
export function createSpatialAudio(context,destination=context.destination){
 const nodes=[];let closed=false;
 const own=node=>{nodes.push(node);return node;};
 const disconnect=()=>{for(const node of nodes){try{node.disconnect();}catch{}}};
 try{
  // Explicit discrete input prevents Web Audio's speaker-layout downmix rules
  // from treating W,Y,Z,X as a conventional surround layout.
  const input=own(discrete(context.createGain(),4)),bands=[[],[],[],[]];
  // Linkwitz-Riley split: with the high half inverted, both halves have the same
  // phase, so W and Y,Z,X stay aligned through the crossover. A shelf filter on
  // only some channels does not, and makes sources drift as the head turns.
  for(const [type,weights,sign] of [['lowpass',DECODE_BANDS.low,1],['highpass',DECODE_BANDS.high,-1]]){
   const filter=own(discrete(context.createBiquadFilter(),4)),splitter=own(context.createChannelSplitter(4));
   filter.type=type;filter.frequency.value=CROSSOVER_HZ;filter.Q.value=20*Math.log10(.5);input.connect(filter);filter.connect(splitter);
   weights.forEach((weight,channel)=>{const gain=own(discrete(context.createGain(),1));gain.gain.value=sign*weight*SPATIAL_GAIN;splitter.connect(gain,channel,0);bands[channel].push(gain);});
  }
  const limiter=own(context.createDynamicsCompressor());for(const [name,value] of Object.entries(LIMITER))limiter[name].value=value;
  limiter.connect(destination);
  for(const speaker of VIRTUAL_SPEAKERS){
   const panner=own(discrete(context.createPanner(),1));panner.panningModel='HRTF';panner.distanceModel='inverse';panner.refDistance=1;panner.rolloffFactor=0;panner.coneInnerAngle=360;panner.coneOuterAngle=360;panner.coneOuterGain=1;
   if(!coordinates(panner,'position',speaker.position,context.currentTime))panner.setPosition(...speaker.position);
   for(let channel=0;channel<4;channel++){
    const gain=own(discrete(context.createGain(),1));gain.gain.value=speaker.gains[channel];
    for(const band of bands[channel])band.connect(gain);gain.connect(panner);
   }
   panner.connect(limiter);
  }
  const listener=context.listener;
  if(!coordinates(listener,'position',[0,0,0],context.currentTime))listener.setPosition(0,0,0);
  let lastOrientation=null;
  function setListenerOrientation({forward,up}){
   if(closed)return;
   if(lastOrientation&&forward.every((v,i)=>Math.abs(v-lastOrientation.forward[i])<=1e-6)&&up.every((v,i)=>Math.abs(v-lastOrientation.up[i])<=1e-6))return;
   const now=context.currentTime;
   if(listener.forwardX?.setValueAtTime&&listener.upX?.setValueAtTime){coordinates(listener,'forward',forward,now);coordinates(listener,'up',up,now);}
   else listener.setOrientation(...forward,...up);
   lastOrientation={forward:[...forward],up:[...up]};
  }
  function setViewRotation(rotation){if(!closed)setListenerOrientation(listenerOrientation(rotation));}
  setViewRotation(IDENTITY);
  return {input,setViewRotation,setListenerOrientation,close(){if(closed)return;closed=true;disconnect();}};
 }catch(error){disconnect();throw error;}
}
