import test from 'node:test';
import assert from 'node:assert/strict';
import { BrowserCellExecutor } from './browser-tool-executor.js';

const context={threadId:'thread',budId:'bud',machineId:'machine',ownerUserId:'alice',turnId:'turn',cli:{requestId:"r",fingerprint:"f",dispatchId:"d",transportId:"t",codeHash:"h"},signal:new AbortController().signal};
test('uncertain clicks retain honest outcomes without retry or invented success',async()=>{
  let calls=0;
  const executor=new BrowserCellExecutor({available:async()=>true,executeCell:async()=>{
    calls++;
    throw new Error("sensitive transport content");
  }},async()=>true);
  const result = await executor.execute(context, "await handle.click()");
  assert.equal(calls, 1);
  assert.deepEqual(result, {ok:false, outcome:"unknown", error:"browser_outcome_unknown"});
});
