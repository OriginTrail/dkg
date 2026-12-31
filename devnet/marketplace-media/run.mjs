// SPDX-License-Identifier: Apache-2.0
// Single-user, local pilot. No daemon settings or DKG wallets are read.
import {open,lstat} from 'node:fs/promises';
import {mediaPilot,digest} from './jobs.mjs';

async function read(path,limit){
  const file=await open(path,'r');
  try{
    const stat=await file.stat();
    if(!stat.isFile()||stat.size<1||stat.size>limit)throw Error();
    const buf=Buffer.alloc(stat.size);
    const {bytesRead}=await file.read(buf,0,stat.size,0);
    if(bytesRead!==stat.size)throw Error();
    return buf;
  }finally{await file.close();}
}

async function main(){
  const [action,api,model,promptPath,input,output,...rest]=process.argv.slice(2);
  if(!['review','run'].includes(action)||!output||rest.length||
     (api==='images/generations')!==(input==='-'))throw Error();
  const port=Number(process.env.MEDIA_PORT??8080);
  if(!Number.isInteger(port)||port<1||port>65535)throw Error();
  const pilot=mediaPilot({api,model,baseUrl:'http://127.0.0.1:'+port+'/v1'});
  try{
    const bytes=input!=='-'?await read(input,pilot.capability.maxImageBytes):null;
    const image=bytes?{bytes,mime:bytes[0]===137?'image/png':'image/jpeg'}:undefined;
    const prompt=new TextDecoder('utf-8',{fatal:true}).decode(await read(promptPath,8192));
    const owner='local',job=pilot.stage(owner,{prompt,image});
    if(action==='review'){
      console.log(JSON.stringify({contactedBackend:false,capability:pilot.capability,input:job.proposal.image}));
      return;
    }
    if(await lstat(output).catch(error=>{if(error.code!=='ENOENT')throw error;}))throw Error();
    pilot.submit(owner,job.id,job.proposal.commitment);
    const result=await pilot.wait(owner,job.id);
    if(result.state!=='ready')throw Error();
    const data=pilot.download(owner,job.id);
    if(data.length!==result.output.bytes||digest(data)!==result.output.sha256)throw Error();
    const file=await open(output,'wx',0o600);
    try{
      await file.writeFile(data);
      console.log(JSON.stringify({settlement:pilot.capability.settlement,output:result.output,usage:result.usage}));
    }finally{await file.close();}
  }finally{pilot.close();}
}
main().catch(()=>{
  console.error('Media pilot failed. Check arguments, local model, input and new output path. No automatic retry.');
  process.exitCode=1;
});
