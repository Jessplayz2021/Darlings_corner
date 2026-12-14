// tools/drops.mjs: validate, upload and answers. wrangler is never run here: the runner is always a fake.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WORKER_DIR, answersMarkdown, listAnswersCommand, main, uploadCommand } from '../tools/drops.mjs';

const SAMPLE = fileURLToPath(new URL('./sample-bank.json', import.meta.url));

function fakes(answer = false) {
  const out = { logs: [], errors: [], runs: [], asked: 0 };
  out.io = {
    log: line => out.logs.push(line),
    error: line => out.errors.push(line),
    ask: async () => { out.asked++; return answer; },
    run: command => { out.runs.push(command); return 0; }
  };
  return out;
}

test('validate: the sample bank passes with a summary that counts, never quotes', async () => {
  const f = fakes();
  assert.equal(await main(['validate', SAMPLE], f.io), 0);
  assert.match(f.logs[0], /9 drops .*2 rares/);
  assert.doesNotMatch(f.logs.join('\n'), /Sample note|APPLE|voucher/);
  assert.deepEqual(f.runs, []);
});

test('validate: a broken bank, a missing file and bad usage fail', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'drops-tool-'));
  try {
    const bad = join(dir, 'bad.json');
    await writeFile(bad, JSON.stringify({ version: 1, rareOdds: 5, drops: [{ id: 'x', type: 'poem', title: 'Sample' }], rares: [] }));
    const f = fakes();
    assert.equal(await main(['validate', bad], f.io), 1);
    assert.match(f.errors.join('\n'), /type must be one of/);
    assert.equal(await main(['validate', join(dir, 'missing.json')], f.io), 1);
    assert.equal(await main(['upload', bad, '--yes'], f.io), 1);
    assert.deepEqual(f.runs, [], 'a broken bank is never uploaded');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  for (const argv of [[], ['validate'], ['delete', SAMPLE], ['validate', SAMPLE, 'extra']]) assert.equal(await main(argv, fakes().io), 2, argv.join(' '));
});

test('upload: shows the wrangler command, asks first, and does nothing unless the answer is yes', async () => {
  const no = fakes(false);
  assert.equal(await main(['upload', SAMPLE], no.io), 1);
  assert.equal(no.asked, 1);
  assert.deepEqual(no.runs, []);
  assert.match(no.logs.join('\n'), /npx wrangler kv key put --binding SUBS drops:bank --path .* --remote/);
  assert.match(no.logs.join('\n'), /Nothing uploaded/);

  const yes = fakes(true);
  assert.equal(await main(['upload', SAMPLE], yes.io), 0);
  assert.deepEqual(yes.runs, [uploadCommand(SAMPLE)]);
});

test('upload --yes skips the question; the command runs in the worker folder with the full path', async () => {
  const f = fakes(false);
  assert.equal(await main(['upload', SAMPLE, '--yes'], f.io), 0);
  assert.equal(f.asked, 0);
  assert.deepEqual(f.runs, [{
    command: 'npx',
    args: ['wrangler', 'kv', 'key', 'put', '--binding', 'SUBS', 'drops:bank', '--path', resolve(SAMPLE), '--remote'],
    cwd: WORKER_DIR
  }]);
  assert.equal(resolve(WORKER_DIR), resolve(fileURLToPath(new URL('..', import.meta.url))));
});

// ---------- answers ----------

const answer = (date, choice, at = `${date}T09:30:00Z`) => ({ date, id: 'sample-wyr-1', choice, a: 'Sample option A', b: 'Sample option B', picked: choice === 'a' ? 'Sample option A' : 'Sample option B', at });

// A fake wrangler: "kv key list" gives the keys (after a banner line, as wrangler sometimes prints), "kv key get" the value.
function fakeKv(values, { listStatus = 0, getStatus = () => 0, extraKeys = [] } = {}) {
  const out = { logs: [], errors: [], runs: [] };
  out.io = {
    log: line => out.logs.push(line),
    error: line => out.errors.push(line),
    ask: async () => { throw new Error('answers never asks'); },
    run: command => {
      out.runs.push(command);
      assert.equal(command.capture, true, 'answers reads wrangler\'s output');
      const [, , verb] = command.args;
      if (command.args[3] === 'list') return { status: listStatus, stdout: `⛅️ wrangler 9.9.9\n${JSON.stringify([...Object.keys(values), ...extraKeys].map(name => ({ name })))}\n` };
      assert.equal(verb, 'key');
      const key = command.args[6];
      return { status: getStatus(key), stdout: typeof values[key] === 'string' ? values[key] : JSON.stringify(values[key]) };
    }
  };
  return out;
}

