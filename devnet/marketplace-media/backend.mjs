// SPDX-License-Identifier: Apache-2.0
// Seller-side pilot. Only the operator constructs this closure. No file URLs,
// per-request model selection, credentials, streaming or tool execution.
import {crc32,inflateSync} from 'node:zlib';

const MAX_IMAGE=8*1024*1024, MAX_TEXT=64*1024, MAX_PROMPT=8192, OUTPUT_TOKENS=2048;
const PNG=Buffer.from('89504e470d0a1a0a','hex');
function requireValue(ok){if(!ok)throw Error('Invalid media data.');}
function fields(obj,allowed){
  return !!obj&&Object.getPrototypeOf(obj)===Object.prototype&&Object.keys(obj).every(k=>allowed.includes(k));
}
function dimensions(w,h){
  requireValue(w>0&&h>0&&w<=8192&&h<=8192&&w*h<=16*1024*1024);
}

// Check PNG structure, checksums, compressed size, row lengths and filters,
// including Adam7 passes. Do not treat an eight-byte PNG signature as an image.
function png(bytes){
  requireValue(bytes.subarray(0,8).equals(PNG));
  let p=8,w,h,bits,color,depth,interlace,palette=false,ended=false,chunks=0;
  const compressed=[];
  while(p<bytes.length){
    const len=bytes.readUInt32BE(p), end=p+8+len;
    requireValue(++chunks<=2048&&end+4<=bytes.length);
    const type=bytes.toString('latin1',p+4,p+8);
    requireValue(/^[A-Za-z]{4}$/.test(type)&&crc32(bytes.subarray(p+4,end))===bytes.readUInt32BE(end));
    const data=bytes.subarray(p+8,end);
    if(type==='IHDR'){
      requireValue(p===8&&len===13);
      w=data.readUInt32BE(0);h=data.readUInt32BE(4);dimensions(w,h);
      depth=data[8];color=data[9];interlace=data[12];
      const depths={0:[1,2,4,8,16],2:[8,16],3:[1,2,4,8],4:[8,16],6:[8,16]};
      requireValue(depths[color]?.includes(depth)&&!data[10]&&!data[11]&&interlace<=1);
      bits=depth*[1,0,3,1,2,0,4][color];
    }else{
      requireValue(w);
      if(type==='IEND'){
        requireValue(len===0&&end+4===bytes.length&&compressed.length);
        break;
      }
      if(type==='IDAT'){
        requireValue(!ended&&(color!==3||palette));
        compressed.push(data);
      }else if(type==='PLTE'){
        requireValue(!palette&&!compressed.length&&color!==0&&color!==4&&len>0&&len<=768&&len%3===0);
        palette=true;
      }else{
        requireValue(/^[a-z]/.test(type)&&!['acTL','fcTL','fdAT'].includes(type));
        if(compressed.length)ended=true;
      }
    }
    p=end+4;
  }
  requireValue(p<bytes.length);
  const passes=interlace?[[0,0,8,8],[4,0,8,8],[0,4,4,8],[2,0,4,4],[0,2,2,4],[1,0,2,2],[0,1,1,2]]:[[0,0,1,1]];
  let size=0;
  const rows=[];
  for(const [x,y,dx,dy] of passes){
    if(w<=x||h<=y)continue;
    const stride=1+Math.ceil(Math.ceil((w-x)/dx)*bits/8), count=Math.ceil((h-y)/dy);
    rows.push([stride,count]);size+=stride*count;
  }
  requireValue(size<=65*1024*1024);
  const input=Buffer.concat(compressed);
  const {buffer,engine}=inflateSync(input,{maxOutputLength:size,info:true});
  requireValue(buffer.length===size&&engine.bytesWritten===input.length);
  let i=0;
  for(const [stride,count] of rows)for(let y=0;y<count;y++,i+=stride)requireValue(buffer[i]<=4);
}

