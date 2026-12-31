// SPDX-License-Identifier: Apache-2.0
// Protocol unit tests only. No requests leave this process, no account, payment
// or model is involved. Image fixtures are generated test swatches.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {deflateSync,crc32} from 'node:zlib';
import {createBackend,validateImage} from './backend.mjs';

function chunk(type,bytes){
  const c=Buffer.alloc(bytes.length+12);
  c.writeUInt32BE(bytes.length);
  c.write(type,4,'ascii');
  bytes.copy(c,8);
  c.writeUInt32BE(crc32(c.subarray(4,-4)),c.length-4);
  return c;
}
function png(width=1,scan=Buffer.from([0,5,7,9,255])){
  const head=Buffer.from('00000001000000010806000000','hex');
  head.writeUInt32BE(width);
  return {mime:'image/png',bytes:Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),
    chunk('IHDR',head),chunk('IDAT',deflateSync(scan)),chunk('IEND',Buffer.alloc(0))])};
}
const jpeg={mime:'image/jpeg',bytes:Buffer.from('/9j/4AAQSkZJRgABAgAAAQABAAD//gAQTGF2YzYyLjI4LjEwMQD/2wBDAAgEBAQEBAUFBQUFBQYGBgYGBgYGBgYGBgYHBwcICAgHBwcGBgcHCAgICAkJCQgICAgJCQoKCgwMCwsODg4RERT/xABMAAEBAAAAAAAAAAAAAAAAAAAABgEBAQAAAAAAAAAAAAAAAAAABgcQAQAAAAAAAAAAAAAAAAAAAAARAQAAAAAAAAAAAAAAAAAAAAD/wAARCAAQABADASIAAhEAAxEA/9oADAMBAAIRAxEAPwCLAE1/f//Z','base64')};
const model='local-vision',baseUrl='http://127.0.0.1:8123/v1';
const vision={baseUrl,model,api:'responses'},chat={...vision,api:'chat/completions'};
const generation={baseUrl,model:'still',api:'images/generations'};
const image=png(),prompt='Inspect the red detail';
const answer=(text='Visible',reason='stop')=>({choices:[
  {finish_reason:reason,message:{role:'assistant',content:text}}]});
const response=(part={type:'output_text',text:'Seen'})=>({status:'completed',output:[
  {type:'reasoning',summary:'excluded'},{type:'message',role:'assistant',content:[part]}]});
const b64=image.bytes.toString('base64');

test('backend pins operator-selected API, transport, model and credentials',()=>{
  for(const baseUrl of ['http://example.org','ftp://localhost','https://user:pass@host.invalid',
    'http://127.1:88','http://[::1]:0','http://localhost:9000/x?','http://localhost:9000/#',
    'https://example.org/v1/../a','https://example.org/%2F','https://example.org\\a','https://example.org//x',
    'https://example.org:8080\r\nx-header:value','http://localhost.example.org','http://127.0.0.1@evil.invalid']){
    assert.throws(()=>createBackend({...vision,baseUrl,apiKey:'fixture'}),/configuration/);
  }
  for(const props of [{model:null},{model:'bad\nname'},{model:'model?override'},{model:'bad//'},{model:'https://example.org'},
    {baseUrl:'https://example.org/v1'},{api:'completions'},{api:'audio/generations'},{apiKey:''},
    {apiKey:'invalid injected secret\nHeader:value'},{headers:{Authorization:'anything'}},{tools:['bad']}]){
    assert.throws(()=>createBackend({...vision,...props}),{message:'Invalid media backend configuration.'});
  }
  assert.equal(typeof createBackend({...chat,baseUrl:'http://[::1]:8500/v1/'}),'function');
});

test('rejects fake, truncated, oversized and malformed images',()=>{
  assert.equal(validateImage(image),undefined);
  assert.equal(validateImage(jpeg),undefined);
  const tampered=png();tampered.bytes[33]^=1;
  for(const x of [null,{},tampered,png(99999),png(1,Buffer.from([6,5,7,9,255])),png(1,Buffer.alloc(4096)),
    {...image,mime:'image/jpeg'},{...jpeg,mime:'image/png'},{...image,bytes:image.bytes.subarray(0,8)},
    {...image,bytes:Buffer.concat([image.bytes,Buffer.from('suffix')])},{...image,bytes:Buffer.alloc(8*1024*1024+1)},
    {...jpeg,bytes:jpeg.bytes.subarray(0,-2)},{...jpeg,bytes:Buffer.from('ffd8ffd9','hex')}]){
    assert.throws(()=>validateImage(x),/PNG or JPEG/);
  }
});

test('bad capability, image, prompt and cancellation cannot reach fetch',async t=>{
  const transport=t.mock.method(globalThis,'fetch',()=>{throw Error('must not dispatch');});
  for(const args of [{prompt},{prompt:'  ',image},{prompt:'é'.repeat(4097),image},
    {image,prompt,model:'other'},{image,prompt,apiKey:'override'},{image,prompt,signal:'bad'},
    {prompt,image:{mime:'image/png',url:'https://example.invalid'}}])
    await assert.rejects(createBackend(chat)(args),/Invalid media backend request/);
  await assert.rejects(createBackend(generation)({prompt,image}),/Invalid media backend request/);
  await assert.rejects(createBackend(vision)({prompt,image,signal:AbortSignal.abort('redact')}),{name:'AbortError'});
  assert.equal(transport.mock.callCount(),0);
});

