import test from 'node:test';
import assert from 'node:assert/strict';
import { workerRole, httpMode, externalWorkers, drainBatches, workers } from '../computeMode';
import { receiveMedia } from '../mediaQueue';

const gamma = {
  ONEHOOK_STAGE:'gamma', AZURE_STORAGE_ACCOUNT:'onehookstorageag8rob', AZURE_SESSION_CONTAINER:'aisessions',
  ONEHOOK_DATA_API_AWS_ROLE_ARN:'arn:aws:iam::123456789012:role/OneHook-MrOneHook-gamma-Role',
  ONEHOOK_DATA_API_AWS_WEB_IDENTITY_AUDIENCE:'api://test',
};
test('legacy runs unchanged and isolated workers cannot run HTTP or touch another environment', () => {
  assert.equal(httpMode({}),'combined');
  assert.equal(httpMode({...gamma, ONEHOOK_COMPUTE_ROLE:'api'}),'api');
  for (const role of workers) {
    const env={...gamma, ONEHOOK_COMPUTE_ROLE:role};
    assert.equal(workerRole(env),role);
    assert.throws(()=>httpMode(env));
    assert.throws(()=>workerRole({...env, ONEHOOK_STAGE:'prod'}));
    assert.throws(()=>workerRole({...env, AZURE_STORAGE_ACCOUNT:'another'}));
    assert.throws(()=>workerRole({...env, MR_ONEHOOK_PRO_PAYMENT_PROVIDER:'real'}));
  }
  assert.throws(()=>workerRole({...gamma, ONEHOOK_COMPUTE_ROLE:'api'}));
  assert.throws(()=>workerRole({...gamma, ONEHOOK_COMPUTE_ROLE:'erasure', ONEHOOK_DATA_API_AWS_ROLE_ARN:''}));
});
test('independent gamma cutovers never disable an unrelated embedded consumer',()=>{
  assert.deepEqual([...externalWorkers({})],[]);
  assert.deepEqual([...externalWorkers({...gamma,ONEHOOK_COMPUTE_ROLE:'api'})],workers);
  for (let mask=0;mask<16;mask++) {
    const selected=workers.filter((_,i)=>mask & (1 << i));
    assert.deepEqual([...externalWorkers({...gamma,ONEHOOK_EXTERNAL_WORKERS:selected.join(',')})],selected);
  }
  for (const value of ['media,', 'api','renewals,renewals','erasure,typo']) {
    assert.throws(()=>externalWorkers({...gamma,ONEHOOK_EXTERNAL_WORKERS:value}));
  }
  assert.throws(()=>externalWorkers({...gamma,ONEHOOK_STAGE:'prod',ONEHOOK_EXTERNAL_WORKERS:'media'}));
  assert.throws(()=>externalWorkers({...gamma,ONEHOOK_COMPUTE_ROLE:'api',ONEHOOK_EXTERNAL_WORKERS:'media'}));
});
test('SQS drains stop on empty, shutdown, failure and the batch ceiling',async()=>{
  let n=0;
  assert.equal(await drainBatches(async()=>++n<3?['settled']:[],()=>false),2);
  assert.equal(await drainBatches(async()=>['erased'],()=>false),8);
  assert.equal(await drainBatches(async()=>assert.fail(),()=>true),0);
  await assert.rejects(drainBatches(async()=>['failed'],()=>false));
});
test('retry interrupted media work and confirm a poison copy before deleting a failed job',async()=>{
  const actions:string[]=[];
  const message={messageText:'sealed',dequeueCount:1,messageId:'id',popReceipt:'receipt'};
  const queue={receiveMessages:async()=>({receivedMessageItems:[message]}),
    deleteMessage:async()=>{actions.push('deleted'); return {};}} as unknown as Parameters<typeof receiveMedia>[0];
  const poison={sendMessage:async()=>{actions.push('copied');return {};}} as unknown as Parameters<typeof receiveMedia>[1];
  const fail=async()=>{throw Error('failure');};
  await assert.rejects(receiveMedia(queue,poison,fail));
  assert.deepEqual(actions,[]);
  message.dequeueCount=5;
  await assert.rejects(receiveMedia(queue,{ sendMessage:fail },fail));
  assert.deepEqual(actions,[]);
  await assert.rejects(receiveMedia(queue,poison,fail));
  assert.deepEqual(actions,['copied','deleted']);
});