// Accept a single bounded baseline or progressive JPEG with a frame and scan.
// Pixel decoding and color management are left to the vision backend.
function jpeg(bytes){
  requireValue(bytes.readUInt16BE(0)===0xffd8);
  let p=2,frame=false,scan=false;
  while(p<bytes.length){
    requireValue(bytes[p++]===0xff);
    while(bytes[p]===0xff)p++;
    const marker=bytes[p++];
    if(marker===0xd9){requireValue(scan&&p===bytes.length);return;}
    const size=bytes.readUInt16BE(p);
    requireValue(size>=2&&p+size<=bytes.length);
    if([0xc0,0xc1,0xc2].includes(marker)){
      requireValue(!frame&&size>=11&&bytes[p+2]===8&&size===8+3*bytes[p+7]);
      dimensions(bytes.readUInt16BE(p+5),bytes.readUInt16BE(p+3));frame=true;
    }else if(marker===0xda){
      requireValue(frame&&size>=8&&size===6+2*bytes[p+2]);
      p+=size;scan=true;
      const start=p;
      while(p<bytes.length){
        if(bytes[p]!==0xff){p++;continue;}
        if(bytes[p+1]===0||bytes[p+1]>=0xd0&&bytes[p+1]<=0xd7){p+=2;continue;}
        break;
      }
      requireValue(p>start);
      continue;
    }else requireValue(marker>=0xe0&&marker<=0xef||[0xc4,0xdb,0xdd,0xfe].includes(marker));
    p+=size;
  }
  requireValue(false);
}

export function validateImage(image){
  try{
    requireValue(fields(image,['mime','bytes'])&&Buffer.isBuffer(image.bytes)&&image.bytes.length<=MAX_IMAGE);
    if(image.mime==='image/png')return png(image.bytes);
    requireValue(image.mime==='image/jpeg');jpeg(image.bytes);
  }catch{throw Error('Expected a bounded PNG or JPEG matching the image type.');}
}

function resolveBackend(config){
  requireValue(fields(config,['baseUrl','model','api','apiKey']));
  const {baseUrl,model,api,apiKey}=config;
  requireValue(['responses','chat/completions','images/generations'].includes(api));
  requireValue(typeof model==='string'&&/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(model)
    &&!/\.\.|\/\/|:$|\/$|:\/|[\r\n]/.test(model));
  // Require a canonical, literal API root. The URL parser otherwise normalizes
  // dot segments, abbreviated IPs and backslashes before an allowlist sees them.
  requireValue(typeof baseUrl==='string'&&baseUrl.length<=512&&!/[^!-~]/.test(baseUrl));
  const parts=/^https?:\/\/([a-z0-9.-]+|\[::1\])(?::([1-9]\d{0,4}))?((?:\/[A-Za-z0-9_~-][A-Za-z0-9_.~-]*)*)\/?$/.exec(baseUrl);
  const url=new URL(baseUrl);
  requireValue(parts&&parts[1]===url.hostname&&!url.hostname.split('.').some(s=>!s||s.startsWith('-')||s.endsWith('-')||s.length>63));
  const loopback=['localhost','127.0.0.1','[::1]'].includes(url.hostname);
  requireValue(url.protocol==='https:'||loopback);
  if(url.hostname==='localhost'&&url.protocol==='http:')url.hostname='127.0.0.1';
  requireValue(loopback&&apiKey===undefined||typeof apiKey==='string'&&apiKey.length<=1024&&
    /^[A-Za-z0-9._~+/-]+=*$/.test(apiKey)&&!/\s/.test(apiKey));
  url.pathname=parts[3]+'/'+api;
  return {endpoint:url.href,api,model,apiKey};
}

function payload(api,model,prompt,image){
  requireValue(typeof prompt==='string'&&prompt.trim()&&prompt.isWellFormed()&&
    !prompt.includes('\0')&&Buffer.byteLength(prompt)<=MAX_PROMPT);
  if(api==='images/generations'){
    requireValue(image===undefined);
    // GPT Image already returns base64. Older compatible services require
    // response_format instead. Neither case permits downloading a provider URL.
    return {model,prompt,n:1,...(/^gpt-image-/.test(model)?{output_format:'png'}:{response_format:'b64_json'})};
  }
  validateImage(image);
  const url='data:'+image.mime+';base64,'+image.bytes.toString('base64');
  if(api==='responses')return {model,store:false,stream:false,max_output_tokens:OUTPUT_TOKENS,input:[
    {role:'user',content:[{type:'input_text',text:prompt},{type:'input_image',image_url:url}]}]};
  return {model,stream:false,max_tokens:OUTPUT_TOKENS,messages:[
    {role:'user',content:[{type:'text',text:prompt},{type:'image_url',image_url:{url}}]}]};
}

