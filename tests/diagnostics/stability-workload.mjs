// Test double for a temporary copy of scripts/stability.mjs. No observations
// from this control are used for acceptance or written to the repository.
import {writeFile} from 'node:fs/promises';
import {join} from 'node:path';

const fault = process.env.TEST_WORKLOAD;
const summaries = new Map();
let time = 0, round = 0;
Object.defineProperty(globalThis, 'performance', {value: {now: () => time++}});
export const eventSchema = {parse: event => event};
export const versions = () => ({});
export const hash = () => 'test';
export const readRun = async id => summaries.get(id);

export async function* collectMany(jobs, {data_dir}) {
  round++;
  // The second clock read crosses the threshold after round 17 is emitted.
  time = round < 17 ? round * 400000 : round === 17 ? 7199999 : 7201000;
  for (const {source, request} of jobs) {
    const {source_id, mode} = source;
    const run_id = source_id + round;
    const events = [], records = [];
    const emit = (type, data) => events.push({type, data, seq: events.length + 1, run_id});
    emit('run_started', {});
    const backend = {http: 'impit', browser: 'chromium', stealth: 'camoufox'}[mode];
    for (const url of request.seed_urls) {
      const attempt = {request_id: url, attempt_count: 1, backend};
      if (fault === 'backend' && mode === 'stealth') attempt.backend = 'chromium';
      if (fault === 'repeat') attempt.request_id = 'same';
      emit('attempt_started', attempt);
      if (fault === 'unpaired') attempt.request_id += '-changed';
      emit('attempt_result', {...attempt, request_id: url, outcome: 'valid', error: null});
      if (fault === 'repeat') events.at(-1).data.request_id = 'same';
      const title = mode === 'http' ? '测试项目 Café' : 'Rendered by JavaScript';
      const record = {url, content_hash: 'test', payload: {title, marker: '\ufffd'}};
      records.push({payload: record.payload, url, content_hash: 'test'});
      emit('record_committed', record);
    }
    const output = {records: run_id + '.records', events: run_id + '.events'};
    const data = {counts: {succeeded_pages: 4, attempts: 4, records: 4}, status: 'success', output};
    emit('run_finished', data);
    summaries.set(run_id, fault === 'summary' ? {...data, status: 'failed'} : data);
    if (fault === 'run') events[1].run_id = 'foreign';
    const lines = entries => entries.map(e => JSON.stringify(e) + '\n').join('');
    let recordBytes = lines(records);
    if (fault === 'duplicate') recordBytes = recordBytes.replace('"url":', '"url":"different","url":');
    if (fault === 'newline') recordBytes = recordBytes.trimEnd();
    if (fault === 'encoding') {
      const bytes = Buffer.from(recordBytes), pos = bytes.indexOf('\ufffd');
      recordBytes = Buffer.concat([bytes.subarray(0, pos), Buffer.of(0xff), bytes.subarray(pos + 3)]);
    }
    await writeFile(join(data_dir, output.records), recordBytes);
    await writeFile(join(data_dir, output.events), lines(fault === 'events' ? events.slice(1) : events));
    for (const event of events) yield {source_id, event};
  }
}
