import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { complete, coverage, digest, labels, link, reviewedCoreSha256, trace } from './trace.mjs';
import { candidate, materials } from './candidate.mjs';
import { accepts, evaluate } from './report.mjs';
import { readResult } from './replay.mjs';
import { sha } from './evidence.mjs';
import policy from './pr21.json' with { type: 'json' };
import anchors from './acceptance.json' with { type: 'json' };

function examples() {
  const index = new Map();
  for (const row of Object.values(anchors)) {
    for (const [file, names] of Object.entries(row.tests)) {
      if (!index.has(file)) index.set(file, []);
      for (const name of names) index.get(file).push([name, 'test']);
    }
  }
  return index;
}

test('full core identity retains file, label, count, type and nesting independent of TAP ordinal', () => {
  const sample = (line, type = 'test', file = 'example', n = 2) =>
    digest(new Map([[file, labels(Array(n).fill([line, type]))]]));
  const expected = sample('ok 1 - item');
  assert.equal(sample('ok 325 - item'), expected);
  for (const other of [sample('ok 1 - item ', 'test'), sample('ok 1 - item', 'test', 'other'),
    sample('ok 1 - item', 'suite'), sample('    ok 1 - item'), sample('ok 1 - item', 'test', 'example', 1)])
    assert.notEqual(other, expected);
  assert.throws(() => trace(examples()), /per-file test names/);
});

test('G12 rejects disconnected requirements, shifted tests and missing implementation', () => {
  const index = examples();
  const { functions, acceptance } = link(index);
  assert.equal(Object.keys(functions).length, 20);
  assert.equal(Object.keys(acceptance).length, 30);
  for (const [from, to] of [['| F01 |', '| F02 |'], ['| A07 | F05,F06 |', '| A07 | F06 |'],
    ['A01、A02、A26、A28', 'A01、A02、A26'], ['../src/index.ts', '../src/no-such-file.ts']]) {
    assert.throws(() => link(index, file => readFileSync(file, 'utf8').replace(from, to)));
  }
  index.get('tests/cli.test.mjs').forEach(row => { row[0] += '-changed'; });
  assert.throws(() => link(index), /A01 missing test/);
});

test('G12 leaves unexecuted and private requirements open and propagates failed evidence', () => {
  const proof = { coreSha256: reviewedCoreSha256, ...link(examples()) };
  const checks = [...new Set(Object.values(anchors).flatMap(a => a.checks))].filter(id => !id.startsWith('A') && id !== 'archives')
    .map(id => ({ id, status: 'PASS' }));
  const release = [{ id: 'A07 private', status: 'BLOCKED' }, { id: 'A29 long', status: 'NOT_RUN' },
    { id: 'Consumer dependencies matched reviewed archives', status: 'PASS' }];
  const result = coverage(proof, checks, release);
  assert.equal(result.acceptance.A07, 'BLOCKED');
  assert.equal(result.functions.F05, 'BLOCKED');
  assert.equal(result.acceptance.A29, 'NOT_RUN');
  assert.equal(result.functions.F17, 'NOT_RUN');
  assert.equal(result.functions.F01, 'PASS');
  assert.equal(result.acceptance.A30, 'PASS');
  release[2].status = 'BLOCKED';
  assert.equal(coverage(proof, checks, release).acceptance.A30, 'BLOCKED');
  assert.throws(() => coverage(proof, checks.slice(1), release));
  assert.throws(() => coverage(proof, checks, [release[1], ...release]));
  checks.find(c => c.id === 'browsers').status = 'FAIL';
  assert.equal(coverage(proof, checks, release).functions.F05, 'FAIL');
  checks.find(c => c.id === 'network').status = 'FAIL';
  assert.equal(coverage(proof, checks, release).acceptance.A28, 'FAIL');
  checks.find(c => c.id === 'network').status = 'NOT_RUN';
  assert.equal(coverage(proof, checks, release).acceptance.A28, 'NOT_RUN');
});

