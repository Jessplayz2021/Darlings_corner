// The daily drops bank: what it may contain, checked strictly. Shared by the Worker (index.js) and the upload tool
// (tools/drops.mjs), so a bank that passes `node tools/drops.mjs validate` is exactly one the Worker will use.
// No content lives in this repository (it is public): the real bank is a private file uploaded to KV as "drops:bank".
// The format, with obviously fake content, is in test/sample-bank.json.

export const BANK_VERSION = 1;
export const MAX_BANK_BYTES = 1024 * 1024; // KV allows 25 MiB; a year of drops is far smaller
export const MAX_DROPS = 2000;
export const MAX_RARES = 500;
export const MAX_ERRORS = 25;

// One entry per field: how long it may be (in characters), whether it may have line breaks, and whether it may be left out.
const text = (max, { optional = false, lines = false } = {}) => ({ kind: 'text', max, optional, lines });
const LINES = { lines: true };

export const DROP_FIELDS = Object.freeze({
  note: { body: text(2000, LINES) },
  openwhen: { when: text(80), body: text(2000, LINES) },
  scratch: { prize: text(120), body: text(1000, { optional: true, lines: true }) },
  word: { answer: { kind: 'word' }, hint: text(200, { optional: true }) },
  riddle: { question: text(400, LINES), answer: text(80), accept: { kind: 'accept', optional: true }, hint: text(200, { optional: true }) },
  memory: { symbols: { kind: 'symbols' } },
  wyr: { a: text(120), b: text(120), replyA: text(400, LINES), replyB: text(400, LINES) },
  quiz: { question: text(300, LINES), options: { kind: 'options' }, correct: { kind: 'index' }, reply: text(400, LINES) },
  song: { song: text(120), artist: text(120), why: text(1000, LINES) }
});
export const DROP_TYPES = Object.freeze(Object.keys(DROP_FIELDS));
export const RARE_FIELDS = Object.freeze({ title: text(80), body: text(600, LINES), fine: text(400, LINES) });

const ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
const CONTROL = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029]/; // anything invisible except a plain line break
const chars = s => [...s].length;
const isPlainObject = v => v !== null && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;

// The forgiving form of a riddle answer: no capitals, accents, spaces or punctuation, and no leading "the", "a" or "an".
// drops.js on the site does the same when checking a guess.
export function looseAnswer(value) {
  return String(value).normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().trim()
    .replace(/^(the|an|a)\s+/, '').replace(/[^\p{L}\p{N}]/gu, '');
}

// Checks one text field. Returns the cleaned string, or undefined after noting an error.
function cleanText(value, spec, where, errors) {
  if (typeof value !== 'string') return void errors.push(`${where} must be text`);
  const clean = value.replace(/\r\n?/g, '\n').trim();
  if (!clean) return void errors.push(`${where} is empty`);
  if (CONTROL.test(clean)) return void errors.push(`${where} has a hidden control character`);
  if (!spec.lines && clean.includes('\n')) return void errors.push(`${where} must be one line`);
  if (chars(clean) > spec.max) return void errors.push(`${where} is longer than ${spec.max} characters`);
  return clean;
}

function cleanField(value, spec, where, errors, item) {
  switch (spec.kind) {
    case 'text':
      return cleanText(value, spec, where, errors);
    case 'word': {
      if (typeof value !== 'string' || !/^[A-Za-z]{5}$/.test(value.trim())) return void errors.push(`${where} must be exactly 5 letters A-Z`);
      return value.trim().toUpperCase();
    }
    case 'accept': {
      if (!Array.isArray(value) || value.length > 10) return void errors.push(`${where} must be a list of up to 10 answers`);
      const out = value.map((v, i) => cleanText(v, text(80), `${where}[${i}]`, errors));
      if (out.some(v => v !== undefined && !looseAnswer(v))) return void errors.push(`${where} needs letters or numbers in each answer`);
      return out;
    }
    case 'symbols': {
      if (!Array.isArray(value) || value.length < 6 || value.length > 8) return void errors.push(`${where} must be a list of 6 to 8 symbols`);
      const out = value.map((v, i) => (typeof v === 'string' && v.trim() === v && v && !/\s/.test(v) && chars(v) <= 12 && !CONTROL.test(v)
        ? v : void errors.push(`${where}[${i}] must be one emoji or a short symbol`)));
      if (new Set(out).size !== out.length) return void errors.push(`${where} has the same symbol twice`);
      return out;
    }
    case 'options': {
      if (!Array.isArray(value) || value.length < 2 || value.length > 4) return void errors.push(`${where} must be a list of 2 to 4 options`);
      return value.map((v, i) => cleanText(v, text(120), `${where}[${i}]`, errors));
    }
    case 'index': {
      const count = Array.isArray(item.options) ? item.options.length : 0;
      if (!Number.isInteger(value) || value < 0 || value >= count) return void errors.push(`${where} must be the number of the right option, counting from 0`);
      return value;
    }
    default:
      throw new Error(`unknown field kind ${spec.kind}`);
  }
}

