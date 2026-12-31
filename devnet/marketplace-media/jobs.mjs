// SPDX-License-Identifier: Apache-2.0
// An in-process prototype. No chain access, payable requests, URLs from
// callers or public routes. The host supplies the authenticated owner.
import {createHash,randomUUID} from 'node:crypto';
import {validateImage,createBackend} from './backend.mjs';

export const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
const fingerprint=({mime,bytes})=>({mime,bytes:bytes.length,sha256:digest(bytes)});
const fail=()=>{throw Error('Unknown or expired job.');};

export function mediaPilot(settings){
  const run=createBackend(settings);
  const generate=settings.api==='images/generations';
  const capability=Object.freeze({
    version:1,model:settings.model,api:settings.api,
    input:Object.freeze(generate?['text/plain']:['text/plain','image/png','image/jpeg']),
    output:generate?'image/png':'text/plain',maxImages:generate?0:1,
    maxImageBytes:8388608,maxPromptBytes:8192,settlement:'disabled',
  });
  const jobs=new Map();
  let active;
  function forget(job){
    clearTimeout(job.timer);
    job.controller.abort();
    job.image?.bytes.fill(0);
    job.result?.bytes.fill(0);
    job.prompt=job.result=job.image=undefined;
    jobs.delete(job.id);
  }
  function lookup(owner,id){
    const job=jobs.get(id);
    if(!job || job.owner!==owner)fail();
    if(job.expiresAt<=Date.now()){forget(job);fail();}
    return job;
  }
  function status(owner,id){
    const {state,expiresAt,proposal,result}=lookup(owner,id);
    return {id,state,expiresAt,proposal:structuredClone(proposal),
      ...(result&&{output:fingerprint(result),usage:structuredClone(result.usage)})};
  }
  function stage(owner,request){
    if(typeof owner!=='string'||!owner.trim()||owner.length>256||!request||
      Object.getPrototypeOf(request)!==Object.prototype||
      Object.keys(request).some(k=>!['prompt','image'].includes(k)))
      throw Error('Invalid request.');
    const {prompt,image}=request;
    if(typeof prompt!=='string'||!prompt.trim()||prompt.includes('\0')||!prompt.isWellFormed()||
        Buffer.byteLength(prompt)>capability.maxPromptBytes||generate!==(image===undefined))
      throw Error('Unsupported request.');
    if(jobs.size>=4)throw Error('Busy. Finish or discard an earlier request.');
    if(image)validateImage(image);
    else if(!generate)throw Error('Select an image.');
    const input=image?{mime:image.mime,bytes:Buffer.from(image.bytes)}:undefined;
    const id=randomUUID(),expiresAt=Date.now()+5*60_000;
    const details={id,expiresAt,capability,promptSha256:digest(prompt),...(input&&{image:fingerprint(input)})};
    const proposal={...details,commitment:digest(JSON.stringify(details))};
    const job={id,owner,prompt,image:input,state:'staged',expiresAt,proposal,controller:new AbortController()};
    job.timer=setTimeout(()=>forget(job),5*60_000).unref();
    jobs.set(id,job);
    return status(owner,id);
  }
  function submit(owner,id,commitment){
    const job=lookup(owner,id);
    if(commitment!==job.proposal.commitment)throw Error('Review the exact request before submitting.');
    // One transition per ID. Concurrent or repeated submissions only read state.
    if(job.state!=='staged')return status(owner,id);
    if(active)throw Error('Another backend request is in flight.');
    job.state='running';
    active=job;
    job.finished=run({prompt:job.prompt,image:job.image,signal:job.controller.signal}).then(result=>{
      if(!jobs.has(id)){result.bytes.fill(0);return;}
      job.result=result;
      job.state='ready';
    }).catch(()=>{job.state='failed';}).finally(()=>{
      job.image?.bytes.fill(0);
      job.image=job.prompt=undefined;
      active=undefined;
    });
    return status(owner,id);
  }
  return Object.freeze({capability,stage,status,submit,
    async wait(owner,id){await lookup(owner,id).finished;return status(owner,id);},
    download(owner,id){
      const job=lookup(owner,id);
      if(job.state!=='ready')throw Error('No finished result.');
      return Buffer.from(job.result.bytes);
    },
    discard(owner,id){forget(lookup(owner,id));},
    close(){for(const job of jobs.values())forget(job);},
  });
}