test('G12 binds full matrix IDs, criteria and implementation labels to the formal tables', () => {
  const index = examples();
  const matrix = 'docs/v01-matrix.md', spec = 'docs/requirements-v0.1.md';
  function edit(file, from, to) {
    const original = readFileSync(file, 'utf8');
    const changed = original.replace(from, to);
    assert.notEqual(changed, original);
    return () => link(index, path => path === file ? changed : readFileSync(path, 'utf8'));
  }
  for (const file of [matrix, spec]) {
    for (const [from, to] of [
      ['至少 200 个', '至少 2 个'], ['| A07 |', '| A07 disabled |'],
      ['| A30 |', '|A30| F20 | extra | - | - |\n| A30 |'],
      ['| A01 |', '  |  A01 | F01 | extra |\n| A01 |'],
      ['| A29 |', '| A29 | F12,F13,F17 | extra |'],
    ]) assert.throws(edit(file, from, to), file + ' ' + from);
    for (const id of ['F01', 'A01']) {
      const block = readFileSync(file, 'utf8').match(/(?:^\|[^\n]+\n)+/gm).find(body => body.includes('\n| ' + id + ' '));
      // A bare CR splits the row in the rendered document, even when
      // trimming each cell of a single LF-delimited line would hide it.
      assert.throws(edit(file, block, block.replace(' | ', '\r| ')), /header/i);
      assert.throws(edit(file, block, block.replace('\n| ' + id, '\n|\r' + id)));
      for (const hidden of [block.replace(/^\|/gm, '    |'), block.replace(/^\|/gm, '\t|'),
        ...['    ', '\t', '\u00a0'].map(indent => block.replace('\n| ---', '\n' + indent + '| ---')),
        ...['\u00a0', '\u3000', '\ufeff'].map(space => block.replace('| ---', '|' + space + '---')),
        '<details>\n<summary>示例</summary>\n' + block + '\n</details>\n',
        '  <DIV class="sample">\n' + block + '\n</DIV>\n',
        ...['<article>示例', '<table>', '</aside>', '<span class="note">', '<x-card hidden>',
          '<?doc', '<![CDATA[', '<!DOCTYPE'].map(tag => tag + '\n' + block),
        '<!--\n' + block + '-->\n', '<pre>\n' + block + '</pre>\n',
        '```md\n' + block + '```\n', '~~~~\n~~~\n' + block + '~~~~\n']) {
        assert.throws(edit(file, block, hidden), /matrix header/, file + ' ' + id);
      }
      const visible = (file === matrix ? '<!-- comment -->\n\n~~~md\n<!--\n~~~~\n\n' : '') + block.replace(/^\|/gm, '   |');
      assert.deepEqual(edit(file, block, visible)().acceptance, link(index).acceptance);
      // A row with no pipes still extends the table with empty trailing cells.
      for (const extra of ['A31 多出的行', '  重复记录', '  | A31 |']) {
        assert.throws(edit(file, block, block + extra + '\n'), /Extra matrix row/);
      }
      if (file === matrix) {
        const nested = '<details>\n<summary>表格</summary>\n\n' + block.replace('| ---', '|\t---') + '\n</details>\n';
        assert.deepEqual(edit(file, block, nested)().acceptance, link(index).acceptance);
        for (const text of ['<span>参考</span>', '说明\n<span>', '<article-demo>说明', '<![CDATA[说明]]>']) {
          assert.deepEqual(edit(file, block, text + '\n' + block)().acceptance, link(index).acceptance);
        }
        const example = '| ' + id + ' | 示例 |';
        for (const after of ['## 说明', '> 注意', '- 提示', '\n    ' + example, '\n\t' + example,
          '\n' + '```md\n' + example + '\n```']) {
          const changed = (block + after + '\n').replaceAll('\n', '\r\n');
          assert.deepEqual(edit(file, block, changed)().acceptance, link(index).acceptance);
        }
      }
    }
  }
  assert.throws(edit(matrix, '../src/index.ts', '../src/core/collect.ts'));
  assert.throws(edit(matrix, '[index](../src/index.ts)', '[foreign](../src/index.ts)'));
  assert.throws(edit('src/index.ts', /^[\s\S]+$/, '  '));
  assert.deepEqual(edit(matrix, '| A01 |', '|A01|')().acceptance, link(index).acceptance);
});