// Checks one drop or rare against its fields: id, title and the fields for its type, nothing else.
function cleanItem(item, fields, where, errors, ids, extraKeys = []) {
  if (!isPlainObject(item)) return void errors.push(`${where} must be an object`);
  const id = typeof item.id === 'string' && ID.test(item.id) ? item.id : undefined;
  if (!id) errors.push(`${where}: id must be lowercase letters, numbers and dashes (up to 40)`);
  else if (ids.has(id)) errors.push(`${where}: id "${id}" is used twice`);
  else ids.add(id);
  const label = id ? `${where} (${id})` : where;
  for (const key of Object.keys(item)) {
    if (key !== 'id' && key !== 'title' && !extraKeys.includes(key) && !Object.hasOwn(fields, key)) errors.push(`${label}: unknown field "${key}"`);
  }
  const out = { id, title: cleanText(item.title, text(80), `${label}.title`, errors) };
  for (const key of extraKeys) out[key] = item[key];
  for (const [key, spec] of Object.entries(fields)) {
    if (item[key] === undefined && spec.optional) continue;
    if (item[key] === undefined) { errors.push(`${label}: missing "${key}"`); continue; }
    out[key] = cleanField(item[key], spec, `${label}.${key}`, errors, item);
  }
  return out;
}

// Checks a parsed bank. Returns { bank, errors }: a clean copy when errors is empty, otherwise the first few problems.
// Error messages name ids and fields, never the content itself.
export function checkBank(value) {
  const errors = [];
  if (!isPlainObject(value)) return { bank: null, errors: ['the bank must be a JSON object'] };
  for (const key of Object.keys(value)) {
    if (!['version', 'rareOdds', 'rareCapDays', 'drops', 'rares'].includes(key)) errors.push(`unknown top-level field "${key}"`);
  }
  if (value.version !== BANK_VERSION) errors.push(`version must be ${BANK_VERSION}`);
  if (!Number.isInteger(value.rareOdds) || value.rareOdds < 2 || value.rareOdds > 1_000_000) {
    errors.push('rareOdds must be a whole number from 2 to 1000000 (a rare day is about 1 in rareOdds)');
  }
  if (value.rareCapDays !== undefined && (!Number.isInteger(value.rareCapDays) || value.rareCapDays < 2 || value.rareCapDays > 100_000)) {
    errors.push('rareCapDays, if given, must be a whole number from 2 to 100000 (the longest wait for a rare, in days)');
  }
  const ids = new Set();
  const drops = [];
  if (!Array.isArray(value.drops) || value.drops.length < 1 || value.drops.length > MAX_DROPS) {
    errors.push(`drops must be a list of 1 to ${MAX_DROPS} drops`);
  } else {
    value.drops.forEach((drop, i) => {
      const where = `drops[${i}]`;
      const type = isPlainObject(drop) ? drop.type : undefined;
      if (isPlainObject(drop) && !DROP_TYPES.includes(type)) {
        errors.push(`${where}: type must be one of ${DROP_TYPES.join(', ')}`);
        return;
      }
      const clean = cleanItem(drop, DROP_FIELDS[type] ?? {}, where, errors, ids, ['type']);
      if (clean) drops.push(clean);
    });
  }
  const rares = [];
  if (!Array.isArray(value.rares) || value.rares.length > MAX_RARES) {
    errors.push(`rares must be a list of up to ${MAX_RARES} (it may be empty)`);
  } else {
    value.rares.forEach((rare, i) => {
      const clean = cleanItem(rare, RARE_FIELDS, `rares[${i}]`, errors, ids);
      if (clean) rares.push(clean);
    });
  }
  if (errors.length) return { bank: null, errors: errors.slice(0, MAX_ERRORS) };
  const bank = { version: BANK_VERSION, rareOdds: value.rareOdds, drops, rares };
  if (value.rareCapDays !== undefined) bank.rareCapDays = value.rareCapDays;
  return { bank, errors };
}

// Parses and checks the bank's JSON text, as stored in KV or read from the private file.
export function parseBank(textValue) {
  if (typeof textValue !== 'string') return { bank: null, errors: ['the bank must be JSON text'] };
  if (new TextEncoder().encode(textValue).length > MAX_BANK_BYTES) return { bank: null, errors: [`the bank is bigger than ${MAX_BANK_BYTES} bytes`] };
  let parsed;
  try {
    parsed = JSON.parse(textValue.replace(/^﻿/, '')); // a byte-order mark from Notepad is fine
  } catch (error) {
    // Only where it went wrong: the parser's own message quotes the text, and the bank is meant to stay private.
    const where = /at position \d+( \(line \d+ column \d+\))?/.exec(error.message);
    return { bank: null, errors: [`not valid JSON${where ? `, ${where[0]}` : ''}`] };
  }
  return checkBank(parsed);
}
