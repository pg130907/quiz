/* =========================================================
   PROCTOR — quiz application logic
   Data source: Open Trivia Database (opentdb.com)
   No API key required. Session token used to avoid repeats.
========================================================= */

(() => {
  'use strict';

  /* ---------------------------------------------------------
     Config & state
  --------------------------------------------------------- */

  const TIME_PER_QUESTION = 20; // seconds
  const OPENTDB_BASE = 'https://opentdb.com/api.php';
  const OPENTDB_CATEGORY_URL = 'https://opentdb.com/api_category.php';
  const OPENTDB_TOKEN_URL = 'https://opentdb.com/api_token.php?command=request';

  const SCORING = {
    standard: {
      singleCorrect: 3,
      singleWrong: 0,
      multiAllCorrect: 4,
      multiPartialPerOption: 0, // standard mode: no partial credit
      multiAnyWrongPenalty: 0,
      speedBonus: false
    },
    strict: {
      singleCorrect: 3,
      singleWrong: -1,
      multiAllCorrect: 4,
      multiPartialPerOption: 1,
      multiAnyWrongPenalty: -2,
      speedBonus: true
    }
  };

  const state = {
    sessionToken: null,
    categories: [],
    settings: { category: '', difficulty: '', amount: 10, mode: 'standard' },
    questions: [],      // normalized question objects
    currentIndex: 0,
    score: 0,
    answers: [],        // per-question record: {selected, correctSet, delta, timeTaken, timedOut}
    timer: { remaining: TIME_PER_QUESTION, intervalId: null },
    locked: false,      // true once an answer has been submitted for current question
    selected: new Set()
  };

  /* ---------------------------------------------------------
     DOM refs
  --------------------------------------------------------- */

  const screens = {
    setup: document.getElementById('screen-setup'),
    loading: document.getElementById('screen-loading'),
    quiz: document.getElementById('screen-quiz'),
    results: document.getElementById('screen-results'),
    review: document.getElementById('screen-review')
  };

  const el = {
    selectCategory: document.getElementById('select-category'),
    selectDifficulty: document.getElementById('select-difficulty'),
    selectAmount: document.getElementById('select-amount'),
    selectMode: document.getElementById('select-mode'),
    modeNote: document.getElementById('mode-note'),
    btnStart: document.getElementById('btn-start'),

    qCurrent: document.getElementById('q-current'),
    qTotal: document.getElementById('q-total'),
    qCategory: document.getElementById('q-category'),
    runningScore: document.getElementById('running-score'),
    timerFill: document.getElementById('timer-fill'),
    timerReadout: document.getElementById('timer-readout'),
    progressDots: document.getElementById('progress-dots'),
    qTypeTag: document.getElementById('q-type-tag'),
    qDifficultyTag: document.getElementById('q-difficulty-tag'),
    questionText: document.getElementById('question-text'),
    questionHint: document.getElementById('question-hint'),
    optionsContainer: document.getElementById('options-container'),
    btnSubmit: document.getElementById('btn-submit'),

    resultsEyebrow: document.getElementById('results-eyebrow'),
    resultsScoreDisplay: document.getElementById('results-score-display'),
    resultsMessage: document.getElementById('results-message'),
    statPercent: document.getElementById('stat-percent'),
    statCorrect: document.getElementById('stat-correct'),
    statIncorrect: document.getElementById('stat-incorrect'),
    statAvgTime: document.getElementById('stat-avgtime'),
    marksheetBody: document.getElementById('marksheet-body'),
    btnReview: document.getElementById('btn-review'),
    btnRetry: document.getElementById('btn-retry'),

    reviewList: document.getElementById('review-list'),
    btnBackResults: document.getElementById('btn-back-results'),

    toast: document.getElementById('toast')
  };

  /* ---------------------------------------------------------
     Utilities
  --------------------------------------------------------- */

  // Open Trivia DB encodes entities like &quot; &#039; &amp; — decode them.
  function decodeHTML(str) {
    const txt = document.createElement('textarea');
    txt.innerHTML = str;
    return txt.value;
  }

  function shuffle(arr) {
    const a = arr.slice();
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }

  function showScreen(name) {
    Object.values(screens).forEach(s => s.classList.remove('screen--active'));
    screens[name].classList.add('screen--active');
    window.scrollTo({ top: 0, behavior: 'instant' in window ? 'instant' : 'auto' });
  }

  let toastTimeout = null;
  function showToast(message) {
    el.toast.textContent = message;
    el.toast.classList.add('is-visible');
    clearTimeout(toastTimeout);
    toastTimeout = setTimeout(() => el.toast.classList.remove('is-visible'), 3600);
  }

  /* ---------------------------------------------------------
     API: categories (populate dropdown on load)
  --------------------------------------------------------- */

  async function loadCategories() {
    try {
      const res = await fetch(OPENTDB_CATEGORY_URL);
      if (!res.ok) throw new Error('Category fetch failed');
      const data = await res.json();
      state.categories = data.trivia_categories || [];
      const frag = document.createDocumentFragment();
      state.categories.forEach(cat => {
        const opt = document.createElement('option');
        opt.value = cat.id;
        opt.textContent = cat.name.replace(/^Entertainment: /, '').replace(/^Science: /, 'Science: ');
        frag.appendChild(opt);
      });
      el.selectCategory.appendChild(frag);
    } catch (err) {
      // Non-fatal — "Any subject" still works without the full list.
      console.warn('Could not load category list:', err);
    }
  }

  /* ---------------------------------------------------------
     API: session token (prevents repeat questions across runs)
  --------------------------------------------------------- */

  async function ensureSessionToken() {
    if (state.sessionToken) return state.sessionToken;
    try {
      const res = await fetch(OPENTDB_TOKEN_URL);
      const data = await res.json();
      if (data.response_code === 0) {
        state.sessionToken = data.token;
      }
    } catch (err) {
      console.warn('Session token unavailable, continuing without it:', err);
    }
    return state.sessionToken;
  }

  /* ---------------------------------------------------------
     API: fetch questions, with graceful fallback/retry
  --------------------------------------------------------- */

  async function fetchQuestions({ amount, category, difficulty }) {
    await ensureSessionToken();

    const buildUrl = (amt, includeToken) => {
      const params = new URLSearchParams();
      params.set('amount', String(amt));
      if (category) params.set('category', category);
      if (difficulty) params.set('difficulty', difficulty);
      if (includeToken && state.sessionToken) params.set('token', state.sessionToken);
      return `${OPENTDB_BASE}?${params.toString()}`;
    };

    async function attempt(amt, includeToken) {
      const res = await fetch(buildUrl(amt, includeToken));
      if (!res.ok) throw new Error(`Network error: ${res.status}`);
      return res.json();
    }

    let data = await attempt(amount, true);

    // response_code 4 = token has been exhausted for this combination (all
    // available questions already served). Reset token and retry once.
    if (data.response_code === 4) {
      try {
        const resetRes = await fetch(`https://opentdb.com/api_token.php?command=reset&token=${state.sessionToken}`);
        await resetRes.json();
      } catch (_) { /* ignore, fall through to no-token retry */ }
      data = await attempt(amount, true);
    }

    // response_code 1 = not enough questions exist for this filter combo.
    // Retry progressively without difficulty, then without category, so the
    // assessment can still start instead of dead-ending.
    if (data.response_code === 1 && difficulty) {
      showToast('Not enough questions at that difficulty — loading a mixed set instead.');
      data = await attempt(amount, true);
      if (data.response_code === 1) {
        const params = new URLSearchParams();
        params.set('amount', String(amount));
        if (category) params.set('category', category);
        const res = await fetch(`${OPENTDB_BASE}?${params.toString()}`);
        data = await res.json();
      }
    }
    if (data.response_code === 1 && category) {
      showToast('That category is light on questions — broadening the subject pool.');
      const params = new URLSearchParams();
      params.set('amount', String(amount));
      const res = await fetch(`${OPENTDB_BASE}?${params.toString()}`);
      data = await res.json();
    }

    if (data.response_code !== 0 || !Array.isArray(data.results) || data.results.length === 0) {
      throw new Error('The question bank could not return a usable set.');
    }

    return data.results;
  }

  /* ---------------------------------------------------------
     Multiple-answer question bank
     Open Trivia DB only returns single-answer items, so genuine
     multi-select questions (a real project requirement) come from a
     small curated bank instead of being faked out of unrelated facts.
     Every fact below is independently true and checkable. A handful are
     interleaved into each quiz so the "select all that apply" format
     is properly exercised regardless of what the live API returns.
  --------------------------------------------------------- */

  const MULTI_ANSWER_BANK = [
    {
      question: 'Which of the following are primarily backend / server-side programming languages?',
      correct: ['Python', 'Java', 'Go'],
      incorrect: ['CSS', 'HTML'],
      category: 'Computer Science',
      difficulty: 'easy'
    },
    {
      question: 'Which of the following numbers are prime?',
      correct: ['7', '13', '29'],
      incorrect: ['9', '21'],
      category: 'Mathematics',
      difficulty: 'medium'
    },
    {
      question: 'Which of the following are noble gases?',
      correct: ['Helium', 'Neon', 'Argon'],
      incorrect: ['Chlorine', 'Nitrogen'],
      category: 'Science: Chemistry',
      difficulty: 'medium'
    },
    {
      question: 'Which of the following planets in our solar system have at least one moon?',
      correct: ['Earth', 'Mars', 'Jupiter'],
      incorrect: ['Mercury', 'Venus'],
      category: 'Science: Astronomy',
      difficulty: 'medium'
    },
    {
      question: 'Which of the following are members of the G7?',
      correct: ['Japan', 'Germany', 'Canada'],
      incorrect: ['China', 'Brazil'],
      category: 'Geography',
      difficulty: 'medium'
    },
    {
      question: 'Which of the following data structures store elements in a strict linear order?',
      correct: ['Array', 'Linked List', 'Stack'],
      incorrect: ['Hash Map', 'Binary Tree'],
      category: 'Computer Science',
      difficulty: 'medium'
    },
    {
      question: 'Which of the following are renewable energy sources?',
      correct: ['Solar', 'Wind', 'Hydroelectric'],
      incorrect: ['Coal', 'Natural Gas'],
      category: 'Science: General',
      difficulty: 'easy'
    },
    {
      question: 'Which of the following authors wrote at least one Shakespeare play? (Trick question — check carefully)',
      correct: ['William Shakespeare'],
      incorrect: ['Charles Dickens', 'Mark Twain', 'Jane Austen'],
      category: 'Literature',
      difficulty: 'easy'
    },
    {
      question: 'Which of the following are HTTP methods used in REST APIs?',
      correct: ['GET', 'POST', 'DELETE'],
      incorrect: ['FETCH', 'LOAD'],
      category: 'Computer Science',
      difficulty: 'medium'
    },
    {
      question: 'Which of the following countries border the Mediterranean Sea?',
      correct: ['Italy', 'Greece', 'Egypt'],
      incorrect: ['Germany', 'Poland'],
      category: 'Geography',
      difficulty: 'medium'
    }
  ];

  function buildMultiAnswerQuestions(count) {
    const picks = shuffle(MULTI_ANSWER_BANK).slice(0, count);
    return picks.map(item => ({
      type: 'multiple',
      category: item.category,
      difficulty: item.difficulty,
      question: item.question,
      options: shuffle([...item.correct, ...item.incorrect]),
      correctSet: new Set(item.correct)
    }));
  }

  /* ---------------------------------------------------------
     Normalize raw API question into internal shape
  --------------------------------------------------------- */

  function normalizeQuestion(raw) {
    const question = decodeHTML(raw.question);
    const category = decodeHTML(raw.category);
    const difficulty = raw.difficulty;
    const correctAnswers = [decodeHTML(raw.correct_answer)];
    const incorrectAnswers = raw.incorrect_answers.map(decodeHTML);
    const options = shuffle([...correctAnswers, ...incorrectAnswers]);

    return {
      type: 'single',
      category,
      difficulty,
      question,
      options,
      correctSet: new Set(correctAnswers)
    };
  }

  /* ---------------------------------------------------------
     Blend live single-answer API questions with curated
     multi-answer questions, then shuffle the running order.
  --------------------------------------------------------- */

  function assembleQuizSet(apiQuestions, totalRequested) {
    const normalized = apiQuestions.map(normalizeQuestion);

    // Roughly a quarter of the set is multi-answer, at least one if the
    // quiz has 4+ questions, capped by what the bank can offer.
    const multiTarget = totalRequested >= 4 ? Math.max(1, Math.round(totalRequested * 0.25)) : 0;
    const multiCount = Math.min(multiTarget, MULTI_ANSWER_BANK.length);
    const multiQuestions = buildMultiAnswerQuestions(multiCount);

    // Trim single-answer questions so the final count still matches what
    // the user asked for.
    const singleSlotCount = Math.max(0, totalRequested - multiQuestions.length);
    const singleQuestions = normalized.slice(0, singleSlotCount);

    return shuffle([...singleQuestions, ...multiQuestions]);
  }

  /* ---------------------------------------------------------
     Setup screen behaviour
  --------------------------------------------------------- */

  function updateModeNote() {
    const mode = el.selectMode.value;
    el.modeNote.classList.toggle('is-strict', mode === 'strict');
    el.modeNote.textContent = mode === 'strict'
      ? 'Wrong single answers cost −1. Multi-select questions give partial credit but −2 if any wrong option is picked. Fast correct answers earn a small speed bonus.'
      : 'Correct answers earn marks. Nothing is taken away for a wrong guess.';
  }

  el.selectMode.addEventListener('change', updateModeNote);

  el.btnStart.addEventListener('click', async () => {
    state.settings = {
      category: el.selectCategory.value,
      difficulty: el.selectDifficulty.value,
      amount: parseInt(el.selectAmount.value, 10),
      mode: el.selectMode.value
    };

    showScreen('loading');

    try {
      const raw = await fetchQuestions(state.settings);
      const assembled = assembleQuizSet(raw, state.settings.amount);

      state.questions = assembled;
      state.currentIndex = 0;
      state.score = 0;
      state.answers = [];

      renderProgressDots();
      startQuestion(0);
      showScreen('quiz');
    } catch (err) {
      console.error(err);
      showScreen('setup');
      showToast('Could not load questions right now. Check your connection and try again.');
    }
  });

  /* ---------------------------------------------------------
     Quiz screen — rendering a question
  --------------------------------------------------------- */

  function renderProgressDots() {
    el.progressDots.innerHTML = '';
    state.questions.forEach((_, i) => {
      const dot = document.createElement('span');
      dot.className = 'dot';
      dot.dataset.index = i;
      el.progressDots.appendChild(dot);
    });
  }

  function updateProgressDot(index, status) {
    const dot = el.progressDots.querySelector(`[data-index="${index}"]`);
    if (!dot) return;
    dot.classList.remove('is-current', 'is-correct', 'is-incorrect');
    dot.classList.add(status);
  }

  function startQuestion(index) {
    state.currentIndex = index;
    state.locked = false;
    state.selected = new Set();

    const q = state.questions[index];

    el.qCurrent.textContent = index + 1;
    el.qTotal.textContent = state.questions.length;
    el.qCategory.textContent = q.category;
    el.runningScore.textContent = state.score;

    el.qTypeTag.textContent = q.type === 'multiple' ? 'Multiple answer' : 'Single answer';
    el.qDifficultyTag.textContent = q.difficulty;
    el.questionText.textContent = q.question;
    el.questionHint.textContent = q.type === 'multiple'
      ? 'Select every option you believe is correct, then lock in.'
      : 'Choose one option.';

    el.optionsContainer.classList.toggle('is-multi', q.type === 'multiple');
    el.optionsContainer.innerHTML = '';

    q.options.forEach((optionText, i) => {
      const btn = document.createElement('button');
      btn.className = 'option';
      btn.type = 'button';
      btn.dataset.value = optionText;

      const marker = document.createElement('span');
      marker.className = 'option-marker';
      marker.textContent = String.fromCharCode(65 + i); // A, B, C, D

      const label = document.createElement('span');
      label.textContent = optionText;

      btn.appendChild(marker);
      btn.appendChild(label);
      btn.addEventListener('click', () => handleOptionClick(optionText, btn, q.type));
      el.optionsContainer.appendChild(btn);
    });

    el.btnSubmit.disabled = true;
    el.btnSubmit.querySelector('span').textContent = 'Lock in answer';

    updateProgressDot(index, 'is-current');
    resetTimer();
  }

  function handleOptionClick(value, btnEl, type) {
    if (state.locked) return;

    if (type === 'single') {
      state.selected = new Set([value]);
      el.optionsContainer.querySelectorAll('.option').forEach(o => o.classList.remove('is-selected'));
      btnEl.classList.add('is-selected');
    } else {
      if (state.selected.has(value)) {
        state.selected.delete(value);
        btnEl.classList.remove('is-selected');
      } else {
        state.selected.add(value);
        btnEl.classList.add('is-selected');
      }
    }
    el.btnSubmit.disabled = state.selected.size === 0;
  }

  /* ---------------------------------------------------------
     Timer
  --------------------------------------------------------- */

  function resetTimer() {
    clearInterval(state.timer.intervalId);
    state.timer.remaining = TIME_PER_QUESTION;
    renderTimer();
    state.timer.intervalId = setInterval(() => {
      state.timer.remaining -= 1;
      renderTimer();
      if (state.timer.remaining <= 0) {
        clearInterval(state.timer.intervalId);
        submitAnswer({ timedOut: true });
      }
    }, 1000);
  }

  function renderTimer() {
    const pct = Math.max(0, (state.timer.remaining / TIME_PER_QUESTION) * 100);
    el.timerFill.style.width = `${pct}%`;
    el.timerReadout.textContent = `${Math.max(0, state.timer.remaining)}s`;
    el.timerFill.classList.remove('is-warning', 'is-danger');
    if (state.timer.remaining <= 5) el.timerFill.classList.add('is-danger');
    else if (state.timer.remaining <= 10) el.timerFill.classList.add('is-warning');
  }

  /* ---------------------------------------------------------
     Submitting an answer + scoring
  --------------------------------------------------------- */

  let submitMode = 'answer'; // 'answer' | 'advance'

  el.btnSubmit.addEventListener('click', () => {
    if (submitMode === 'answer') {
      submitAnswer({ timedOut: false });
    } else {
      const isLast = state.currentIndex === state.questions.length - 1;
      if (isLast) {
        finishQuiz();
      } else {
        submitMode = 'answer';
        startQuestion(state.currentIndex + 1);
      }
    }
  });

  function submitAnswer({ timedOut }) {
    if (state.locked) return;
    state.locked = true;
    clearInterval(state.timer.intervalId);

    const q = state.questions[state.currentIndex];
    const rules = SCORING[state.settings.mode];
    const timeTaken = TIME_PER_QUESTION - Math.max(0, state.timer.remaining);
    const selected = state.selected;

    let delta = 0;
    let wasFullyCorrect = false;

    if (q.type === 'single') {
      const pick = [...selected][0];
      const isCorrect = pick !== undefined && q.correctSet.has(pick);
      wasFullyCorrect = isCorrect;
      delta = isCorrect ? rules.singleCorrect : rules.singleWrong;

      if (isCorrect && rules.speedBonus && !timedOut) {
        const remaining = state.timer.remaining;
        if (remaining > 15) delta += 2;
        else if (remaining >= 5) delta += 1;
      }
    } else {
      // multiple-answer scoring
      const correctSet = q.correctSet;
      const pickedWrong = [...selected].filter(v => !correctSet.has(v));
      const pickedCorrectCount = [...selected].filter(v => correctSet.has(v)).length;
      const allCorrectSelected = pickedCorrectCount === correctSet.size && pickedWrong.length === 0;

      wasFullyCorrect = allCorrectSelected;

      if (allCorrectSelected) {
        delta = rules.multiAllCorrect;
        if (rules.speedBonus && !timedOut) {
          const remaining = state.timer.remaining;
          if (remaining > 15) delta += 2;
          else if (remaining >= 5) delta += 1;
        }
      } else if (pickedWrong.length > 0 && rules.multiAnyWrongPenalty !== 0) {
        // strict mode: any wrong option selected -> flat penalty
        delta = rules.multiAnyWrongPenalty;
      } else {
        // standard mode (no penalty rules) or strict mode with zero wrong
        // picks but not all correct ones selected -> partial credit
        delta = pickedCorrectCount * rules.multiPartialPerOption;
      }
    }

    state.score += delta;

    state.answers.push({
      question: q.question,
      category: q.category,
      type: q.type,
      options: q.options,
      correctSet: new Set(q.correctSet),
      selected: new Set(selected),
      delta,
      wasFullyCorrect,
      timeTaken,
      timedOut
    });

    revealAnswer(q, delta, wasFullyCorrect);
  }

  function revealAnswer(q, delta, wasFullyCorrect) {
    el.optionsContainer.querySelectorAll('.option').forEach(btn => {
      const val = btn.dataset.value;
      btn.classList.add('is-locked');
      if (q.correctSet.has(val)) {
        btn.classList.add('is-correct-reveal');
      } else if (state.selected.has(val)) {
        btn.classList.add('is-wrong-reveal');
      }
    });

    el.runningScore.textContent = state.score;
    updateProgressDot(state.currentIndex, wasFullyCorrect ? 'is-correct' : 'is-incorrect');

    const isLast = state.currentIndex === state.questions.length - 1;
    el.btnSubmit.disabled = false;
    el.btnSubmit.querySelector('span').textContent = isLast
      ? `See results (${delta >= 0 ? '+' : ''}${delta})`
      : `Next question (${delta >= 0 ? '+' : ''}${delta})`;

    submitMode = 'advance';
  }

  /* ---------------------------------------------------------
     Results screen
  --------------------------------------------------------- */

  function finishQuiz() {
    const total = state.questions.length;
    const correctCount = state.answers.filter(a => a.wasFullyCorrect).length;
    const incorrectCount = total - correctCount;
    const avgTime = state.answers.reduce((sum, a) => sum + a.timeTaken, 0) / total;

    const maxPossiblePerQuestion = state.questions.map(q =>
      q.type === 'single' ? SCORING[state.settings.mode].singleCorrect : SCORING[state.settings.mode].multiAllCorrect
    );
    const maxPossible = maxPossiblePerQuestion.reduce((a, b) => a + b, 0);
    const percent = maxPossible > 0 ? Math.round((state.score / maxPossible) * 100) : 0;
    const clampedPercent = Math.max(0, Math.min(100, percent));

    el.resultsScoreDisplay.innerHTML = `${state.score}<span class="results-score-max">/ ${maxPossible}</span>`;
    el.statPercent.textContent = `${clampedPercent}%`;
    el.statCorrect.textContent = correctCount;
    el.statIncorrect.textContent = incorrectCount;
    el.statAvgTime.textContent = `${avgTime.toFixed(1)}s`;

    let message, eyebrow;
    if (clampedPercent >= 85) {
      message = 'Excellent. That\u2019s a command of the material, not a guess.';
      eyebrow = 'ASSESSMENT COMPLETE — EXCELLENT';
    } else if (clampedPercent >= 60) {
      message = 'Good work. A few gaps to close, but the foundation is solid.';
      eyebrow = 'ASSESSMENT COMPLETE — GOOD WORK';
    } else {
      message = 'Keep practicing. Review what slipped, then come back for another pass.';
      eyebrow = 'ASSESSMENT COMPLETE — KEEP PRACTICING';
    }
    el.resultsMessage.textContent = message;
    el.resultsEyebrow.textContent = eyebrow;

    renderMarksheet();
    showScreen('results');
  }

  function renderMarksheet() {
    el.marksheetBody.innerHTML = '';
    state.answers.forEach((a, i) => {
      const row = document.createElement('div');
      row.className = 'mark-row';

      const num = document.createElement('span');
      num.className = 'mark-row-num';
      num.textContent = String(i + 1).padStart(2, '0');

      const text = document.createElement('span');
      text.className = 'mark-row-text';
      text.textContent = a.question;
      text.title = a.question;

      const delta = document.createElement('span');
      delta.className = 'mark-row-delta ' + (a.delta > 0 ? 'is-positive' : a.delta < 0 ? 'is-negative' : 'is-zero');
      delta.textContent = `${a.delta > 0 ? '+' : ''}${a.delta}`;

      row.appendChild(num);
      row.appendChild(text);
      row.appendChild(delta);
      el.marksheetBody.appendChild(row);
    });
  }

  /* ---------------------------------------------------------
     Review screen
  --------------------------------------------------------- */

  el.btnReview.addEventListener('click', () => {
    renderReview();
    showScreen('review');
  });

  el.btnBackResults.addEventListener('click', () => showScreen('results'));

  function renderReview() {
    el.reviewList.innerHTML = '';
    state.answers.forEach((a, i) => {
      const item = document.createElement('div');
      item.className = 'review-item ' + (a.wasFullyCorrect ? 'was-correct' : 'was-incorrect');

      const q = document.createElement('p');
      q.className = 'review-item-q';
      q.textContent = `${i + 1}. ${a.question}`;
      item.appendChild(q);

      const yourRow = document.createElement('div');
      yourRow.className = 'review-item-row';
      const yourLabel = document.createElement('span');
      yourLabel.className = 'label';
      yourLabel.textContent = 'Your answer';
      const yourValue = document.createElement('span');
      yourValue.className = 'value';
      if (a.selected.size > 0) {
        [...a.selected].forEach((val, idx) => {
          const span = document.createElement('span');
          span.className = a.correctSet.has(val) ? 'value correct' : 'value incorrect';
          span.textContent = val;
          yourValue.appendChild(span);
          if (idx < a.selected.size - 1) {
            yourValue.appendChild(document.createTextNode(', '));
          }
        });
      } else {
        yourValue.textContent = a.timedOut ? 'No answer — time expired' : 'No answer';
        yourValue.classList.add('incorrect');
      }
      yourRow.appendChild(yourLabel);
      yourRow.appendChild(yourValue);
      item.appendChild(yourRow);

      if (!a.wasFullyCorrect) {
        const correctRow = document.createElement('div');
        correctRow.className = 'review-item-row';
        const correctLabel = document.createElement('span');
        correctLabel.className = 'label';
        correctLabel.textContent = 'Correct answer';
        const correctValue = document.createElement('span');
        correctValue.className = 'value correct';
        correctValue.textContent = [...a.correctSet].join(', ');
        correctRow.appendChild(correctLabel);
        correctRow.appendChild(correctValue);
        item.appendChild(correctRow);
      }

      const metaRow = document.createElement('div');
      metaRow.className = 'review-item-row';
      const metaLabel = document.createElement('span');
      metaLabel.className = 'label';
      metaLabel.textContent = 'Time taken';
      const metaValue = document.createElement('span');
      metaValue.className = 'value';
      metaValue.textContent = `${a.timeTaken}s · ${a.category}`;
      metaRow.appendChild(metaLabel);
      metaRow.appendChild(metaValue);
      item.appendChild(metaRow);

      el.reviewList.appendChild(item);
    });
  }

  /* ---------------------------------------------------------
     Retry
  --------------------------------------------------------- */

  el.btnRetry.addEventListener('click', () => {
    showScreen('setup');
  });

  /* ---------------------------------------------------------
     Init
  --------------------------------------------------------- */

  loadCategories();
  updateModeNote();

})();