test('G12 preserves the referenced criteria and supplementary acceptance requirements outside table cells', () => {
  const index = examples();
  const file = 'docs/requirements-v0.1.md';
  const original = readFileSync(file, 'utf8');
  const check = text => link(index, path => path === file ? text : readFileSync(path, 'utf8'));
  for (const [from, to] of [
    ['每种配置至少三次', '每种配置至少一次'],
    ['有效空结果允许成功', '有效空结果一律失败'],
    ['A29 必须记录硬件', 'A29 可不记录硬件'],
    ['各自完成安装', '任选其一完成安装'],
    ['结果文件哈希', '文件名'],
    ['### 6.4 反反爬验收方法', '### 6.4 同名条款\n\n### 6.4 反反爬验收方法'],
  ]) {
    const changed = original.replace(from, to);
    assert.notEqual(original, changed);
    assert.throws(() => check(changed), /reviewed section/i);
  }
  const padded = original.replace('| A01 |', '|A01|').replaceAll('\n', '\r\n');
  assert.deepEqual(check(padded).acceptance, check(original).acceptance);
  for (const prefix of ['### 6.4', '## 7.', '## 9.', '## 10.', '## 13.', '## 14.']) {
    for (const heading of [prefix.replace(' ', '  ') + ' 重复', prefix.replace(' ', '\t') + '\t重复', prefix]) {
      assert.throws(() => check(original + '\n\n' + heading + '\n'), /duplicate reviewed section/i);
    }
    // A non-breaking space before the hash turns the line into ordinary text.
    assert.deepEqual(check(original + '\n\n\u00a0' + prefix + ' 正文\n').acceptance, check(original).acceptance);
  }
  for (const label of ['对象', 'status']) {
    const table = original.match(/(?:^\|[^\n]+\n)+/gm).find(block => block.startsWith('| ' + label + ' |'));
    assert.deepEqual(check(original.replace(table, table.replace(/^\|/gm, '   |'))).acceptance, check(original).acceptance);
    assert.throws(() => check(original.replace(table, table + '\ufeff')), /reviewed section/i);
    for (const hidden of [table.replace(/^\|/gm, '    |'), table.replace('\n| ---', '\n\t| ---'),
      table.replace('| ---', '|\u3000---'), table.replace('--- |', '---\u00a0|')])
      assert.throws(() => check(original.replace(table, hidden)), /reviewed section/i);
  }
  for (const [start, end] of [['### 6.4 ', '## 7. '], ['## 9. ', '## 10. ']]) {
    for (const [open, close] of [['<!--', '-->'], ['~~~', '~~~']]) {
      const boundary = original.indexOf('\n', original.indexOf(end));
      const hidden = original.slice(0, boundary).replace(start, open + '\n' + start) + '\n' + close + original.slice(boundary);
      assert.throws(() => check(hidden), /reviewed section/i);
    }
  }
});

test('G12 checks column headings and historical regression links independently of current test anchors', () => {
  const index = examples();
  const spec = 'docs/requirements-v0.1.md', matrix = 'docs/v01-matrix.md';
  for (const [file, from, to] of [
    [spec, '编号 | 功能 | 第一版范围', '编号 | 第一版范围 | 功能'],
    [spec, '关联功能 | 验收场景与通过条件', '验收场景与通过条件 | 关联功能'],
    [matrix, '主要实现 | 关联验收', '关联验收 | 主要实现'],
    [matrix, '回归入口 | 已有证据或缺口', '已通过 | 当前结论'],
    [matrix, '../tests/cli.test.mjs', '../tests/export.test.mjs'],
    [matrix, '[结束状态]', '[无关测试]'],
    [matrix, '、[导出回滚](../tests/review-s56-export-rollback.test.mjs)', ''],
    ['tests/review-s56-export-rollback.test.mjs', /^[\s\S]+$/, '  '],
  ]) {
    const original = readFileSync(file, 'utf8');
    const changed = original.replace(from, to);
    assert.notEqual(original, changed);
    assert.throws(() => link(index, path => path === file ? changed : readFileSync(path, 'utf8')),
      /header|regression/i);
  }
});

