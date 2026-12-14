// Checks and uploads the private drops bank, and reads back her would-you-rather picks (see README, "Daily drops").
// Run from the worker folder:
//   node tools/drops.mjs validate <file>         checks the file exactly as the Worker will (bank.js)
//   node tools/drops.mjs upload <file> [--yes]   checks it, then saves it to KV as "drops:bank" with wrangler
//   node tools/drops.mjs answers <out-file>      reads every saved "answer:<date>" from KV with wrangler and writes
//                                                them to <out-file> as Markdown, newest first
// Keep the bank file and the answers file OUTSIDE this repository (it is public): the drops, and the odds, are meant to
// be surprises.
import { readFile, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline/promises';
import { relative, resolve, isAbsolute } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DROP_TYPES, MAX_ERRORS, parseBank } from '../bank.js';

export const WORKER_DIR = fileURLToPath(new URL('..', import.meta.url));
export const BANK_KEY = 'drops:bank';

// The wrangler command that uploads the file (run in the worker folder, so it finds wrangler.toml and the SUBS binding).
export function uploadCommand(file) {
  return { command: 'npx', args: ['wrangler', 'kv', 'key', 'put', '--binding', 'SUBS', BANK_KEY, '--path', resolve(file), '--remote'], cwd: WORKER_DIR };
}

// A one-line summary that names how many of each kind there are, never what they say.
export function summary(bank) {
  const counts = DROP_TYPES.map(type => [type, bank.drops.filter(d => d.type === type).length]).filter(([, n]) => n > 0);
  const cap = bank.rareCapDays ? `, at most ${bank.rareCapDays} days between rares` : '';
  return `${bank.drops.length} drops (${counts.map(([type, n]) => `${type} ${n}`).join(', ')}), ${bank.rares.length} rares, about 1 in ${bank.rareOdds} days rare${cap}`;
}

const quote = arg => (/^[\w@%+=:,./\\-]+$/.test(arg) ? arg : `"${arg.replace(/"/g, '\\"')}"`);

// Runs the command, showing wrangler's own output. On Windows npx is a .cmd file, which Node only starts through a shell.
// A command with capture: true keeps its output instead and gives back { status, stdout } (wrangler's messages still show).
function runCommand({ command, args, cwd, capture = false }) {
  const options = capture ? { cwd, stdio: ['ignore', 'pipe', 'inherit'], encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 } : { cwd, stdio: 'inherit' };
  const result = process.platform === 'win32'
    ? spawnSync([command, ...args].map(quote).join(' '), { ...options, shell: true })
    : spawnSync(command, args, options);
  if (result.error) throw result.error;
  const status = result.status ?? 1;
  return capture ? { status, stdout: result.stdout ?? '' } : status;
}

// ---------- her would-you-rather picks ----------
// The Worker saves each one as "answer:<date>" (worker/index.js, POST /drops/answer). Only this, with your wrangler
// login, reads them back: the Worker never serves them.
export const ANSWER_PREFIX = 'answer:';
const ANSWER_KEY = /^answer:\d{4}-\d{2}-\d{2}$/;
export const REPO_DIR = resolve(WORKER_DIR, '..');

export function listAnswersCommand() {
  return { command: 'npx', args: ['wrangler', 'kv', 'key', 'list', '--binding', 'SUBS', '--prefix', ANSWER_PREFIX, '--remote'], cwd: WORKER_DIR, capture: true };
}
export function getAnswerCommand(key) {
  return { command: 'npx', args: ['wrangler', 'kv', 'key', 'get', '--binding', 'SUBS', key, '--remote'], cwd: WORKER_DIR, capture: true };
}

// The JSON in wrangler's output (it can print a line or two of its own around it), or undefined.
function jsonIn(text, open, close) {
  const from = text.indexOf(open);
  const to = text.lastIndexOf(close);
  if (from < 0 || to < from) return undefined;
  try {
    return JSON.parse(text.slice(from, to + 1));
  } catch {
    return undefined;
  }
}

const oneLine = value => String(value).replace(/\s+/g, ' ').trim();
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
// "Tuesday 12 January 2027", for a 'YYYY-MM-DD'.
const longDate = date => {
  const d = new Date(`${date}T12:00:00Z`);
  return `${WEEKDAYS[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
};
// "12 January, 09:30" in UK time, for an ISO time (or null if it isn't one).
const ukClock = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', year: 'numeric', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const ukWhen = iso => {
  const at = new Date(iso);
  if (typeof iso !== 'string' || Number.isNaN(at.getTime())) return null;
  const part = Object.fromEntries(ukClock.formatToParts(at).map(p => [p.type, p.value]));
  return `${Number(part.day)} ${MONTHS[Number(part.month) - 1]}, ${part.hour}:${part.minute}`;
};

// The answers as Markdown, newest first.
export function answersMarkdown(answers) {
  const sorted = [...answers].sort((x, y) => (x.date < y.date ? 1 : x.date > y.date ? -1 : 0));
  const lines = ['# Would you rather: her picks', '', sorted.length ? `${sorted.length} ${sorted.length === 1 ? 'pick' : 'picks'}, newest first.` : 'No picks saved yet.'];
  for (const answer of sorted) {
    const when = ukWhen(answer.at);
    lines.push('', `## ${longDate(answer.date)}`, '');
    for (const letter of ['a', 'b']) {
      const picked = answer.choice === letter;
      lines.push(`- ${letter.toUpperCase()}: ${picked ? `**${oneLine(answer[letter])}** ← her pick` : oneLine(answer[letter])}`);
    }
    if (when) lines.push('', `Picked ${when} (UK time).`);
  }
  return `${lines.join('\n')}\n`;
}