async function readJson(response,cap){
  requireValue(response.ok&&!response.redirected&&response.body&&
    /^application\/json(?:\s*;\s*charset="?utf-8"?)?$/i.test(response.headers.get('content-type')||''));
  const length=response.headers.get('content-length');
  requireValue(length===null||/^\d+$/.test(length)&&Number(length)<=cap);
  const chunks=[];
  let total=0;
  for await(const chunk of response.body){
    total+=chunk.byteLength;requireValue(total<=cap);chunks.push(chunk);
  }
  return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks,total)));
}

function result(raw,api,apiKey){
  requireValue(raw&&!raw.error);
  let output;
  if(api==='images/generations'){
    requireValue(Array.isArray(raw.data)&&raw.data.length===1&&!Object.hasOwn(raw.data[0],'url'));
    const b64=raw.data[0].b64_json;
    requireValue(typeof b64==='string'&&b64.length<=Math.ceil(MAX_IMAGE/3)*4);
    const bytes=Buffer.from(b64,'base64');
    requireValue(bytes.toString('base64')===b64);
    output={mime:'image/png',bytes};validateImage(output);
  }else{
    let text;
    if(api==='responses'){
      requireValue(raw.status==='completed'&&Array.isArray(raw.output));
      const messages=raw.output.filter(x=>x.type!=='reasoning');
      requireValue(messages.length===1);
      const m=messages[0];
      requireValue(m.type==='message'&&m.role==='assistant'&&(!m.status||m.status==='completed')&&Array.isArray(m.content));
      text=m.content.map(c=>{
        requireValue(c.type==='output_text'&&typeof c.text==='string');return c.text;
      }).join('');
    }else{
      requireValue(Array.isArray(raw.choices)&&raw.choices.length===1);
      const {finish_reason,message}=raw.choices[0];
      requireValue(finish_reason==='stop'&&message.role==='assistant'&&!message.tool_calls&&!message.function_call&&!message.refusal);
      text=message.content;
    }
    requireValue(typeof text==='string'&&text.isWellFormed());
    text=text.trim().replace(/^<think>[\s\S]*?<\/think>\s*/i,'');
    requireValue(text&&!/<\/?think>|\0/i.test(text)&&Buffer.byteLength(text)<=MAX_TEXT&&(!apiKey||!text.includes(apiKey)));
    output={mime:'text/plain',bytes:Buffer.from(text)};
  }
  if(raw.usage!=null){
    const inputTokens=api==='chat/completions'?raw.usage.prompt_tokens:raw.usage.input_tokens;
    const outputTokens=api==='chat/completions'?raw.usage.completion_tokens:raw.usage.output_tokens;
    requireValue([inputTokens,outputTokens].every(n=>Number.isSafeInteger(n)&&n>=0&&n<=0xffffffff));
    output.usage={inputTokens,outputTokens};
  }
  return output;
}

export function createBackend(config){
  let backend;
  try{backend=resolveBackend(config);}catch{throw Error('Invalid media backend configuration.');}
  const {endpoint,model,api,apiKey}=backend;
  const generation=api==='images/generations';
  return async request=>{
    let body,signal;
    try{
      requireValue(fields(request,['prompt','image','signal']));
      signal=request.signal;
      requireValue(signal===undefined||signal instanceof AbortSignal);
      body=JSON.stringify(payload(api,model,request.prompt,request.image));
    }catch{throw Error('Invalid media backend request.');}
    const stop=new AbortController();
    const timeout=AbortSignal.timeout(generation?180000:110000);
    const abort=AbortSignal.any([stop.signal,timeout,...(signal?[signal]:[])]);
    try{
      abort.throwIfAborted();
      const response=await fetch(endpoint,{method:'POST',redirect:'error',cache:'no-store',credentials:'omit',
        headers:{'content-type':'application/json','accept':'application/json','accept-encoding':'identity',
          ...(apiKey?{authorization:'Bearer '+apiKey}:{})},body,signal:abort});
      const data=await readJson(response,generation?Math.ceil(MAX_IMAGE/3)*4+65536:256*1024);
      abort.throwIfAborted();
      return result(data,api,apiKey);
    }catch{
      if(signal?.aborted)throw new DOMException('Media request canceled.','AbortError');
      throw Error(timeout.aborted?'Media backend timed out.':'Media backend request failed.');
    }finally{stop.abort();}
  };
}
