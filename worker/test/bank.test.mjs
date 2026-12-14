// The drops bank checks (bank.js), shared by the Worker and tools/drops.mjs. Only the obviously fake sample bank is used.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { DROP_TYPES, MAX_BANK_BYTES, MAX_ERRORS, checkBank, looseAnswer, parseBank } from '../bank.js';

const sampleText = await readFile(new URL('./sample-bank.json', import.meta.url), 'utf8');
const sample = () => JSON.parse(sampleText);
const byType = (bank, type) => bank.drops.find(d => d.type === type);

// The sample bank with one change made by edit(bank); returns the errors.
function errorsAfter(edit) {
  const bank = sample();
  edit(bank);
  return checkBank(bank).errors;
}

test('the sample bank passes, with one of every type and nothing changed', () => {
  const { bank, errors } = parseBank(sampleText);
  assert.deepEqual(errors, []);
  assert.deepEqual(bank.drops.map(d => d.type), DROP_TYPES);
  assert.deepEqual(bank, sample(), 'a clean bank comes back as it went in');
  assert.equal(bank.rares.length, 2);
});

test('rareCapDays is optional, and rares may be empty', () => {
  const bank = sample();
  delete bank.rareCapDays;
  bank.rares = [];
  const result = checkBank(bank);
  assert.deepEqual(result.errors, []);
  assert.equal('rareCapDays' in result.bank, false);
});

test('small tidy-ups: Windows line breaks, spaces at the ends, a lowercase word and a byte-order mark', () => {
  const bank = sample();
  byType(bank, 'note').body = '  Line one\r\nLine two  ';
  byType(bank, 'word').answer = 'apple';
  const { bank: clean, errors } = parseBank('﻿' + JSON.stringify(bank));
  assert.deepEqual(errors, []);
  assert.equal(byType(clean, 'note').body, 'Line one\nLine two');
  assert.equal(byType(clean, 'word').answer, 'APPLE');
});

test('refuses broken JSON, the wrong shape and anything too big', () => {
  for (const text of ['', 'not json', '[]', 'null', '"text"', '{"version":1']) assert.ok(parseBank(text).errors.length, text);
  assert.ok(parseBank(undefined).errors.length);
  assert.match(parseBank(' '.repeat(MAX_BANK_BYTES + 1)).errors[0], /bigger/);
});