test('Responses uses inline image data and returns only completed text and normalized tokens',async t=>{
  const apiKey='fixture-only-secret';
  const fetcher=t.mock.method(globalThis,'fetch',async()=>Response.json({...response(),usage:{input_tokens:112,output_tokens:8}}));
  const result=await createBackend({...vision,baseUrl:'https://seller.invalid/v1/',apiKey})({prompt,image});
  assert.deepEqual(result,{bytes:Buffer.from('Seen'),mime:'text/plain',usage:{inputTokens:112,outputTokens:8}});
  const [url,opts]=fetcher.mock.calls[0].arguments;
  assert.equal(url,'https://seller.invalid/v1/responses');
  assert.equal(opts.redirect,'error');assert.equal(opts.method,'POST');
  assert.equal(opts.headers.authorization,'Bearer '+apiKey);
  const body=JSON.parse(opts.body);
  assert.equal(body.model,model);assert.equal(body.store,false);assert.equal(body.stream,false);
  assert.equal(body.max_output_tokens,2048);
  assert.deepEqual(body.input,[{role:'user',content:[{type:'input_text',text:prompt},{type:'input_image',image_url:'data:image/png;base64,'+b64}]}]);
});

test('Chat Completions carries JPEG, strips hidden reasoning and returns no raw provider metadata',async t=>{
  const reply={...answer('<think>private</think>\nVisible'),usage:{prompt_tokens:120,completion_tokens:12}};
  const fetcher=t.mock.method(globalThis,'fetch',async()=>Response.json(reply));
  const result=await createBackend(chat)({prompt,image:jpeg});
  const [url,opts]=fetcher.mock.calls[0].arguments;
  assert.equal(url,baseUrl+'/chat/completions');
  assert.equal(opts.headers.authorization,undefined);
  const body=JSON.parse(opts.body);
  assert.equal(body.max_tokens,2048);assert.equal(body.stream,false);
  assert.deepEqual(body.messages,[{role:'user',content:[{type:'text',text:prompt},
    {type:'image_url',image_url:{url:'data:image/jpeg;base64,'+jpeg.bytes.toString('base64')}}]}]);
  assert.deepEqual(result,{bytes:Buffer.from('Visible'),mime:'text/plain',usage:{inputTokens:120,outputTokens:12}});
});

test('generation is one bounded PNG and never follows returned URLs',async t=>{
  let reply={data:[{b64_json:b64}]};
  const fetcher=t.mock.method(globalThis,'fetch',async()=>Response.json(reply));
  for(const model of ['still','gpt-image-1']){
    assert.deepEqual(await createBackend({...generation,model})({prompt}),image);
    const [url,opts]=fetcher.mock.calls.at(-1).arguments;
    assert.equal(url,baseUrl+'/images/generations');
    assert.deepEqual(JSON.parse(opts.body),{prompt,model,n:1,...(model==='still'?{response_format:'b64_json'}:{output_format:'png'})});
  }
  const bad=[[{url:'https://example.invalid/file'}],[{url:'https://example.invalid/file',b64_json:b64}],
    [{b64_json:b64+'\n'}],[{b64_json:jpeg.bytes.toString('base64')}],[{b64_json:'ZmFrZQ=='}],[],[{b64_json:b64},{b64_json:b64}]];
  for(const data of bad){
    reply={data};await assert.rejects(createBackend(generation)({prompt}),/backend request failed/);
  }
  assert.equal(fetcher.mock.callCount(),2+bad.length);
});

test('rejects incomplete output, invalid usage, API errors and oversized streams with redacted errors',async t=>{
  const apiKey='fixture-only-secret';
  let get;
  const dispatch=t.mock.method(globalThis,'fetch',async()=>get());
  const cases=[
    [chat,()=>Response.json(answer(apiKey))],[chat,()=>Response.json(answer('draft','length'))],
    [chat,()=>Response.json(answer(' <think>hidden'))],[chat,()=>Response.json(answer('x'.repeat(65537)))],
    [chat,()=>Response.json({...answer(),usage:{prompt_tokens:-1,completion_tokens:12}})],
    [chat,()=>Response.json({...answer(),error:{message:apiKey}})],
    [chat,()=>Response.json({error:apiKey},{status:403})],[chat,()=>{throw Error(apiKey);}],
    [chat,()=>new Response(apiKey,{headers:{'content-type':'application/json'}})],
    [chat,()=>Response.json(answer(),{headers:{'content-length':'5000000'}})],
    [chat,()=>Response.json({...answer(),extra:'x'.repeat(256*1024)})],
    [chat,()=>Response.redirect('https://example.invalid/private')],
    [vision,()=>Response.json({...response(),status:'incomplete'})],
    [vision,()=>Response.json(response({type:'refusal',refusal:apiKey}))],
    [vision,()=>Response.json({status:'completed',output:[{type:'function_call'}]})],
  ];
  for(const [config,fn] of cases){
    get=fn;
    await assert.rejects(createBackend({...config,apiKey})({prompt,image}),{message:'Media backend request failed.'});
  }
  assert.equal(dispatch.mock.callCount(),cases.length);
});

test('expired deadline prevents dispatch and client abort does not surface its private reason',async t=>{
  const controller=new AbortController();
  const transport=t.mock.method(globalThis,'fetch',async()=>{
    controller.abort(Error('private reason'));
    throw controller.signal.reason;
  });
  await assert.rejects(createBackend(chat)({prompt,image,signal:controller.signal}),
    {name:'AbortError',message:'Media request canceled.'});
  const timer=t.mock.method(AbortSignal,'timeout',()=>AbortSignal.abort('redact'));
  await assert.rejects(createBackend(vision)({prompt,image}),{message:'Media backend timed out.'});
  await assert.rejects(createBackend(generation)({prompt}),{message:'Media backend timed out.'});
  assert.deepEqual(timer.mock.calls.map(c=>c.arguments[0]),[110000,180000]);
  assert.equal(transport.mock.callCount(),1);
});
