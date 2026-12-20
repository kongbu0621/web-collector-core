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
export const hash = value => Array.isArray(value) ? JSON.stringify(value) : 'test';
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
    emit('run_started', {source_id: fault === 'start-source' ? 'other' : source_id});
    const backend = {http: 'impit', browser: 'chromium', stealth: 'camoufox'}[mode];
    const urls = request.seed_urls.slice();
    if (fault === 'reverse') urls.reverse();
    for (const url of urls) {
      const request_id = hash([source_id, 'GET', url]);
      const attempt = {request_id, attempt_count: 1, backend};
      if (fault === 'backend' && mode === 'stealth') attempt.backend = 'chromium';
      if (fault === 'repeat') attempt.request_id = 'same';
      if (fault === 'foreign-request') attempt.request_id += '-other';
      emit('attempt_started', {...attempt});
      if (fault === 'unpaired') attempt.request_id += '-changed';
      emit('attempt_result', {...attempt, outcome: 'valid', error: null});
      const title = mode === 'http' ? '测试项目 Café' : 'Rendered by JavaScript';
      const record = {url, run_id, source_id, source_record_id: null, record_key: hash([source_id, 'url-position', url, 0]),
        content_hash: 'test', payload: {title, marker: '\ufffd'}};
      if (fault === 'record-source') record.source_id = 'other';
      if (fault === 'record-run') record.run_id = 'other';
      if (fault === 'record-key') record.record_key = 'other';
      records.push({payload: record.payload, ...record});
      emit('record_committed', record);
      const page = {...attempt, url, final_url: url, page_status: 'success', validation: 'valid',
        record_count: 1, error: null, http_status: 200};
      if (fault === 'page-failed') page.page_status = 'failed';
      if (fault === 'page-backend') page.backend = 'chromium';
      if (fault === 'page-count') page.record_count = 0;
      if (fault === 'page-id') page.request_id = 'other';
      if (fault === 'page-url') page.url = urls[0];
      if (fault === 'page-final') page.final_url = urls[0];
      if (fault !== 'page-missing') emit('page_result', page);
      if (fault === 'page-repeat') emit('page_result', page);
    }
    const output = {records: run_id + '.records', events: run_id + '.events'};
    const counts = {requested_pages: 4, unique_pages: 4, succeeded_pages: 4, failed_pages: 0,
      pending_pages: 0, attempts: 4, records: 4, network_requests: 4};
    if (fault === 'failed-count') counts.failed_pages = 1;
    const data = {run_id, seq: events.length + 1, counts, status: 'success', output};
    if (fault === 'summary-run') data.run_id = 'other';
    if (fault === 'summary-seq') data.seq--;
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
