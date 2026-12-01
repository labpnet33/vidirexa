// Browser-local Instagram/Reels export: deterministic 60 FPS H.264 and
// timestamp-aligned 48 kHz AAC audio, in a fast-start ISO MP4 container.
// No server upload or dependency on the network. Original game adapter intact.
// MP4 muxing: mp4-muxer v5.2.2 by Vanilagy (MIT license in vendor folder).
import {Muxer,ArrayBufferTarget} from './mp4-muxer-5.2.2.min.mjs';
import {verifyInstagramMp4} from './mp4-duration-validation.mjs';
import {outputSurface,aborted,validateAdapter,validateAudio} from './capture.mjs';

// Device capability hints only affect export quality, not the simulation clock.
export function appleMobile(nav=globalThis.navigator){
 return /iPhone|iPad|iPod/i.test(nav?.userAgent||'') ||
  (/Mac/i.test(nav?.platform||'') && Number(nav?.maxTouchPoints)>1);
}
export function mobileDevice(nav=globalThis.navigator){return appleMobile(nav)||/Android/i.test(nav?.userAgent||'')}
export function qualityLadder(options={},nav=globalThis.navigator){
 const mobile=mobileDevice(nav),cpu=Number(nav?.hardwareConcurrency)||0,ram=Number(nav?.deviceMemory)||0;
 const constrained=mobile&&(cpu>0&&cpu<=4||ram>0&&ram<=4||nav?.connection?.saveData===true);
 const strong=mobile&&!constrained&&cpu>=6&&(!ram||ram>=6);
 const small=Number(options.width)>0&&Number(options.width)<900;
 const tiers=small?(mobile&&!strong?[[720,30]]:[[720,60],[720,30]]):
  constrained?[[720,30]]:mobile?(strong?[[1080,60],[1080,30],[720,30]]:[[1080,30],[720,30]]):[[1080,60],[1080,30],[720,30]];
 return tiers.map(([width,fps])=>({width,height:width*16/9,fps,bitrate:width===720?(fps===60?6000000:4000000):(fps===60?(mobile?12000000:16000000):8000000)}));
}
const AUDIO_RATE=48000;
const AUDIO_CHUNK=1024;
const AUDIO_BITRATE=128000;
const MAX_BYTES=480*1024*1024;
const sleep=(ms=0)=>new Promise(resolve=>setTimeout(resolve,ms));
const supportCache=new Map();
// Only flush at the end: repeated flush() during mobile encoding can force
// unnecessary keyframes and trigger hardware encoder failures.
export async function waitForQueue(encoder,max,signal,check=()=>{},timeout=15000){
 const until=performance.now()+timeout;
 while(encoder.encodeQueueSize>max){
  aborted(signal);check();
  if(performance.now()>until)throw Error('WebCodecs encoder queue stalled');
  await sleep(8);
 }
 aborted(signal);check();
}
async function finishEncoder(encoder,signal,timeout=30000){
 aborted(signal);
 let timer,listener;
 try{
  await Promise.race([encoder.flush(),new Promise((_,reject)=>{
   timer=setTimeout(()=>reject(Error('WebCodecs encoder flush timed out')),timeout);
   listener=()=>reject(new DOMException('Capture cancelled.','AbortError'));
   signal?.addEventListener('abort',listener,{once:true});
  })]);
  aborted(signal);
 }finally{clearTimeout(timer);if(listener)signal?.removeEventListener('abort',listener)}
}
async function probeVideo(video,signal){
 const canvas=document.createElement('canvas');canvas.width=video.width;canvas.height=video.height;
 const ctx=canvas.getContext('2d',{alpha:false});if(!ctx)return false;
 let enc,count=0,failure=null;
 try{
  enc=new VideoEncoder({output:()=>count++,error:error=>{failure=error}});
  enc.configure(video);
  for(let n=0;n<6;n++){
   aborted(signal);ctx.fillStyle=n%2?'#0f172a':'#f97316';ctx.fillRect(0,0,video.width,video.height);
   const timestamp=Math.round(n*1e6/video.framerate);
   const frame=new VideoFrame(canvas,{timestamp,duration:Math.round((n+1)*1e6/video.framerate)-timestamp});
   try{enc.encode(frame,{keyFrame:n===0})}finally{frame.close()}
  }
  await finishEncoder(enc,signal,6000);
  return !failure&&count===6;
 }catch(error){if(error?.name==='AbortError')throw error;return false}
 finally{try{if(enc&&enc.state!=='closed')enc.close()}catch{}canvas.width=1;canvas.height=1}
}
export async function instagramMp4Support(options={}){
 if(typeof VideoEncoder==='undefined'||typeof AudioEncoder==='undefined'||typeof VideoFrame==='undefined'||typeof AudioData==='undefined'){
  return {supported:false,reason:'This browser lacks WebCodecs video or AAC encoding.'};
 }
 const audio={codec:'mp4a.40.2',sampleRate:AUDIO_RATE,numberOfChannels:2,bitrate:AUDIO_BITRATE};
 try{if(!(await AudioEncoder.isConfigSupported(audio)).supported)return {supported:false,reason:'AAC WebCodecs is not supported.'}}
 catch(error){return {supported:false,reason:'AAC encoding unavailable: '+String(error.message||error)}}
 const mobile=mobileDevice(),ios=appleMobile();
 const sizes=qualityLadder(options).filter(tier=>!options.qualityTier||(tier.width===options.qualityTier.width&&tier.fps===options.qualityTier.fps));
 for(const size of sizes){
  // Level 4.2 for 1080p60, 4.0 for 1080p30, 3.2 for 720p.
  const level=size.width===1080?(size.fps===60?'2A':'28'):(size.fps===60?'20':'1F');
  const profiles=(ios?['4D40','42E0','6400']:['6400','4D40','42E0']).map(p=>'avc1.'+p+level);
  const accelerations=mobile?['prefer-hardware','no-preference']:['prefer-hardware','no-preference','prefer-software'];
  let probes=0;
  for(const acceleration of accelerations){
   for(const codec of profiles){
    aborted(options.signal);
    const video={codec,width:size.width,height:size.height,bitrate:size.bitrate,framerate:size.fps,
     hardwareAcceleration:acceleration,latencyMode:mobile?'realtime':'quality',avc:{format:'avc'}};
    const key=JSON.stringify(video);
    let supported=supportCache.get(key);
    if(supported===undefined){
     try{supported=!!(await VideoEncoder.isConfigSupported(video)).supported}catch{supported=false}
     supportCache.set(key,supported);
    }
    if(!supported)continue;
    if(mobile){if(probes>=2)break;probes++;if(!await probeVideo(video,options.signal))continue}
    return {supported:true,video,audio};
   }
   if(mobile&&probes>=2)break;
  }
 }
 return {supported:false,reason:'No usable H.264 WebCodecs configuration for the requested quality.'};
}

