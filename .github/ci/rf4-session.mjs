import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import schema from '../../schemas/page.schema.json' with { type: 'json' };

const codes = new Set(schema.properties.error.anyOf.find(v => v.properties?.code).properties.code.enum);
const phases = ['save', 'reuse', 'reopen'];

export function checkSessionEvidence(sessions, prior, active) {
  const expected = phases.map(phase => ({
    phase, runtime: phase === 'save' ? prior : active, requests: 1, records: 1,
    cookieSent: phase !== 'save', cookieStored: true,
  }));
  // A diff of a malformed report could expose session data.
  assert.ok(isDeepStrictEqual(sessions, expected), 'Invalid RF4 session evidence');
}

export async function checkSessions({ old, current, prior, active, site, source, data }) {
  const options = { data_dir: data, source: source({ session_ref: 'legacy-session' }) };
  const file = join(data, 'sessions', 'fixture', 'impit', 'legacy-session', 'state.json');
  const sessions = [];
  for (const phase of phases) {
    const saving = phase === 'save';
    const path = saving ? '/set-session' : '/read-http-session';
    const request = { schema_version: '4', source_id: 'fixture', seed_urls: [site.base + path] };
    const offset = site.hits.length;
    const hits = () => site.hits.slice(offset).filter(h => h.url === path);
    const events = [];
    let stage = 'collection';
    try {
      for await (const event of (saving ? old : current).collect(request, options)) events.push(event);
      const end = events.at(-1);
      const runtime = events[0].data.adapter_version;
      assert.ok(events[0].type === 'run_started' && runtime === (saving ? prior : active));
      assert.ok(end.type === 'run_finished' && end.data.status === 'success');
      const pages = events.filter(e => e.type === 'page_result');
      assert.ok(pages.length === 1 && pages[0].data.page_status === 'success' && !pages[0].data.error);

      stage = 'record';
      const records = events.filter(e => e.type === 'record_committed');
      assert.ok(records.length === 1 && end.data.counts.records === 1);
      assert.ok(records[0].data.payload.title === (saving ? 'Saved' : 'cookie:yes'));

      stage = 'request';
      const requests = hits();
      assert.ok(requests.length === 1);
      const cookieSent = (requests[0].headers.cookie ?? '').split(';').some(v => v.trim() === 'fixture_session=private-fixture');
      assert.ok(cookieSent === !saving);

      stage = 'storage';
      const { state } = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(await readFile(file)));
      const jar = state?.cookies?.cookies;
      const cookieStored = Array.isArray(jar) && jar.some(c => c.key === 'fixture_session' && c.value === 'private-fixture');
      assert.ok(cookieStored);
      sessions.push({ phase, runtime, requests: requests.length, records: records.length, cookieSent, cookieStored });
    } catch (error) {
      // Never forward exception text, headers, page bodies or stored bytes to CI.
      const code = [error?.code, ...events.map(e => e.data?.error?.code),
        ...Object.keys(events.at(-1)?.data?.errors ?? {})].find(c => codes.has(c));
      throw new Error(`RF4 session ${phase} ${stage} ${code ?? 'UNCLASSIFIED'} requests=${hits().length}`);
    }
  }
  checkSessionEvidence(sessions, prior, active);
  return sessions;
}