const isAnswer = v => v !== null && typeof v === 'object' && typeof v.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v.date) &&
  (v.choice === 'a' || v.choice === 'b') && typeof v.a === 'string' && typeof v.b === 'string';

async function answers(outFile, { run, log, error }) {
  const out = resolve(outFile);
  const inRepo = relative(REPO_DIR, out);
  if (!inRepo.startsWith('..') && !isAbsolute(inRepo)) {
    error(`✗ ${out} is inside this (public) repository. Write the answers somewhere outside it.`);
    return 1;
  }
  const list = run(listAnswersCommand());
  if (list.status !== 0) {
    error(`✗ wrangler stopped with code ${list.status} listing the answers (its message is above).`);
    return list.status || 1;
  }
  const keys = jsonIn(list.stdout, '[', ']');
  if (!Array.isArray(keys)) {
    error('✗ Couldn\'t read the list of answers from wrangler\'s output.');
    return 1;
  }
  const names = keys.map(k => k?.name).filter(name => typeof name === 'string' && ANSWER_KEY.test(name));
  const found = [];
  let skipped = 0;
  for (const name of names) {
    const got = run(getAnswerCommand(name));
    if (got.status !== 0) {
      error(`✗ wrangler stopped with code ${got.status} reading ${name} (its message is above). Nothing written.`);
      return got.status || 1;
    }
    const answer = jsonIn(got.stdout, '{', '}');
    if (isAnswer(answer)) found.push(answer);
    else { skipped++; error(`  - ${name} isn't a readable answer; left out.`); }
  }
  try {
    await writeFile(out, answersMarkdown(found), 'utf8');
  } catch (e) {
    error(`✗ Can't write ${out}: ${e.message}`);
    return 1;
  }
  log(`✓ ${found.length} ${found.length === 1 ? 'pick' : 'picks'} written to ${out}${skipped ? ` (${skipped} left out)` : ''}.`);
  return 0;
}

async function askYesNo(question) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return /^y(es)?$/i.test((await rl.question(question)).trim());
  } finally {
    rl.close();
  }
}

const USAGE = 'Usage: node tools/drops.mjs validate <file>\n       node tools/drops.mjs upload <file> [--yes]\n       node tools/drops.mjs answers <out-file>';

// Returns the exit code. run, ask and log can be swapped out by the tests, which never run wrangler.
export async function main(argv, { run = runCommand, ask = askYesNo, log = console.log, error = console.error } = {}) {
  const yes = argv.includes('--yes');
  const [action, file, ...rest] = argv.filter(a => a !== '--yes');
  if (!['validate', 'upload', 'answers'].includes(action) || !file || rest.length || (action === 'answers' && yes)) {
    error(USAGE);
    return 2;
  }
  if (action === 'answers') return answers(file, { run, log, error });
  let text;
  try {
    text = await readFile(file, 'utf8');
  } catch (e) {
    error(`Can't read ${file}: ${e.message}`);
    return 1;
  }
  const { bank, errors } = parseBank(text);
  if (errors.length) {
    error(`✗ ${file} has ${errors.length === MAX_ERRORS ? `at least ${MAX_ERRORS}` : errors.length} problem(s):`);
    for (const e of errors) error(`  - ${e}`);
    return 1;
  }
  log(`✓ ${file}: ${summary(bank)}.`);
  if (action === 'validate') return 0;

  const command = uploadCommand(file);
  log(`\nThis will replace the drops bank in the Worker's KV ("${BANK_KEY}") with this file, by running (in ${command.cwd}):`);
  log(`  ${[command.command, ...command.args].map(quote).join(' ')}`);
  log('Days that already have a drop keep it; the next new day picks from this bank.');
  if (!yes && !(await ask('Upload it now? (y/N) '))) {
    log('Nothing uploaded.');
    return 1;
  }
  const status = run(command);
  if (status === 0) log('✓ Uploaded. The next new day will pick from it.');
  else error(`✗ wrangler stopped with code ${status} (its message is above).`);
  return status;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = await main(process.argv.slice(2));
}