test('candidate binds version, origin and installed file digests even when the ZIP is unchanged', () => {
  const { name, version } = JSON.parse(readFileSync('package.json'));
  const files = materials.map(path => ({ path, size: readFileSync(path).length }));
  for (const file of ['browsers.lock.json', 'browser-locks/linux-arm64.json', 'browser-locks/win32-x64.json']) {
    const source = readFileSync(file, 'utf8');
    for (const [build, pin] of Object.entries(JSON.parse(source).builds)) {
      const start = source.indexOf('"' + build + '"');
      for (const field of [pin.version, pin.url, pin.files[pin.executable]]) {
        const other = Buffer.from(source.slice(0, start) + source.slice(start).replace(field, '0'.repeat(field.length)));
        assert.equal(other.length, Buffer.byteLength(source));
        assert.notEqual(other.toString(), source);
        assert.throws(() => candidate({ name, version, files }, path => path === file ? other : readFileSync(path)),
          /browser lock/);
      }
    }
  }
});

test('the reviewed A28 and A30 traces retain the checkout and evidence prerequisites', () => {
  const index = examples();
  const { acceptance } = link(index);
  for (const [id, required] of [['A28', ['inputs']], ['A30', ['baseline', 'rules', 'inputs']]]) {
    for (const step of required) {
      assert.ok(acceptance[id].checks.includes(step), id + ' missing ' + step);
      const changed = structuredClone(anchors);
      changed[id].checks = changed[id].checks.filter(key => key !== step);
      assert.throws(() => link(index, file => file === '.github/ci/acceptance.json'
        ? JSON.stringify(changed) : readFileSync(file, 'utf8')), /reviewed mapping/i);
    }
  }
});

test('G12 detects matching edits to both tables and changes to reviewed evidence requirements', () => {
  const index = examples();
  const edited = transform => link(index, file => transform(readFileSync(file, 'utf8'), file));
  assert.throws(() => edited(text => text.replace('至少 200 个 fixture', '至少 2 个 fixture')), /reviewed mapping/i);
  assert.throws(() => edited(text => text.replace('| A07 | F05,F06 |', '| A07 | F06 |')
    .replace(/^(\| F05 .*?)、A07、/m, '$1、')), /reviewed mapping/i);
  assert.throws(() => edited(text => text.replace('[index](../src/index.ts)',
    '[core/collect](../src/core/collect.ts)')), /reviewed mapping/i);
  for (const change of [
    rows => rows.A07.checks.pop(),
    rows => rows.A29.checks.pop(),
    rows => rows.A21.checks.splice(1, 1),
    rows => rows.A30.tests = rows.A03.tests,
  ]) {
    assert.throws(() => edited((text, file) => {
      if (file !== '.github/ci/acceptance.json') return text;
      const rows = JSON.parse(text);
      change(rows);
      return JSON.stringify(rows);
    }), /reviewed mapping/i);
  }
  assert.throws(() => edited((text, file) => file.endsWith('acceptance.json')
    ? text.replace('"A07":', '"A07": {}, "A07":') : text), /duplicate/i);
  assert.throws(() => edited((text, file) => file.endsWith('acceptance.json')
    ? text.replace('"A07": {', '"A07": {"optional": true,') : text), /evidence fields/);
  for (const newline of ['\r\n', '\r']) {
    const cosmetic = edited(text => text.replaceAll('\n', newline));
    assert.deepEqual(cosmetic.acceptance, link(index).acceptance);
  }
});

test('returned trace data cannot change the evidence rules for another verification', () => {
  const index = examples();
  const first = link(index), next = link(index);
  for (const id of Object.keys(anchors)) {
    assert.notEqual(first.acceptance[id].checks, next.acceptance[id].checks);
    assert.notEqual(first.acceptance[id].tests, next.acceptance[id].tests);
  }
  first.acceptance.A07.checks.pop();
  first.acceptance.A29.tests = {};
  assert.deepEqual(link(index), next);
});