function ensureAudio(buffer,duration){
 if(!buffer)return null;
 validateAudio(buffer,duration);
 if(!Number.isFinite(buffer.sampleRate)||buffer.sampleRate<=0||buffer.numberOfChannels<1){
  throw Error('The game audio does not have a valid sample rate or channel layout.');
 }
 return buffer;
}

function pcmAt(channel,position){
 const sample=Math.floor(position);
 if(!channel||sample<0||sample>=channel.length)return 0;
 const fraction=position-sample;
 return channel[sample]*(1-fraction)+(channel[sample+1]??channel[sample])*fraction;
}

export async function recordInstagramMp4(adapter,sound,opts={}){
 validateAdapter(adapter);
 sound=ensureAudio(sound,adapter.duration);
 aborted(opts.signal);
 if(document.visibilityState==='hidden')throw Error('Keep this tab visible while exporting the MP4.');
 const capability=opts.capability??await instagramMp4Support(opts);
 if(!capability.supported){
  const error=new Error(capability.reason);
  error.name='InstagramMp4Unsupported';
  throw error;
 }
 const {video,audio}=capability;
 const FPS=video.framerate,mobile=mobileDevice();
 const quality={engine:'WebCodecs',width:video.width,height:video.height,fps:FPS,bitrate:video.bitrate,format:'MP4 · H.264/AAC'};
 opts.onQuality?.({...quality,stage:'preparing'});
 const surface=await outputSurface(adapter,{
  ...opts,width:video.width,height:video.height
 });
 const target=new ArrayBufferTarget();
 const muxer=new Muxer({
  target,video:{codec:'avc',width:video.width,height:video.height,frameRate:FPS},
  audio:{codec:'aac',sampleRate:AUDIO_RATE,numberOfChannels:2},
  fastStart:'in-memory',firstTimestampBehavior:'strict'
 });
 let vid=null,aud=null,encoderError=null,bytes=0,videoChunks=0,audioChunks=0;
 const frameTimestamps=new Set();
 const check=()=>{if(encoderError)throw encoderError;if(document.visibilityState==='hidden')throw Error('Keep this tab visible during export.')};
 const onDataSize=chunk=>{
  bytes+=chunk.byteLength;
  if(bytes>MAX_BYTES)encoderError=new Error('MP4 exceeded the 480 MB browser memory safeguard. Select a shorter clip.');
 };
 try{
  vid=new VideoEncoder({
   output:(chunk,meta)=>{
    if(encoderError)return;
    try{onDataSize(chunk);if(!encoderError){muxer.addVideoChunk(chunk,meta);videoChunks++;frameTimestamps.add(chunk.timestamp)}}catch(error){encoderError=error}
   },
   error:error=>{encoderError=error}
  });
  aud=new AudioEncoder({
   output:(chunk,meta)=>{
    if(encoderError)return;
    try{onDataSize(chunk);if(!encoderError){muxer.addAudioChunk(chunk,meta);audioChunks++}}catch(error){encoderError=error}
   },
   error:error=>{encoderError=error}
  });
  vid.configure(video);
  aud.configure(audio);
  opts.onQuality?.({...quality,stage:'audio',upscaled:surface.upscaled});
  const frameCount=Math.round(adapter.duration*FPS);
  const samples=Math.round(adapter.duration*AUDIO_RATE);
  // Many original game adapters render mono audio, sometimes at 44.1 kHz.
  // Resample into 48 kHz stereo in small chunks without allocating another
  // full-length AudioBuffer. Mono is duplicated to left and right.
  const left=sound?.getChannelData(0);
  const right=sound?.getChannelData(Math.min(sound.numberOfChannels-1,1));
  const sampleRatio=(sound?.sampleRate??AUDIO_RATE)/AUDIO_RATE;
  // AAC packets and exact timestamps retain the complete media timeline.
  for(let start=0;start<samples;start+=AUDIO_CHUNK){
   aborted(opts.signal);
   if(encoderError)throw encoderError;
   const count=Math.min(AUDIO_CHUNK,samples-start);
   const planes=new Float32Array(count*2);
   if(left&&right){
    for(let i=0;i<count;i++){
     const position=(start+i)*sampleRatio;
     planes[i]=pcmAt(left,position);
     planes[count+i]=pcmAt(right,position);
    }
   }
   const data=new AudioData({
    format:'f32-planar',sampleRate:AUDIO_RATE,numberOfChannels:2,
    numberOfFrames:count,timestamp:Math.round(start*1e6/AUDIO_RATE),
    data:planes
   });
   try{aud.encode(data)}finally{data.close()}
   if(aud.encodeQueueSize>14)await waitForQueue(aud,8,opts.signal,check);
   if(start%(AUDIO_CHUNK*45)===0)await sleep();
  }
  await finishEncoder(aud,opts.signal);
  if(encoderError)throw encoderError;
  opts.onQuality?.({...quality,stage:'rendering',upscaled:surface.upscaled});
  for(let frame=0;frame<frameCount;frame++){
   aborted(opts.signal);
   if(encoderError)throw encoderError;
   const timestamp=Math.round(frame*1e6/FPS);
   const nextTimestamp=Math.round((frame+1)*1e6/FPS);
   surface.draw(frame/FPS);
   const image=new VideoFrame(surface.canvas,{
    timestamp,duration:nextTimestamp-timestamp
   });
   try{vid.encode(image,{keyFrame:frame%(FPS*2)===0})}
   finally{image.close()}
   if(vid.encodeQueueSize>(mobile?4:12))await waitForQueue(vid,mobile?2:6,opts.signal,check);
   if(frame%(mobile?3:20)===0){
    check();
    opts.onProgress?.(frame/frameCount);
    await sleep();
   }
  }
  opts.onQuality?.({...quality,stage:'finalizing',upscaled:surface.upscaled});
  await finishEncoder(vid,opts.signal);
  if(encoderError)throw encoderError;
  if(videoChunks!==frameCount||frameTimestamps.size!==frameCount||audioChunks<1){
   throw Error('The browser did not encode the full MP4 video/audio timeline.');
  }
  muxer.finalize();
  const buffer=target.buffer;
  if(!(buffer instanceof ArrayBuffer)||buffer.byteLength<4096)throw Error('MP4 encoder returned an empty file.');
  if(buffer.byteLength>MAX_BYTES)throw Error('Finished MP4 exceeded the 480 MB browser memory safeguard.');
  // Never return a short or desynchronized MP4 as Instagram-compatible.
  const timeline=verifyInstagramMp4(new Uint8Array(buffer),adapter.duration);
  opts.onProgress?.(1);
  return {
   blob:new Blob([buffer],{type:'video/mp4'}),mime:'video/mp4',
   extension:'mp4',container:'mp4',targetFps:FPS,
   verified:true,instagramCompatible:true,verifiedDuration:timeline.duration,
   video:{width:video.width,height:video.height,bitrate:video.bitrate,
    codec:'h264',encoder:'WebCodecs+MP4',frames:frameCount,upscaled:surface.upscaled},
   audioCodec:'aac',duration:adapter.duration
  };
 }finally{
  try{if(vid?.state!=='closed')vid?.close()}catch{}
  try{if(aud?.state!=='closed')aud?.close()}catch{}
  await surface.restore();
 }
}

 // Try descending quality tiers only after an actual capability/encoding failure.
export async function recordAdaptiveMp4(adapter,sound,opts={}){
 const errors=[];
 for(const qualityTier of qualityLadder(opts)){
  aborted(opts.signal);
  opts.onQuality?.({...qualityTier,stage:'checking',engine:'WebCodecs',format:'MP4 · H.264/AAC',retry:errors.length>0});
  const capability=await instagramMp4Support({...opts,qualityTier});
  if(!capability.supported){errors.push(capability.reason);continue}
  try{return await recordInstagramMp4(adapter,sound,{...opts,capability})}
  catch(error){
   if(error?.name==='AbortError'||document.visibilityState==='hidden'||/restore the preview size/i.test(error.message))throw error;
   errors.push(String(error.message||error));opts.onProgress?.(0);
   adapter.reset();
   console.warn('Retrying WebCodecs at lower quality:',error);
  }
 }
 throw Error('WebCodecs export unavailable: '+[...new Set(errors)].join('; ').slice(0,300));
}
