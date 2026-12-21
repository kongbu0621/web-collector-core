import {test} from 'node:test';
import assert from 'node:assert/strict';
import {decideRun} from '../dist/core/run-decision.js';
import {CollectorError} from '../dist/contracts/errors.js';
import {summarySchema} from '../dist/contracts/schemas.js';

const error=code=>new CollectorError(code,'fixture','Fixture error.');
const freeze=value=>{if(value&&typeof value==='object'){Object.values(value).forEach(freeze);Object.freeze(value);}return value;};
function snapshot(){return {
  schema_version:'4',run_id:'00000000-0000-4000-8000-000000000001',lifecycle_state:'running',status:null,
  coverage:'unknown',stop_reason:'running',resumable:true,finished_at:null,next_cursor:null,not_before:null,
  elapsed_ms:50,paused_ms:0,seq:7,output:{records:'records.jsonl',events:'events.jsonl'},errors:{},
  counts:{requested_pages:1,unique_pages:1,succeeded_pages:1,failed_pages:0,pending_pages:0,records:1,attempts:1,network_requests:1},
  discovery:{enqueued:0,duplicates:0,excluded_scope:0,invalid_urls:0,depth_limited:0,queue_limited:0,pagination_rejected:0,link_limited:0,pagination_loops:0},
};}
const limits={max_pages:10,max_total_attempts:10,run_timeout_ms:1000};
const completion=(current,extra={})=>decideRun({phase:'before_commit',current,limits,elapsedMs:current.elapsed_ms,nextSeq:8,finishedAt:'2026-12-12T00:00:00.000Z',...extra});

for(const field of ['primaryFailure','budgetStop','observedStop'])for(const explicitlyCancelled of [false,true])test('decision storage fault wins at '+field+'; explicit cancellation='+explicitlyCancelled,()=>{
  const primary=error('INTERNAL_ERROR'),storage=error('STORAGE_ERROR'),facts=freeze({phase:'stops',primaryFailure:primary,observedStop:error('PAUSED'),explicitlyCancelled,[field]:storage});
  const result=decideRun(facts);assert.equal(result.kind,'error');assert.equal(result.error,storage);assert.equal(primary.code,'INTERNAL_ERROR');
});

test('decision before-cleanup checkpoint preserves the storage error without consulting external state',()=>{
  const storage=error('STORAGE_ERROR');assert.equal(decideRun({phase:'before_cleanup',primaryFailure:storage}).error,storage);
  for(const code of ['INTERNAL_ERROR','PAUSED','CANCELLED'])assert.equal(decideRun({phase:'before_cleanup',primaryFailure:error(code)}).kind,'drain');
});

test('decision retains the original primary failure while choosing the effective stop',()=>{
  const primary=freeze(error('INTERNAL_ERROR')),pause=freeze(error('PAUSED')),budget=freeze(error('BUDGET_EXCEEDED'));
  assert.equal(decideRun({phase:'stops',primaryFailure:primary,observedStop:pause,budgetStop:budget,explicitlyCancelled:false}).effectiveFailure,pause);
  assert.equal(decideRun({phase:'stops',primaryFailure:primary,observedStop:budget,budgetStop:budget,explicitlyCancelled:false}).effectiveFailure,budget);
  assert.equal(decideRun({phase:'stops',primaryFailure:primary,observedStop:pause,explicitlyCancelled:true}).effectiveFailure.code,'CANCELLED');
  assert.equal(primary.code,'INTERNAL_ERROR');
});

const cases=[
  ['complete',{}, {}, ['completed','success','complete','queue_exhausted']],
  ['failed page',{counts:{succeeded_pages:0,failed_pages:1,records:0}}, {}, ['failed','failed','unknown','page_failures']],
  ['mixed pages',{counts:{unique_pages:2,failed_pages:1}}, {}, ['completed','partial','unknown','page_failures']],
  ['page cap',{counts:{unique_pages:11,pending_pages:10}}, {}, ['completed','partial','capped','max_pages']],
  ['attempt cap',{counts:{attempts:10,pending_pages:1}}, {}, ['completed','partial','capped','max_total_attempts']],
  ['deadline',{elapsed_ms:1000,errors:{BUDGET_EXCEEDED:1}}, {effectiveFailure:new CollectorError('BUDGET_EXCEEDED','runtime','Expired.')}, ['completed','partial','capped','run_timeout']],
  ['pause keeps exhausted attempts pending',{counts:{attempts:10,pending_pages:1}}, {effectiveFailure:error('PAUSED')}, ['paused',null,'unknown','caller_paused']],
  ['cancel keeps existing coverage cap',{errors:{BUDGET_EXCEEDED:1}}, {effectiveFailure:error('CANCELLED')}, ['cancelled','cancelled','capped','caller_cancelled']],
  ['cooldown and budget',{elapsed_ms:1000,errors:{BUDGET_EXCEEDED:1},counts:{pending_pages:1}}, {cooldownReason:'rate_limited',effectiveFailure:error('BUDGET_EXCEEDED')}, ['paused',null,'capped','rate_limited']],
  ['pause overrides cooldown',{}, {cooldownReason:'rate_limited',effectiveFailure:error('PAUSED')}, ['paused',null,'unknown','caller_paused']],
  ['cancel overrides cooldown',{}, {cooldownReason:'rate_limited',effectiveFailure:error('CANCELLED')}, ['cancelled','cancelled','unknown','caller_cancelled']],
];
for(const [name,patch,extra,expected] of cases)test('decision summary: '+name,()=>{
  const original=snapshot(),current=freeze({...original,...patch,counts:{...original.counts,...patch.counts}}),before=structuredClone(current);
  const result=completion(current,extra),s=result.summary;
  assert.deepEqual([s.lifecycle_state,s.status,s.coverage,s.stop_reason],expected);summarySchema.parse(s);
  assert.equal(result.eventType,s.resumable?'run_paused':'run_finished');assert.equal(s.seq,8);
  assert.equal(s.finished_at,s.resumable?null:'2026-12-12T00:00:00.000Z');
  assert.deepEqual(current,before);assert.deepEqual(completion(current,extra),result);
});

for(const [flag,reason] of Object.entries({pagination_rejected:'pagination_target_rejected',pagination_loops:'pagination_loop',queue_limited:'max_queued_urls',depth_limited:'max_depth',link_limited:'max_links_per_page'}))test('decision discovery coverage: '+flag,()=>{
  const current=snapshot();current.discovery[flag]=1;const s=completion(freeze(current)).summary;assert.equal(s.stop_reason,reason);assert.equal(s.coverage,'capped');assert.equal(s.status,'partial');
});

test('decision warning is separate from the supplied journal snapshot',()=>{
  const current=freeze(snapshot()),failure=error('INTERNAL_ERROR'),result=completion(current,{effectiveFailure:failure});
  assert.equal(result.warning,failure);assert.deepEqual(current.errors,{});
  assert.equal(completion({...current,errors:{INTERNAL_ERROR:1}},{effectiveFailure:failure}).warning,undefined);
  for(const code of ['PAUSED','CANCELLED'])assert.equal(completion(current,{effectiveFailure:error(code)}).warning,undefined);
});
