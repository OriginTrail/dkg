// SPDX-License-Identifier: Apache-2.0
// Local contract checks. No network, provider account or subscription.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mediaPilot, digest} from './jobs.mjs';

const fixture=()=>({mime:'image/png',bytes:Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64')});
const config={baseUrl:'http://127.0.0.1:8080/v1',model:'test',api:'chat/completions'};
const owner='authenticated-buyer';
function session(t,api=config.api){
  const pilot=mediaPilot({...config,api});
  t.after(()=>pilot.close());
  return pilot;
}

test('the exact staged input is private, pinned and executed once even under repeated submission',async t=>{
  const p=session(t),image=fixture(),prompt='private question';
  const sender=t.mock.method(globalThis,'fetch',async()=>Response.json({
    choices:[{finish_reason:'stop',message:{role:'assistant',content:'output'}}],
  }));
  const {id,proposal}=p.stage(owner,{prompt,image});
  assert.equal(sender.mock.callCount(),0);
  assert(!JSON.stringify(proposal).includes(prompt));
  assert.equal(proposal.capability.settlement,'disabled');
  assert.equal(proposal.image.sha256,digest(image.bytes));
  image.bytes.fill(0);
  assert.throws(()=>p.submit(owner,id,'wrong'),/Review/);
  assert.throws(()=>p.download(owner,id),/finished/);
  for(const action of ['status','submit','download','discard']){
    assert.throws(()=>p[action]('another buyer',id,proposal.commitment),/Unknown/);
  }
  proposal.image.sha256='changed';
  assert.equal(p.submit(owner,id,proposal.commitment).state,'running');
  assert.equal(p.submit(owner,id,proposal.commitment).state,'running');
  const end=await p.wait(owner,id);
  assert.equal(end.state,'ready');
  assert.equal(end.proposal.image.sha256,digest(fixture().bytes));
  assert.equal(end.output.sha256,digest('output'));
  p.download(owner,id).fill(0);
  assert.equal(p.download(owner,id).toString(),'output');
  assert.equal(p.submit(owner,id,proposal.commitment).state,'ready');
  assert.equal(sender.mock.callCount(),1);
  p.discard(owner,id);
  assert.throws(()=>p.status(owner,id),/Unknown/);
});

test('refuse incompatible directions, unknown fields, oversized prompts and unbounded staging',t=>{
  const p=session(t),q=session(t,'images/generations');
  for(const request of [{prompt:'image missing'},{prompt:'x',image:null},
    {prompt:'x',image:fixture(),url:'forbidden'},{prompt:'👋'.repeat(2049),image:fixture()}]){
    assert.throws(()=>p.stage(owner,request));
  }
  assert.throws(()=>q.stage(owner,{prompt:'a',image:fixture()}));
  for(let n=0;n<4;n++)q.stage(owner,{prompt:'text'});
  assert.throws(()=>q.stage(owner,{prompt:'text'}),/Busy/);
});

test('a failed attempt is terminal and does not release a result or repeat a dispatch',async t=>{
  const p=session(t,'images/generations');
  const send=t.mock.method(globalThis,'fetch',async()=>Response.json({error:'private failure'},{status:500}));
  const {id,proposal}=p.stage(owner,{prompt:'test'});
  p.submit(owner,id,proposal.commitment);
  assert.equal((await p.wait(owner,id)).state,'failed');
  assert.equal(p.submit(owner,id,proposal.commitment).state,'failed');
  assert.throws(()=>p.download(owner,id));
  assert.equal(send.mock.callCount(),1);
});

test('private PNG delivery matches its digest and expires',async t=>{
  const p=session(t,'images/generations');
  t.mock.method(globalThis,'fetch',async()=>Response.json({data:[{b64_json:fixture().bytes.toString('base64')}]}));
  const {id,proposal,expiresAt}=p.stage(owner,{prompt:'test'});
  p.submit(owner,id,proposal.commitment);
  const end=await p.wait(owner,id);
  assert.equal(end.output.mime,'image/png');
  assert.equal(digest(p.download(owner,id)),end.output.sha256);
  t.mock.method(Date,'now',()=>expiresAt);
  assert.throws(()=>p.download(owner,id),/expired/);
  assert.throws(()=>p.submit(owner,id,proposal.commitment),/expired/);
});