test('offline browser review verifies locked members inside the original ZIP', () => {
  execFileSync('python3', ['.github/ci/test-browser-archives.py']);
});

test('candidate binds required package files, source lock and reviewed browser archives', () => {
  const { name, version } = JSON.parse(readFileSync('package.json'));
  const files = materials.map(path => ({ path, size: readFileSync(path).length }));
  const pkg = { name, version, files };
  const evidence = candidate(pkg);
  assert.equal(evidence.browsers.length, 9);
  assert.equal(Object.keys(evidence.hashes).length, materials.length);
  for (const invalid of [{ name: 'other' }, { version: '0' }, { files: files.slice(1) },
    { files: [files[0], ...files] }]) assert.throws(() => candidate({ ...pkg, ...invalid }));
  for (const file of ['browsers.lock.json', 'browser-locks/win32-x64.json', 'browser-locks/linux-arm64.json',
    'docs/evidence/v01-browser-notices.json', 'package-lock.json']) {
    const data = readFileSync(file, 'utf8');
    const changed = file === 'package-lock.json' ? data.replace(/sha512-./, s => s === 'sha512-a' ? 'sha512-b' : 'sha512-a')
      : data.replace(/[0-9a-f]{64}/, s => (s[0] === '1' ? '0' : '1') + s.slice(1));
    assert.ok(changed !== data);
    assert.throws(() => candidate(pkg, path => path === file ? Buffer.from(changed) : readFileSync(path)));
  }
});

test('strict release denies green labels with absent or inconsistent proof', () => {
  const result = { ci: 'PASS', release: 'PASS', requireRelease: true };
  assert.equal(accepts(result, true), false);
  const evidence = link(examples());
  const all = names => Object.fromEntries(Object.keys(names).map(id => [id, 'PASS']));
  const matrix = { functions: all(evidence.functions), acceptance: all(evidence.acceptance) };
  assert.ok(complete(matrix));
  result.checks = evaluate({}, {}).checks.map(({ id }) => ({ id, status: 'PASS', evidence: { candidate: {} } }));
  result.releaseChecks = [{ id: 'G12 review', status: 'PASS' }, { id: 'A07 sample', status: 'BLOCKED' }];
  result.coverage = matrix;
  assert.equal(accepts(result, true), false);
  matrix.acceptance.A07 = 'BLOCKED';
  assert.equal(complete(matrix), false);
  delete matrix.acceptance.A07;
  matrix.acceptance.A31 = 'PASS';
  assert.equal(complete(matrix), false);
  result.releaseChecks[1].status = 'PASS';
  assert.equal(accepts(result, true), false);
});

test('replay binds the external digest, run, attempt, candidate, event and mode', () => {
  const expected = { head: 'a'.repeat(40), run: '17', attempt: '2', event: 'workflow_dispatch' };
  const row = { id: 'core', status: 'PASS' };
  const input = { ...expected, baseline: policy.baseline, rf4: policy.rf4, requireRelease: false,
    ci: 'PASS', checks: [row] };
  const bytes = Buffer.from(JSON.stringify(input));
  const pin = { ...expected, mode: 'ci', digest: sha(bytes) };
  assert.deepEqual(readResult(bytes, pin), input);
  for (const bad of [{ mode: 'strict' }, { mode: 'unexpected' }, { digest: '2'.repeat(64) }])
    assert.throws(() => readResult(bytes, { ...pin, ...bad }));
  for (const bad of [{ head: 'b'.repeat(40) }, { run: '18' }, { attempt: '1' }, { event: 'push' },
    { requireRelease: true }, { extra: true }, { checks: [row, row] }, { ci: 'BLOCKED' }]) {
    const altered = Buffer.from(JSON.stringify({ ...input, ...bad }));
    assert.throws(() => readResult(altered, { ...pin, digest: sha(altered) }));
  }
});