const BAD = {
  'an unknown top-level field': b => { b.odds = 3; },
  'version 2': b => { b.version = 2; },
  'no version': b => { delete b.version; },
  'rareOdds missing': b => { delete b.rareOdds; },
  'rareOdds 0': b => { b.rareOdds = 0; },
  'rareOdds 1 (every day)': b => { b.rareOdds = 1; },
  'rareOdds a fraction': b => { b.rareOdds = 2.5; },
  'rareOdds as text': b => { b.rareOdds = '5'; },
  'rareCapDays 1': b => { b.rareCapDays = 1; },
  'rareCapDays a fraction': b => { b.rareCapDays = 9.5; },
  'rareCapDays as text': b => { b.rareCapDays = '10'; },
  'rareCapDays null': b => { b.rareCapDays = null; },
  'no drops': b => { b.drops = []; },
  'drops not a list': b => { b.drops = {}; },
  'rares missing': b => { delete b.rares; },
  'a drop that is not an object': b => { b.drops.push('Sample'); },
  'an unknown type': b => { b.drops[0].type = 'poem'; },
  'no type': b => { delete b.drops[0].type; },
  'an unknown field on a drop': b => { b.drops[0].secret = 'x'; },
  'a field from another type': b => { byType(b, 'note').answer = 'APPLE'; },
  'a missing required field': b => { delete byType(b, 'quiz').reply; },
  'no title': b => { delete b.drops[0].title; },
  'an empty title': b => { b.drops[0].title = '   '; },
  'a title that is too long': b => { b.drops[0].title = 'x'.repeat(81); },
  'a title with a line break': b => { b.drops[0].title = 'Sample\ntitle'; },
  'a body that is too long': b => { byType(b, 'note').body = 'x'.repeat(2001); },
  'a hidden control character': b => { byType(b, 'note').body = 'Sample\u0007'; },
  'a number where text belongs': b => { byType(b, 'song').artist = 42; },
  'a missing id': b => { delete b.drops[0].id; },
  'an id with capitals': b => { b.drops[0].id = 'Sample-1'; },
  'an id with spaces': b => { b.drops[0].id = 'sample 1'; },
  'a repeated id': b => { b.drops[1].id = b.drops[0].id; },
  'a rare with a drop\'s id': b => { b.rares[0].id = b.drops[0].id; },
  'a word of 4 letters': b => { byType(b, 'word').answer = 'PEAR'; },
  'a word of 6 letters': b => { byType(b, 'word').answer = 'BANANA'; },
  'a word with a digit': b => { byType(b, 'word').answer = 'APPL3'; },
  'a word with an accent': b => { byType(b, 'word').answer = 'CAFÉS'; },
  'riddle accept not a list': b => { byType(b, 'riddle').accept = 'the sample'; },
  'riddle accept of only punctuation': b => { byType(b, 'riddle').accept = ['?!']; },
  'riddle accept too long a list': b => { byType(b, 'riddle').accept = Array(11).fill('x'); },
  'memory with 5 symbols': b => { byType(b, 'memory').symbols = byType(b, 'memory').symbols.slice(0, 5); },
  'memory with 9 symbols': b => { byType(b, 'memory').symbols.push('🍉', '🥝', '🍑'); },
  'memory with the same symbol twice': b => { byType(b, 'memory').symbols[1] = byType(b, 'memory').symbols[0]; },
  'memory with an empty symbol': b => { byType(b, 'memory').symbols[0] = ''; },
  'memory with a long symbol': b => { byType(b, 'memory').symbols[0] = 'sample-symbol'; },
  'quiz with 1 option': b => { byType(b, 'quiz').options = ['Sample']; byType(b, 'quiz').correct = 0; },
  'quiz with 5 options': b => { byType(b, 'quiz').options = ['a', 'b', 'c', 'd', 'e']; },
  'quiz correct out of range': b => { byType(b, 'quiz').correct = 3; },
  'quiz correct negative': b => { byType(b, 'quiz').correct = -1; },
  'quiz correct as text': b => { byType(b, 'quiz').correct = '1'; },
  'wyr without replyB': b => { delete byType(b, 'wyr').replyB; },
  'a rare without fine print': b => { delete b.rares[0].fine; },
  'a rare with a type': b => { b.rares[0].type = 'note'; },
  'a rare with an unknown field': b => { b.rares[0].expires = '2030-01-01'; }
};

for (const [name, edit] of Object.entries(BAD)) {
  test(`refuses ${name}`, () => {
    const errors = errorsAfter(edit);
    assert.ok(errors.length > 0, 'refused');
    assert.ok(errors.every(e => typeof e === 'string' && e.length < 200));
  });
}

test('errors name ids and fields, never the content', () => {
  const errors = errorsAfter(b => { byType(b, 'note').body = 'Sample secret words\u0007'; });
  assert.equal(errors.length, 1);
  assert.match(errors[0], /sample-note-1/);
  assert.doesNotMatch(errors[0], /secret words/);
});

test('it reports several problems at once, up to a limit', () => {
  const bank = sample();
  for (const d of bank.drops) d.title = '';
  assert.equal(checkBank(bank).errors.length, bank.drops.length);
  bank.drops = Array.from({ length: 100 }, (_, i) => ({ id: `s-${i}`, type: 'note', title: '', body: 'x' }));
  assert.equal(checkBank(bank).errors.length, MAX_ERRORS);
});

test('riddle answers are forgiving about capitals, spaces, punctuation, accents and a leading "the"', () => {
  for (const guess of ['Sample answer', 'sample answer', 'SAMPLEANSWER', '  sample-answer!  ', 'The sample answer.', 'a Sample Answer']) {
    assert.equal(looseAnswer(guess), 'sampleanswer', guess);
  }
  assert.equal(looseAnswer('Café'), 'cafe');
  assert.notEqual(looseAnswer('sample answers'), 'sampleanswer');
});

test('a JSON mistake says where it is, without quoting the file', () => {
  const [error] = parseBank('{"version": 1, "drops": [Sample secret words]}').errors;
  assert.match(error, /^not valid JSON/);
  assert.doesNotMatch(error, /secret|Sample/);
});