test('answers: reads every answer with wrangler and writes them newest first, with a count', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'drops-answers-'));
  try {
    const file = join(dir, 'picks.md');
    const f = fakeKv({
      'answer:2027-01-03': answer('2027-01-03', 'a'),
      'answer:2027-01-12': answer('2027-01-12', 'b'),
      'answer:2026-12-25': answer('2026-12-25', 'b')
    });
    assert.equal(await main(['answers', file], f.io), 0);
    assert.deepEqual(f.runs[0], listAnswersCommand());
    assert.deepEqual(f.runs[0], {
      command: 'npx', args: ['wrangler', 'kv', 'key', 'list', '--binding', 'SUBS', '--prefix', 'answer:', '--remote'], cwd: WORKER_DIR, capture: true
    });
    assert.deepEqual(f.runs.slice(1).map(r => r.args), ['answer:2027-01-03', 'answer:2027-01-12', 'answer:2026-12-25']
      .map(key => ['wrangler', 'kv', 'key', 'get', '--binding', 'SUBS', key, '--remote']));
    assert.match(f.logs.join('\n'), /3 picks written to .*picks\.md/);
    const text = await readFile(file, 'utf8');
    const order = ['Tuesday 12 January 2027', 'Sunday 3 January 2027', 'Friday 25 December 2026'].map(day => text.indexOf(day));
    assert.ok(order.every(i => i > 0), text);
    assert.deepEqual(order, [...order].sort((x, y) => x - y), 'newest first');
    const jan12 = text.slice(order[0], order[1]);
    assert.match(jan12, /- A: Sample option A\n- B: \*\*Sample option B\*\* ← her pick/);
    assert.match(text.slice(order[1], order[2]), /- A: \*\*Sample option A\*\* ← her pick\n- B: Sample option B/);
    assert.match(text, /^# Would you rather: her picks\n\n3 picks, newest first\./);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('answers: odd keys are never asked for, unreadable values are left out, and none at all still writes a file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'drops-answers-'));
  try {
    const file = join(dir, 'picks.md');
    const f = fakeKv({ 'answer:2027-01-12': answer('2027-01-12', 'a'), 'answer:2027-01-13': 'not json' }, { extraKeys: ['answer:../../x', 'answer:2027-01-14 && echo', 'drops:bank'] });
    assert.equal(await main(['answers', file], f.io), 0);
    assert.deepEqual(f.runs.slice(1).map(r => r.args[6]), ['answer:2027-01-12', 'answer:2027-01-13']);
    assert.match(f.errors.join('\n'), /answer:2027-01-13 isn't a readable answer/);
    assert.match(f.logs.join('\n'), /1 pick written .*\(1 left out\)/);

    const none = fakeKv({});
    assert.equal(await main(['answers', file], none.io), 0);
    assert.match(await readFile(file, 'utf8'), /No picks saved yet/);
    assert.match(none.logs.join('\n'), /0 picks written/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('answers: if wrangler fails nothing is written; the out-file is required and never inside this repository', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'drops-answers-'));
  try {
    const file = join(dir, 'picks.md');
    const listFails = fakeKv({ 'answer:2027-01-12': answer('2027-01-12', 'a') }, { listStatus: 1 });
    assert.equal(await main(['answers', file], listFails.io), 1);
    const getFails = fakeKv({ 'answer:2027-01-12': answer('2027-01-12', 'a') }, { getStatus: () => 3 });
    assert.equal(await main(['answers', file], getFails.io), 3);
    await assert.rejects(readFile(file, 'utf8'), { code: 'ENOENT' });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  for (const argv of [['answers'], ['answers', 'a.md', 'b.md'], ['answers', 'a.md', '--yes']]) {
    const f = fakeKv({});
    assert.equal(await main(argv, f.io), 2, argv.join(' '));
    assert.deepEqual(f.runs, []);
  }
  for (const inside of [join(WORKER_DIR, 'picks.md'), join(WORKER_DIR, '..', 'picks.md'), join(WORKER_DIR, 'test', 'picks.md')]) {
    const f = fakeKv({});
    assert.equal(await main(['answers', inside], f.io), 1, inside);
    assert.deepEqual(f.runs, [], 'wrangler isn\'t even run');
    assert.match(f.errors.join('\n'), /inside this \(public\) repository/);
  }
});

test('answersMarkdown: one line per option, and line breaks in an option don\'t break the list', () => {
  const text = answersMarkdown([{ ...answer('2027-01-12', 'b'), a: 'Sample\noption A' }]);
  assert.match(text, /- A: Sample option A\n- B: \*\*Sample option B\*\* ← her pick/);
  assert.match(text, /Picked 12 January, 09:30 \(UK time\)\./);
});
