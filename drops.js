'use strict';

// ✦ Daily drops ✦
// One surprise a day from the Worker (see README, "Daily drops"): a note, a little game, a song... and now and then
// something rarer. It unlocks at 8am UK time. The page only ever gets today's and earlier ones, and everything here is
// built with textContent (never innerHTML), so nothing in a drop can turn into page code.
// Progress (opened, guesses, solved) is saved on this device only, except a would-you-rather pick, which also goes to the
// Worker so Jess can see it (the card says so). If the Worker can't be reached, the section says so and the rest of the
// site carries on as normal.

(() => {
  const section = document.getElementById('today');
  if (!section) return;
  // The Worker's address comes from push.js (loaded just before this file). A local test server is allowed too.
  const worker = typeof PUSH_WORKER_URL === 'string' ? PUSH_WORKER_URL.replace(/\/$/, '') : '';
  if (!/^https:\/\/|^http:\/\/(127\.0\.0\.1|localhost)[:/]/.test(worker)) return;

  const todayPanel = document.getElementById('drops-today');
  const allPanel = document.getElementById('drops-all');
  const tabs = [...section.querySelectorAll('[data-drops-tab]')];
  const calm = window.matchMedia('(prefers-reduced-motion: reduce)');

  // ---------- small helpers ----------

  // el('p', { class: 'x', text: 'words', onclick: fn, 'aria-label': '...' }, child, 'text child', ...)
  function el(tag, props = {}, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(props)) {
      if (value === undefined || value === null || value === false) continue;
      if (key === 'class') node.className = value;
      else if (key === 'text') node.textContent = value;
      else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
      else node.setAttribute(key, value === true ? '' : String(value));
    }
    node.append(...children.flat().filter(child => child !== null && child !== undefined && child !== false));
    return node;
  }
  const button = (text, onclick, className = 'drop-button', extra = {}) => el('button', { type: 'button', class: className, text, onclick, ...extra });

  const storage = {
    get(key) { try { return localStorage.getItem(key); } catch { return null; } },
    set(key, value) { try { localStorage.setItem(key, value); } catch { /* private mode: progress just isn't kept */ } },
    remove(key) { try { localStorage.removeItem(key); } catch { /* nothing to do */ } }
  };
  const WORD_KEY = 'drops-word';
  const PROGRESS_KEY = 'drops-progress';
  let progress;
  try { progress = JSON.parse(storage.get(PROGRESS_KEY)) || {}; } catch { progress = {}; }
  if (typeof progress !== 'object' || Array.isArray(progress)) progress = {};
  const stateFor = key => {
    if (!progress[key] || typeof progress[key] !== 'object') progress[key] = {};
    return progress[key];
  };
  const saveProgress = () => storage.set(PROGRESS_KEY, JSON.stringify(progress));

  const dayLabel = (date, options = { weekday: 'long', day: 'numeric', month: 'long' }) =>
    new Date(`${date}T12:00:00Z`).toLocaleDateString('en-GB', { timeZone: 'UTC', ...options });

  // The forgiving form of a riddle answer: the same as looseAnswer in worker/bank.js.
  const loose = value => String(value).normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().trim()
    .replace(/^(the|an|a)\s+/, '').replace(/[^\p{L}\p{N}]/gu, '');

  // A little burst of hearts (or gold sparkles) from a card. Skipped with reduced motion.
  function burst(target, shapes = ['♥', '✦', '♡', '✧'], colours = ['#c9a5ff', '#eee2ff', '#a77aef', '#dfc4ff']) {
    if (calm.matches || !target.isConnected) return;
    const layer = el('div', { class: 'drop-burst', 'aria-hidden': 'true' });
    for (let i = 0; i < 18; i++) {
      const angle = (Math.PI * 2 * i) / 18 + Math.random() * 0.3;
      const distance = 70 + Math.random() * 70;
      const piece = el('span', { text: shapes[i % shapes.length] });
      piece.style.setProperty('--x', `${Math.cos(angle) * distance}px`);
      piece.style.setProperty('--y', `${Math.sin(angle) * distance - 30}px`);
      piece.style.color = colours[i % colours.length];
      piece.style.animationDelay = `${Math.random() * 0.15}s`;
      layer.append(piece);
    }
    target.append(layer);
    setTimeout(() => layer.remove(), 1600);
  }

  // ---------- talking to the Worker ----------

  class NeedsWord extends Error {}

  function wordHeaders(headers = {}) {
    const word = storage.get(WORD_KEY);
    if (word) headers['X-Our-Word'] = encodeURIComponent(word);
    return headers;
  }

  async function ask(path) {
    const response = await fetch(`${worker}${path}`, { headers: wordHeaders(), cache: 'no-store' });
    if (response.status === 401) throw new NeedsWord();
    if (!response.ok) throw new Error(`drops: ${response.status}`);
    return response.json();
  }

  // Her would-you-rather pick goes to the Worker (POST /drops/answer) so Jess can read it later; the card says so.
  // state.sent is the pick the Worker has: until it matches state.choice (offline, or she changed her mind), the next
  // time the card is drawn tries again. One request per drop at a time, so a slow one can't land after a newer pick.
  const sending = new Set();
  async function sendAnswer(date, drop, state) {
    const key = `${date}:${drop.id}`;
    if (!state.choice || state.sent === state.choice || sending.has(key)) return;
    sending.add(key);
    const choice = state.choice;
    try {
      const response = await fetch(`${worker}/drops/answer`, {
        method: 'POST',
        headers: wordHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ date, id: drop.id, choice }),
        cache: 'no-store',
        keepalive: true
      });
      // Offline, the wrong word or a hiccup: try again next time. Anything else the Worker turned down for good.
      const retry = response.status === 401 || response.status === 429 || response.status >= 500;
      if (!retry) { state.sent = choice; saveProgress(); }
      if (!response.ok) console.warn(`drops: answer ${response.status}`);
    } catch (error) {
      console.warn(error);
    } finally {
      sending.delete(key);
    }
    if (state.choice !== choice) sendAnswer(date, drop, state); // she changed her mind while it was on its way
  }

  // ---------- the games, one per type ----------
  // Each gets (drop, state, save, card, date) and returns the elements to show. state is this drop's saved progress;
  // save() keeps it on the device and redraws the card. state.done marks it as finished in the collection.

  const TYPES = {
    note: { label: 'A little note', icon: '💌', play: playLetter },
    openwhen: { label: 'Open when…', icon: '✉️', play: playLetter },
    scratch: { label: 'Scratch card', icon: '🪙', play: playScratch },
    word: { label: 'Word of the day', icon: '🔤', play: playWord },
    riddle: { label: 'A riddle', icon: '🧩', play: playRiddle },
    memory: { label: 'Memory match', icon: '🃏', play: playMemory },
    wyr: { label: 'Would you rather', icon: '🤔', play: playWyr },
    quiz: { label: 'A little quiz', icon: '💭', play: playQuiz },
    song: { label: 'A song for you', icon: '🎵', play: playSong }
  };

  // A note, or an "open when" letter: a sealed envelope until she opens it.
  function playLetter(drop, state, save, card) {
    if (state.opened) {
      return [
        drop.when ? el('p', { class: 'drop-when', text: `Open when ${drop.when}` }) : null,
        el('div', { class: 'drop-letter' }, el('p', { class: 'drop-body', text: drop.body }))
      ];
    }
    const open = () => { state.opened = true; state.done = true; save(); burst(card); };
    return [
      el('div', { class: 'drop-envelope', 'aria-hidden': 'true' }, el('span', { class: 'drop-seal', text: '♥' })),
      drop.when ? el('p', { class: 'drop-when', text: `Open when ${drop.when}` }) : null,
      el('div', { class: 'drop-actions' }, button(drop.when ? 'Open it now 💌' : 'Open it 💌', open))
    ];
  }

  // Scratch the silver off with a finger (or the mouse); "Reveal it" does the same for a keyboard or screen reader.
  function playScratch(drop, state, save, card) {
    const prize = el('div', { class: 'scratch-prize' },
      el('span', { class: 'scratch-sparkle', 'aria-hidden': 'true', text: '✦' }),
      el('p', { class: 'scratch-prize-text', text: drop.prize }));
    const after = drop.body ? el('p', { class: 'drop-body', text: drop.body }) : null;
    if (state.revealed) return [el('div', { class: 'scratch scratch-done' }, prize), after];

    const reveal = () => { state.revealed = true; state.done = true; save(); burst(card); };
    prize.setAttribute('aria-hidden', 'true');
    const canvas = el('canvas', { class: 'scratch-cover', 'aria-hidden': 'true' });
    const box = el('div', { class: 'scratch' }, prize, canvas);

    requestAnimationFrame(() => {
      const ratio = Math.min(window.devicePixelRatio || 1, 2);
      const { width, height } = box.getBoundingClientRect();
      if (!width) return;
      canvas.width = Math.round(width * ratio);
      canvas.height = Math.round(height * ratio);
      const ctx = canvas.getContext('2d');
      ctx.scale(ratio, ratio);
      const shine = ctx.createLinearGradient(0, 0, width, height);
      shine.addColorStop(0, '#cbb8ec');
      shine.addColorStop(0.5, '#efe6ff');
      shine.addColorStop(1, '#a98bd8');
      ctx.fillStyle = shine;
      ctx.fillRect(0, 0, width, height);
      ctx.fillStyle = 'rgba(80, 50, 130, .18)';
      for (let i = 0; i < 160; i++) ctx.fillRect(Math.random() * width, Math.random() * height, 1.5, 1.5);
      ctx.fillStyle = '#5b3d93';
      ctx.font = "600 17px 'DM Sans', sans-serif";
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('✦ scratch here ✦', width / 2, height / 2);
      ctx.globalCompositeOperation = 'destination-out';
      ctx.lineWidth = 38;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';

      let last = null;
      let strokes = 0;
      const point = event => { const r = canvas.getBoundingClientRect(); return { x: event.clientX - r.left, y: event.clientY - r.top }; };
      const clearedShare = () => {
        const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
        let clear = 0, seen = 0;
        for (let i = 3; i < data.length; i += 4 * 23) { seen++; if (data[i] === 0) clear++; }
        return clear / seen;
      };
      canvas.addEventListener('pointerdown', event => {
        last = point(event);
        canvas.setPointerCapture(event.pointerId);
        ctx.beginPath();
        ctx.arc(last.x, last.y, 19, 0, Math.PI * 2);
        ctx.fill();
      });
      canvas.addEventListener('pointermove', event => {
        if (!last) return;
        const next = point(event);
        ctx.beginPath();
        ctx.moveTo(last.x, last.y);
        ctx.lineTo(next.x, next.y);
        ctx.stroke();
        last = next;
        if (++strokes % 8 === 0 && clearedShare() > 0.5) { last = null; canvas.classList.add('scratch-gone'); setTimeout(reveal, calm.matches ? 0 : 350); }
      });
      const stop = () => { last = null; };
      canvas.addEventListener('pointerup', stop);
      canvas.addEventListener('pointercancel', stop);
    });

    return [box, el('div', { class: 'drop-actions' }, button('or tap here to reveal it', reveal, 'drop-link'))];
  }

  // Wordle-style: six goes at a five-letter word. Any five letters count as a guess (no dictionary).
  let wordKeys = null; // the physical keyboard handler for the word game on screen, if any
  function scoreGuess(guess, answer) {
    const result = Array(5).fill('absent');
    const left = {};
    for (let i = 0; i < 5; i++) {
      if (guess[i] === answer[i]) result[i] = 'correct';
      else left[answer[i]] = (left[answer[i]] || 0) + 1;
    }
    for (let i = 0; i < 5; i++) {
      if (result[i] !== 'correct' && left[guess[i]] > 0) { result[i] = 'present'; left[guess[i]]--; }
    }
    return result;
  }
  function playWord(drop, state, save, card) {
    const answer = drop.answer;
    state.guesses = Array.isArray(state.guesses) ? state.guesses.filter(g => /^[A-Z]{5}$/.test(g)).slice(0, 6) : [];
    const won = state.guesses.includes(answer);
    const over = won || state.guesses.length >= 6;
    let typing = '';
    const status = el('p', { class: 'drop-status', role: 'status', 'aria-live': 'polite' });
    const WORDS = { correct: 'right place', present: 'in the word', absent: 'not in it' };

    const rows = [];
    const grid = el('div', { class: 'word-grid' });
    for (let r = 0; r < 6; r++) {
      const tiles = Array.from({ length: 5 }, () => el('span', { class: 'word-tile', 'aria-hidden': 'true' }));
      const row = el('div', { class: 'word-row' }, tiles);
      const guess = state.guesses[r];
      if (guess) {
        const score = scoreGuess(guess, answer);
        tiles.forEach((tile, i) => { tile.textContent = guess[i]; tile.classList.add(`is-${score[i]}`); });
        row.setAttribute('aria-label', `Guess ${r + 1}: ${[...guess].map((letter, i) => `${letter} ${WORDS[score[i]]}`).join(', ')}`);
        row.setAttribute('role', 'img');
      }
      rows.push({ row, tiles });
      grid.append(row);
    }
    const showTyping = () => {
      const current = rows[state.guesses.length];
      if (!current) return;
      current.tiles.forEach((tile, i) => { tile.textContent = typing[i] || ''; tile.classList.toggle('is-typed', Boolean(typing[i])); });
    };

    // The best thing known about each letter, for the keyboard colours.
    const known = {};
    for (const guess of state.guesses) {
      scoreGuess(guess, answer).forEach((s, i) => {
        const rank = { absent: 1, present: 2, correct: 3 };
        if (!known[guess[i]] || rank[s] > rank[known[guess[i]]]) known[guess[i]] = s;
      });
    }

    const press = key => {
      if (over) return;
      if (key === 'ENTER') {
        if (typing.length < 5) { status.textContent = 'Five letters, please ✨'; return; }
        state.guesses.push(typing);
        if (typing === answer) { state.done = true; save(); burst(card); return; }
        if (state.guesses.length >= 6) state.done = true;
        save();
        return;
      }
      if (key === 'BACK') typing = typing.slice(0, -1);
      else if (/^[A-Z]$/.test(key) && typing.length < 5) typing += key;
      status.textContent = '';
      showTyping();
    };

    const keyboard = el('div', { class: 'word-keys', role: 'group', 'aria-label': 'Keyboard' },
      ['QWERTYUIOP', 'ASDFGHJKL', '+ZXCVBNM-'].map(line => el('div', { class: 'word-key-row' }, [...line].map(k => {
        if (k === '+') return button('Enter', () => press('ENTER'), 'word-key word-key-wide');
        if (k === '-') return button('⌫', () => press('BACK'), 'word-key word-key-wide', { 'aria-label': 'Delete' });
        return button(k, () => press(k), `word-key${known[k] ? ` is-${known[k]}` : ''}`, { 'aria-label': known[k] ? `${k}, ${WORDS[known[k]]}` : k });
      }))));

    if (over) {
      status.textContent = won ? `You got it in ${state.guesses.length}! 💜` : `So close! It was ${answer} 💜`;
      keyboard.hidden = true;
    }
    wordKeys = event => {
      if (!card.isConnected || over || event.ctrlKey || event.metaKey || event.altKey) return;
      const target = event.target instanceof Element ? event.target : null;
      if (target && target.closest('input, textarea, select, summary')) return;
      if (target && target.closest('button') && (event.key === 'Enter' || event.key === ' ')) return; // the button itself handles these
      if (event.key === 'Enter') { event.preventDefault(); press('ENTER'); }
      else if (event.key === 'Backspace') { event.preventDefault(); press('BACK'); }
      else if (/^[a-z]$/i.test(event.key)) press(event.key.toUpperCase());
    };
    const hint = drop.hint && !over
      ? el('details', { class: 'drop-hint' }, el('summary', { text: 'Need a hint?' }), el('p', { text: drop.hint }))
      : null;
    return [grid, status, keyboard, hint];
  }
  document.addEventListener('keydown', event => { if (wordKeys) wordKeys(event); });

  // A riddle with a forgiving answer check, a hint, and "tell me" once she's had a go.
  function playRiddle(drop, state, save, card) {
    const question = el('p', { class: 'drop-question', text: drop.question });
    if (state.solved || state.revealed) {
      return [question, el('p', { class: 'drop-answer' },
        el('span', { class: 'drop-answer-label', text: state.solved ? 'You got it ✨ ' : 'It was… ' }),
        el('strong', { text: drop.answer }))];
    }
    const status = el('p', { class: 'drop-status', role: 'status', 'aria-live': 'polite' });
    const input = el('input', { class: 'drop-input', type: 'text', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false', enterkeyhint: 'done', 'aria-label': 'Your answer', placeholder: 'Your answer…', maxlength: '80' });
    const accepted = [drop.answer, ...(drop.accept || [])].map(loose);
    const form = el('form', {
      class: 'drop-form',
      onsubmit: event => {
        event.preventDefault();
        if (!loose(input.value)) { status.textContent = 'Have a guess first ✨'; return; }
        if (accepted.includes(loose(input.value))) { state.solved = true; state.done = true; save(); burst(card); return; }
        state.tries = (state.tries || 0) + 1;
        saveProgress();
        status.textContent = ['Not quite… try again? 💜', 'Ooh, close-ish? Have another go', 'Hmm, not that one'][state.tries % 3];
        tellMe.hidden = false;
        input.select();
      }
    }, input, el('button', { type: 'submit', class: 'drop-button', text: 'Guess' }));
    const tellMe = button('Tell me the answer', () => { state.revealed = true; state.done = true; save(); }, 'drop-link');
    tellMe.hidden = !(state.tries > 0);
    const hint = drop.hint ? el('details', { class: 'drop-hint' }, el('summary', { text: 'Need a hint?' }), el('p', { text: drop.hint })) : null;
    return [question, form, status, hint, el('div', { class: 'drop-actions' }, tellMe)];
  }

  // Memory: find the pairs. The layout is shuffled once and kept, so a reload carries on where she left off.
  function playMemory(drop, state, save, card) {
    const count = drop.symbols.length * 2;
    const valid = Array.isArray(state.order) && state.order.length === count && new Set(state.order).size === count;
    if (!valid) {
      state.order = Array.from({ length: count }, (_, i) => i);
      for (let i = count - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [state.order[i], state.order[j]] = [state.order[j], state.order[i]]; }
      state.matched = [];
      state.moves = 0;
    }
    state.matched = Array.isArray(state.matched) ? state.matched : [];
    const symbolAt = i => drop.symbols[state.order[i] % drop.symbols.length];
    const status = el('p', { class: 'drop-status', role: 'status', 'aria-live': 'polite' });
    let open = [];
    let busy = false;

    const cards = state.order.map((_, i) => {
      const face = el('span', { class: 'memory-face', 'aria-hidden': 'true', text: symbolAt(i) });
      const back = el('span', { class: 'memory-back', 'aria-hidden': 'true', text: '♡' });
      const tile = el('button', { type: 'button', class: 'memory-card' }, el('span', { class: 'memory-inner' }, back, face));
      const matched = state.matched.includes(i);
      tile.classList.toggle('is-matched', matched);
      tile.classList.toggle('is-open', matched);
      tile.setAttribute('aria-label', matched ? `Card ${i + 1}: ${symbolAt(i)}, matched` : `Card ${i + 1}, face down`);
      if (matched) tile.setAttribute('aria-disabled', 'true');
      tile.addEventListener('click', () => flip(i));
      return tile;
    });

    function flip(i) {
      if (busy || open.includes(i) || state.matched.includes(i)) return;
      open.push(i);
      cards[i].classList.add('is-open');
      cards[i].setAttribute('aria-label', `Card ${i + 1}: ${symbolAt(i)}`);
      if (open.length < 2) return;
      state.moves = (state.moves || 0) + 1;
      const [a, b] = open;
      if (symbolAt(a) === symbolAt(b)) {
        state.matched.push(a, b);
        open = [];
        for (const k of [a, b]) {
          cards[k].classList.add('is-matched');
          cards[k].setAttribute('aria-label', `Card ${k + 1}: ${symbolAt(k)}, matched`);
          cards[k].setAttribute('aria-disabled', 'true');
        }
        status.textContent = `A pair! ${symbolAt(a)}`;
        if (state.matched.length === count) {
          state.done = true;
          setTimeout(() => { save(); burst(card); }, calm.matches ? 0 : 450);
        } else saveProgress();
        return;
      }
      busy = true;
      saveProgress();
      status.textContent = 'Not a pair, have another look';
      setTimeout(() => {
        for (const k of [a, b]) { cards[k].classList.remove('is-open'); cards[k].setAttribute('aria-label', `Card ${k + 1}, face down`); }
        open = [];
        busy = false;
      }, 900);
    }

    const done = state.matched.length === count;
    if (done) status.textContent = `All matched in ${state.moves} goes! 💜`;
    const again = done ? button('Play again', () => { state.order = null; save(); }, 'drop-link') : null;
    return [el('div', { class: `memory-grid memory-${count}` }, cards), status, el('div', { class: 'drop-actions' }, again)];
  }

  // Would you rather: pick one, get a reply. She can change her mind. Her pick is saved for Jess (sendAnswer, above).
  function playWyr(drop, state, save, card, date) {
    const pick = choice => { state.choice = choice; state.done = true; save(); };
    sendAnswer(date, drop, state); // a new pick, or one that didn't get through last time
    const option = (choice, text) => el('button', {
      type: 'button',
      class: `wyr-option${state.choice === choice ? ' is-picked' : ''}`,
      'aria-pressed': state.choice === choice ? 'true' : 'false',
      onclick: () => pick(choice)
    }, el('span', { class: 'wyr-letter', 'aria-hidden': 'true', text: choice.toUpperCase() }), el('span', { text }));
    const reply = state.choice === 'a' ? drop.replyA : state.choice === 'b' ? drop.replyB : null;
    return [
      el('p', { class: 'drop-question', text: 'Would you rather…' }),
      el('div', { class: 'wyr' }, option('a', drop.a), el('span', { class: 'wyr-or', 'aria-hidden': 'true', text: 'or' }), option('b', drop.b)),
      el('p', { class: 'wyr-note', text: 'Your pick gets saved so I can see which one you chose 💜' }),
      reply ? el('p', { class: 'drop-reply', role: 'status', text: reply }) : null
    ];
  }

  // A quiz: one go, then the right answer and a reply.
  function playQuiz(drop, state, save, card) {
    const picked = Number.isInteger(state.picked) && state.picked >= 0 && state.picked < drop.options.length ? state.picked : null;
    const options = drop.options.map((text, i) => {
      let mark = '';
      if (picked !== null && i === drop.correct) mark = ' is-correct';
      else if (picked === i) mark = ' is-wrong';
      return el('button', {
        type: 'button',
        class: `quiz-option${mark}`,
        'aria-disabled': picked !== null ? 'true' : null,
        onclick: () => {
          if (picked !== null) return;
          state.picked = i;
          state.done = true;
          save();
          if (i === drop.correct) burst(card);
        }
      }, el('span', { text }), mark ? el('span', { class: 'quiz-mark', 'aria-label': mark === ' is-correct' ? 'the right answer' : 'your answer', text: mark === ' is-correct' ? ' ✓' : ' ✗' }) : null);
    });
    const verdict = picked === null ? null : picked === drop.correct ? 'Yes! 💜' : `Not quite, it was “${drop.options[drop.correct]}”.`;
    return [
      el('p', { class: 'drop-question', text: drop.question }),
      el('div', { class: 'quiz' }, options),
      verdict ? el('p', { class: 'drop-reply', role: 'status' }, el('strong', { text: verdict }), ' ', drop.reply) : null
    ];
  }

  // A song, and why. No links: she can find it wherever she listens.
  function playSong(drop, state) {
    state.done = true;
    return [el('div', { class: 'song' },
      el('div', { class: 'song-record', 'aria-hidden': 'true' }, el('span', { class: 'song-label', text: '♥' })),
      el('div', { class: 'song-text' },
        el('p', { class: 'song-name', text: drop.song }),
        el('p', { class: 'song-artist', text: drop.artist }))),
    el('p', { class: 'drop-body song-why', text: drop.why })];
  }

  // ---------- cards ----------

  function dropCard(day, { showDate = false } = {}) {
    const { drop } = day;
    const type = TYPES[drop.type];
    const card = el('article', { class: `drop-card drop-${drop.gone ? 'gone' : drop.type}` });
    if (drop.gone || !type) {
      card.append(
        el('p', { class: 'drop-badge', text: showDate ? dayLabel(day.date) : 'Today' }),
        el('h3', { class: 'drop-title', text: 'This one\'s gone 🌙' }),
        el('p', { class: 'drop-body', text: 'It slipped away, but it was lovely while it lasted.' }));
      return card;
    }
    const key = `${day.date}:${drop.id}`;
    const draw = () => {
      const state = stateFor(key);
      const save = () => { saveProgress(); draw(); };
      const focused = card.contains(document.activeElement);
      card.replaceChildren(
        el('div', { class: 'drop-head' },
          el('p', { class: 'drop-badge' }, el('span', { 'aria-hidden': 'true', text: `${type.icon} ` }), type.label),
          showDate ? el('p', { class: 'drop-date', text: dayLabel(day.date, { weekday: 'short', day: 'numeric', month: 'short' }) }) : null),
        el('h3', { class: 'drop-title', text: drop.title, tabindex: '-1' }),
        ...type.play(drop, state, save, card, day.date).filter(Boolean));
      if (focused) (card.querySelector('.drop-form input, .drop-actions button, .wyr-option, .quiz-option') || card.querySelector('.drop-title')).focus({ preventScroll: true });
      saveProgress();
    };
    draw();
    return card;
  }

  // A rare drop: a golden voucher, sealed until she opens it.
  function rareCard(day) {
    const { rare } = day;
    const card = el('article', { class: 'drop-card drop-rare' });
    const key = `rare:${day.date}:${rare.id}`;
    const draw = () => {
      const state = stateFor(key);
      const save = () => { saveProgress(); draw(); };
      const head = el('p', { class: 'rare-ribbon' }, el('span', { 'aria-hidden': 'true', text: '✦ ' }), 'Something rare', el('span', { 'aria-hidden': 'true', text: ' ✦' }));
      if (rare.gone) {
        card.replaceChildren(head, el('h3', { class: 'drop-title', text: 'This one\'s gone 🌙' }),
          el('p', { class: 'drop-body', text: 'It slipped away, but it was lovely while it lasted.' }));
        return;
      }
      if (!state.opened) {
        card.replaceChildren(head,
          el('div', { class: 'rare-gift', 'aria-hidden': 'true', text: '🎁' }),
          el('p', { class: 'rare-tease', text: 'This one doesn\'t turn up often…' }),
          el('div', { class: 'drop-actions' }, button('Open it ✨', () => {
            state.opened = true;
            save();
            card.querySelector('.drop-title').focus({ preventScroll: true });
            burst(card, ['✦', '★', '✧', '✶'], ['#ffe9a8', '#f3cf6b', '#fff6d8', '#e5b84f']);
          }, 'drop-button rare-button')));
        return;
      }
      const used = el('button', {
        type: 'button', class: 'drop-link rare-used-toggle', 'aria-pressed': state.used ? 'true' : 'false',
        text: state.used ? 'Used 💜 (tap to undo)' : 'Mark as used',
        onclick: () => { state.used = !state.used; save(); }
      });
      card.replaceChildren(head,
        el('div', { class: `voucher${state.used ? ' is-used' : ''}` },
          el('h3', { class: 'drop-title', text: rare.title, tabindex: '-1' }),
          el('p', { class: 'voucher-body', text: rare.body }),
          state.used ? el('span', { class: 'voucher-stamp', text: 'used' }) : null,
          el('div', { class: 'voucher-tear', 'aria-hidden': 'true' }),
          el('p', { class: 'voucher-fine' }, el('span', { class: 'voucher-fine-label', text: 'The small print: ' }), rare.fine)),
        el('div', { class: 'drop-actions' }, used));
    };
    draw();
    return card;
  }

  const dayCards = (day, options) => [day.rare ? rareCard(day) : null, dropCard(day, options)].filter(Boolean);
  const isDone = day => {
    if (day.drop.gone) return true;
    const dropDone = stateFor(`${day.date}:${day.drop.id}`).done;
    const rareDone = !day.rare || day.rare.gone || stateFor(`rare:${day.date}:${day.rare.id}`).opened;
    return Boolean(dropDone && rareDone);
  };

  // ---------- the "what's our word?" gate (only if the Worker has a DROPS_WORD) ----------

  function wordGate(panel, retry, wrong) {
    const input = el('input', { class: 'drop-input', type: 'text', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false', 'aria-label': 'Our word', placeholder: 'Our word…', maxlength: '100' });
    const status = el('p', { class: 'drop-status', role: 'status', 'aria-live': 'polite', text: wrong ? 'Hmm, that\'s not it. Try again? 💜' : '' });
    panel.replaceChildren(el('div', { class: 'drop-card drop-gate' },
      el('p', { class: 'drop-badge' }, el('span', { 'aria-hidden': 'true', text: '🔒 ' }), 'Just for you'),
      el('h3', { class: 'drop-title', text: 'What\'s our word?' }),
      el('p', { class: 'drop-body', text: 'Only asked once on this phone.' }),
      el('form', {
        class: 'drop-form',
        onsubmit: event => {
          event.preventDefault();
          if (!input.value.trim()) return;
          storage.set(WORD_KEY, input.value.trim());
          retry(true);
        }
      }, input, el('button', { type: 'submit', class: 'drop-button', text: 'Unlock' })),
      status));
    if (wrong) input.focus({ preventScroll: true });
  }

  const message = (panel, title, body, again) => panel.replaceChildren(el('div', { class: 'drop-card drop-message' },
    el('h3', { class: 'drop-title', text: title }),
    body ? el('p', { class: 'drop-body', text: body }) : null,
    again ? el('div', { class: 'drop-actions' }, button('Try again', again)) : null));

  // ---------- today ----------

  let todayDate = null;
  let lockedTimer = null;
  let firstLoad = true;

  async function loadToday(afterWord = false) {
    clearInterval(lockedTimer);
    wordKeys = null;
    if (!todayPanel.firstChild) message(todayPanel, 'Unwrapping today\'s surprise…');
    let data;
    try {
      data = await ask('/drops/today');
    } catch (error) {
      if (error instanceof NeedsWord) {
        if (afterWord) storage.remove(WORD_KEY);
        wordGate(todayPanel, loadToday, afterWord);
        return;
      }
      console.warn(error);
      message(todayPanel, 'Today\'s surprise is hiding 🙈', 'I couldn\'t reach it just now. Give it another go in a moment?', () => loadToday());
      return;
    }
    if (data.empty) { section.hidden = true; return; }
    todayDate = data.date;
    if (data.locked) showLocked(data);
    else todayPanel.replaceChildren(...dayCards(data.day));
    if (afterWord) allLoadedAt = 0;
    if (firstLoad && location.hash === '#today') section.scrollIntoView({ block: 'start' });
    firstLoad = false;
  }

  function showLocked(data) {
    const skew = Date.parse(data.now) - Date.now(); // trust the Worker's clock, not the phone's
    const unlocksAt = Date.parse(data.unlocksAt);
    const clock = el('p', { class: 'drop-countdown', 'aria-live': 'off' });
    const tick = () => {
      const left = Math.max(0, Math.round((unlocksAt - (Date.now() + skew)) / 1000));
      const pad = n => String(n).padStart(2, '0');
      clock.textContent = `${pad(Math.floor(left / 3600))}:${pad(Math.floor(left / 60) % 60)}:${pad(left % 60)}`;
      if (left === 0) { clearInterval(lockedTimer); setTimeout(() => loadToday(), 1500); }
    };
    tick();
    lockedTimer = setInterval(tick, 1000);
    todayPanel.replaceChildren(el('div', { class: 'drop-card drop-locked' },
      el('div', { class: 'drop-ribbon-box', 'aria-hidden': 'true', text: '🎀' }),
      el('h3', { class: 'drop-title', text: 'Still wrapped up' }),
      el('p', { class: 'drop-body', text: 'Today\'s surprise unwraps itself at 8am. Not long now…' }),
      clock,
      el('div', { class: 'drop-actions' }, button('Look back at the collection', () => selectTab('all'), 'drop-link'))));
  }

  // ---------- the collection ----------

  let allLoadedAt = 0;
  let allDays = [];
  let listScroll = 0;

  async function loadAll(force = false) {
    if (!force && Date.now() - allLoadedAt < 60e3 && allDays.length) { showList(); return; }
    if (!allPanel.firstChild) message(allPanel, 'Gathering them up…');
    let data;
    try {
      data = await ask('/drops');
    } catch (error) {
      if (error instanceof NeedsWord) { wordGate(allPanel, () => { loadToday(); loadAll(true); }, false); return; }
      console.warn(error);
      message(allPanel, 'The collection is hiding 🙈', 'I couldn\'t reach it just now. Give it another go in a moment?', () => loadAll(true));
      return;
    }
    if (data.empty) { section.hidden = true; return; }
    allDays = Array.isArray(data.days) ? data.days : [];
    allLoadedAt = Date.now();
    showList();
  }

  function showList(focusDate) {
    wordKeys = null;
    if (!allDays.length) {
      allPanel.replaceChildren(el('div', { class: 'drop-card drop-message' },
        el('h3', { class: 'drop-title', text: 'Nothing here yet ✨' }),
        el('p', { class: 'drop-body', text: 'Every surprise lands here once it unwraps, so you can come back to them.' })));
      return;
    }
    const rares = allDays.filter(d => d.rare).length;
    const summary = el('p', { class: 'collection-summary' },
      `${allDays.length} ${allDays.length === 1 ? 'surprise' : 'surprises'} so far`,
      rares ? el('span', { class: 'collection-rare-count', text: ` · ${rares} rare ✦` }) : null);
    const items = allDays.map(day => {
      const type = TYPES[day.drop.type];
      const done = isDone(day);
      const title = day.drop.gone ? 'This one\'s gone' : day.drop.title;
      const row = el('button', {
        type: 'button',
        class: `collection-item${day.rare ? ' is-rare' : ''}${done ? '' : ' is-new'}`,
        'data-date': day.date,
        onclick: () => { listScroll = window.scrollY; showDay(day); }
      },
      el('span', { class: 'collection-icon', 'aria-hidden': 'true', text: day.drop.gone ? '🌙' : type ? type.icon : '🎁' }),
      el('span', { class: 'collection-text' },
        el('span', { class: 'collection-title', text: title }),
        el('span', { class: 'collection-meta', text: `${dayLabel(day.date, { weekday: 'short', day: 'numeric', month: 'short' })}${type && !day.drop.gone ? ` · ${type.label}` : ''}` })),
      day.rare ? el('span', { class: 'collection-chip', text: '✦ rare' }) : null,
      el('span', { class: 'collection-state', text: done ? '✓' : 'new', 'aria-label': done ? 'done' : 'not opened yet' }));
      return el('li', {}, row);
    });
    allPanel.replaceChildren(summary, el('ul', { class: 'collection' }, items));
    if (focusDate) {
      const back = allPanel.querySelector(`[data-date="${focusDate}"]`);
      if (back) back.focus({ preventScroll: true });
      window.scrollTo({ top: listScroll });
    }
  }

  function showDay(day) {
    wordKeys = null;
    const back = button('← All surprises', () => showList(day.date), 'drop-link collection-back');
    allPanel.replaceChildren(back, el('div', { class: 'collection-day' }, ...dayCards(day, { showDate: true })));
    back.focus({ preventScroll: true });
    const top = section.getBoundingClientRect().top + window.scrollY - 12;
    if (window.scrollY > top) window.scrollTo({ top });
  }

  // ---------- tabs ----------

  function selectTab(name, focus = false) {
    for (const tab of tabs) {
      const on = tab.dataset.dropsTab === name;
      tab.setAttribute('aria-selected', on ? 'true' : 'false');
      tab.tabIndex = on ? 0 : -1;
      if (on && focus) tab.focus();
    }
    todayPanel.hidden = name !== 'today';
    allPanel.hidden = name !== 'all';
    wordKeys = null;
    if (name === 'all') loadAll();
    else loadToday();
  }
  tabs.forEach((tab, i) => {
    tab.addEventListener('click', () => selectTab(tab.dataset.dropsTab));
    tab.addEventListener('keydown', event => {
      const step = { ArrowRight: 1, ArrowLeft: -1 }[event.key];
      if (!step) return;
      event.preventDefault();
      selectTab(tabs[(i + step + tabs.length) % tabs.length].dataset.dropsTab, true);
    });
  });

  // Coming back to the app later (it stays open on the Home Screen): check whether a new day has unlocked.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible' || section.hidden) return;
    const stale = todayPanel.querySelector('.drop-locked') || todayPanel.querySelector('.drop-message');
    const ukToday = new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/London' });
    if ((stale || ukToday !== todayDate) && !todayPanel.hidden) loadToday();
    if (ukToday !== todayDate) allLoadedAt = 0;
  });

  section.hidden = false;
  loadToday();
})();
