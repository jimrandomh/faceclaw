// Pins the Teleprompter's speech-to-script tracker: tokenization, the fuzzy
// word matcher, and the position tracking under realistic partial-transcript
// streams (replace semantics), including misrecognitions, ad-libs, skipped
// sentences and repeated phrases.
const test = require("node:test");
const assert = require("node:assert/strict");

const tracker = require("../.test-build/app/apps/teleprompter/script-tracker.js");

const SCRIPT = `Good evening, everyone. Thank you for coming tonight.

Four score and seven years ago our fathers brought forth on this continent
a new nation, conceived in liberty, and dedicated to the proposition that
all men are created equal.

Now we are engaged in a great civil war, testing whether that nation, or any
nation so conceived and so dedicated, can long endure. We are met on a great
battle-field of that war.

We have come to dedicate a portion of that field, as a final resting place
for those who here gave their lives that that nation might live.`;

/** Word index of the first occurrence of a normalized key, from `from`. */
function wordAt(script, key, from = 0) {
  const index = script.words.indexOf(key, from);
  assert.notEqual(index, -1, `script has ${key}`);
  return index;
}

/**
 * Feed an utterance the way a streaming recognizer delivers it: a growing
 * partial after every word, then the final. Returns the tracker position.
 */
function speak(t, utterance) {
  const words = utterance.split(/\s+/);
  for (let i = 1; i <= words.length; i++) {
    t.feed(words.slice(0, i).join(" "));
  }
  t.feed(utterance);
  return t.position;
}

test("tokenizeScript separates display tokens from trackable words", () => {
  const script = tracker.tokenizeScript("Hello, world — it's 2026.\nNext line");
  assert.deepEqual(
    script.tokens.map((token) => token.text),
    ["Hello,", "world", "—", "it's", "2026.", "Next", "line"],
  );
  assert.deepEqual(script.words, ["hello", "world", "its", "2026", "next", "line"]);
  assert.equal(script.tokens[2].wordIndex, -1);
  assert.equal(script.tokens[5].paragraph, 1);
  assert.deepEqual(script.wordTokens, [0, 1, 3, 4, 5, 6]);
});

test("withinOneEdit accepts single slips and rejects more", () => {
  assert.ok(tracker.withinOneEdit("conceived", "conceived"));
  assert.ok(tracker.withinOneEdit("conceived", "concieved") === false, "transposition is two edits");
  assert.ok(tracker.withinOneEdit("liberty", "libery"));
  assert.ok(tracker.withinOneEdit("liberty", "libertyy"));
  assert.ok(tracker.withinOneEdit("liberty", "libarty"));
  assert.ok(!tracker.withinOneEdit("liberty", "library"));
  assert.ok(tracker.withinOneEdit("nation", "notion"), "one substitution");
});

test("follows a clean read-through, word by word", () => {
  const script = tracker.tokenizeScript(SCRIPT);
  const t = new tracker.ScriptTracker(script.words);
  assert.equal(t.position, 0);
  // A lone first word is not enough evidence to move.
  t.feed("Good");
  assert.equal(t.position, 0);
  t.feed("Good evening");
  assert.equal(t.position, 2);
  speak(t, "Good evening everyone thank you for coming tonight");
  assert.equal(t.position, wordAt(script, "four"));
  speak(t, "Four score and seven years ago our fathers brought forth on this continent");
  assert.equal(t.position, wordAt(script, "a", wordAt(script, "continent")));
});

test("tolerates misrecognized and ad-libbed words", () => {
  const script = tracker.tokenizeScript(SCRIPT);
  const t = new tracker.ScriptTracker(script.words);
  t.anchor(wordAt(script, "four"));
  // "score" heard as "scored", "fathers" as "father's", plus an inserted "um".
  speak(t, "for scored and seven years ago um our father's brought forth");
  assert.equal(t.position, wordAt(script, "on"));
});

test("a partial last word counts as a prefix of the next script word", () => {
  const script = tracker.tokenizeScript(SCRIPT);
  const t = new tracker.ScriptTracker(script.words);
  t.anchor(wordAt(script, "four"));
  t.feed("four score and seven years ago our fath");
  assert.equal(t.position, wordAt(script, "brought"));
});

test("catches up when the speaker skips a sentence", () => {
  const script = tracker.tokenizeScript(SCRIPT);
  const t = new tracker.ScriptTracker(script.words);
  t.anchor(wordAt(script, "four"));
  speak(t, "Now we are engaged in a great civil war");
  assert.equal(t.position, wordAt(script, "testing"));
});

test("prefers the occurrence nearest the current position for repeated phrases", () => {
  const script = tracker.tokenizeScript(SCRIPT);
  const t = new tracker.ScriptTracker(script.words);
  // "that nation" appears in paragraphs 3 and 4; anchored in paragraph 4 it
  // should pick the later one.
  const laterThat = wordAt(script, "gave");
  t.anchor(laterThat);
  speak(t, "their lives that that nation might live");
  assert.equal(t.position, script.words.length);
});

test("does not move on transcripts that match nothing nearby", () => {
  const script = tracker.tokenizeScript(SCRIPT);
  const t = new tracker.ScriptTracker(script.words);
  t.anchor(wordAt(script, "four"));
  assert.equal(speak(t, "hang on let me find my glasses"), wordAt(script, "four"));
});

test("manual anchoring re-bases the search window", () => {
  const script = tracker.tokenizeScript(SCRIPT);
  const t = new tracker.ScriptTracker(script.words, { ahead: 10, back: 5 });
  // Far outside the window from position 0.
  speak(t, "final resting place for those who here gave");
  assert.equal(t.position, 0);
  t.anchor(wordAt(script, "final"));
  speak(t, "final resting place for those who here gave");
  assert.equal(t.position, wordAt(script, "their"));
});

// A longer script, for getting lost in.
const TALK = `Welcome to the workshop. Today I want to show you three small machines that changed how our town works.

The first machine is a water pump. It was built by two sisters in a garage, from parts of an old washing machine.
Every morning it lifts four hundred liters of water up the hill, and it has never once broken down.

The second machine is a clock. Nobody knows who made it. It hangs above the bakery door, and it runs exactly
seven minutes late, which is why everybody here is always seven minutes late as well.

The third machine is my favorite. It is a printing press, and children use it after school to publish their own newspaper.
Last month the front page was about a missing cat, and the cat came home the very same evening.

So what do these machines have in common? They are small, they are cheap, and somebody cared enough to keep them running.
Thank you for listening, and please try the printing press on your way out.`;

const follow = (text) => {
  const script = tracker.tokenizeScript(text);
  return { script, t: new tracker.ScriptTracker(script.words) };
};
/** An utterance as it streams in and is finished; every position on the way. */
function say(t, utterance) {
  const words = utterance.split(/\s+/), path = [];
  for (let i = 1; i <= words.length; i++) { t.feed(words.slice(0, i).join(" ")); path.push(t.position); }
  t.feed(utterance, true);
  return path;
}
const after = (script, phrase) => {
  const keys = tracker.transcriptKeys(phrase);
  const at = script.words.findIndex((_, i) => keys.every((key, k) => script.words[i + k] === key));
  assert.notEqual(at, -1, phrase);
  return at + keys.length;
};

test("a whole talk is followed to its end without ever running ahead or falling behind", () => {
  const { script, t } = follow(TALK);
  let said = 0;
  for (const sentence of TALK.split(/(?<=[.?])\s+/)) {
    const words = sentence.split(/\s+/);
    for (let i = 1; i <= words.length; i++) {
      t.feed(words.slice(0, i).join(" "), i === words.length);
      said++;
      assert.ok(Math.abs(t.position - said) <= 1, `said ${said}, at ${t.position}`);
    }
  }
  assert.equal(t.position, script.words.length);
});

test("a recognizer that gets every fifth word wrong is still followed closely", () => {
  const { script, t } = follow(TALK);
  const spoken = TALK.split(/\s+/).map((word, i) => (i % 5 === 3 ? ["banana", "", "of the"][i % 3] : word));
  for (let start = 0; start < spoken.length; start += 13) {
    for (let end = start + 1; end <= Math.min(start + 13, spoken.length); end++) {
      t.feed(spoken.slice(start, end).join(" "), end === start + 13);
      assert.ok(Math.abs(t.position - end) <= 5, `said ${end}, at ${t.position}`);
    }
  }
  assert.ok(script.words.length - t.position <= 1);
});

test("the first word of the next sentence already counts", () => {
  const { script, t } = follow(TALK);
  say(t, "Welcome to the workshop");
  t.feed("Today");
  assert.equal(t.position, after(script, "workshop today"));
});

test("words of one's own move nothing, and the script is picked up again after them", () => {
  const { script, t } = follow(TALK);
  say(t, "The first machine is a water pump");
  const before = t.position;
  say(t, "and by the way that is my sister sitting over there in the second row she hates it when I do this to her");
  assert.ok(Math.abs(t.position - before) <= 2, `moved ${t.position - before}`);
  say(t, "It was built by two sisters in a garage");
  assert.equal(t.position, after(script, "sisters in a garage"));
});

test("skipping a paragraph is noticed within a few words", () => {
  const { script, t } = follow(TALK);
  say(t, "Welcome to the workshop. Today I want to show you three small machines");
  const path = say(t, "The third machine is my favorite. It is a printing press");
  assert.equal(t.position, after(script, "It is a printing press"));
  assert.ok(path[5] >= after(script, "third machine is my favorite"), `positions ${path}`);
});

test("one or two chance words far away never pull it there", () => {
  const { script, t } = follow(TALK);
  say(t, "Welcome to the workshop. Today I want to show you");
  const before = t.position;
  for (const chance of ["the cat", "printing press", "seven minutes", "a missing", "machines are small they"]) {
    say(t, chance);
    assert.ok(Math.abs(t.position - before) <= 8, `${chance}: ${before} to ${t.position}`);
  }
  assert.ok(script.words.length > 150);
});

test("a repeated phrase in the script doesn't make it jump to the other one", () => {
  const { script, t } = follow(TALK);
  t.anchor(after(script, "bakery door"));
  const path = say(t, "and it runs exactly seven minutes late which is why everybody here is always seven minutes late as well");
  // "and it" says too little to move on; the word after them catches up.
  path.reduce((last, position) => { assert.ok(position >= last && position - last <= 3, `${path}`); return position; });
  assert.equal(t.position, after(script, "late as well"));
});

test("going back to say a paragraph again is followed", () => {
  const { script, t } = follow(TALK);
  say(t, "The first machine is a water pump. It was built by two sisters in a garage, from parts of an old washing machine.");
  say(t, "Sorry, once more.");
  say(t, "The first machine is a water pump. It was built by two sisters");
  assert.equal(t.position, after(script, "built by two sisters"));
});

test("a recognizer changing its mind doesn't make it twitch backwards", () => {
  const { t } = follow(TALK);
  t.feed("Welcome to the workshop today I");
  const before = t.position;
  t.feed("Welcome to the workshop today");
  t.feed("Welcome to the workshop");
  assert.equal(t.position, before);
});

test("silence and noise move nothing", () => {
  const { t } = follow(TALK);
  say(t, "Welcome to the workshop");
  const before = t.position;
  for (const nothing of ["", " ", "...", "—", "[noise]", "um", "uh uh"]) t.feed(nothing, true);
  assert.equal(t.position, before);
});

test("a line back by hand isn't undone by the rest of what is being said", () => {
  const { script, t } = follow(TALK);
  t.feed("Welcome to the workshop today I want to show you three small");
  t.anchor(4);
  t.feed("Welcome to the workshop today I want to show you three small machines");
  assert.equal(t.position, 4);
  t.feed("Welcome to the workshop today I want to show you three small machines today I want to show");
  assert.equal(t.position, after(script, "I want to show"));
});

test("words written together and said apart match, and the other way around", () => {
  const { script, t } = follow("Our battle-field report covers every setup we use in the class room today");
  say(t, "our battle field report covers every set up we use");
  assert.equal(t.position, after(script, "setup we use"));
  say(t, "in the classroom today");
  assert.equal(t.position, script.words.length);
});

const FARSI = `سلام به همه. خیلی خوشحالم که امروز اینجا هستم و می‌خواهم درباره‌ی شهرمان صحبت کنم.
اولین دستگاه یک پمپ آب است که دو خواهر آن را در گاراژ ساختند.
دومین دستگاه یک ساعت قدیمی است که بالای در نانوایی آویزان است و همیشه ۷ دقیقه دیر کار می‌کند.
سومین دستگاه را بیشتر از همه دوست دارم، چون کودکان با آن روزنامه‌ی خودشان را چاپ می‌کنند.`;

test("Farsi is followed, however the recognizer spells it", () => {
  const { script, t } = follow(FARSI);
  // Arabic ye and kaf, no joiners, no vowel marks, words apart that are written together.
  say(t, "سلام به همه خيلي خوشحالم كه امروز اينجا هستم");
  assert.equal(t.position, after(script, "امروز اینجا هستم"));
  say(t, "و می خواهم درباره ی شهرمان صحبت کنم");
  assert.equal(t.position, after(script, "صحبت کنم"));
  say(t, "سومین دستگاه را بیشتر از همه دوست دارم چون کودکان");
  assert.equal(t.position, after(script, "چون کودکان"));
  t.anchor(after(script, "آویزان است"));
  say(t, "و همیشه 7 دقیقه دیر کار میکند");
  assert.equal(t.position, after(script, "می‌کند"));
  const before = t.position;
  say(t, "ببخشید یک لحظه صبر کنید لطفا");
  assert.ok(Math.abs(t.position - before) <= 1);
});

test("one spelling for every way to write a word", () => {
  for (const [a, b] of [["كتاب", "کتاب"], ["علي", "علی"], ["مُحَمَّد", "محمد"], ["می‌روم", "میروم"], ["آب", "اب"], ["۱۲۳", "123"], ["٤٥", "45"],
    ["café", "CAFE"], ["“don’t”", "dont"], ["چرا؟", "چرا"], ["ســلام،", "سلام"]]) {
    assert.equal(tracker.normalizeWord(a), tracker.normalizeWord(b), a);
  }
  assert.equal(tracker.normalizeWord("Привет!"), "привет");
  assert.equal(tracker.normalizeWord("…"), "");
});

test("scripts without spaces are followed by the character", () => {
  const { script, t } = follow("今天我想给大家介绍三台小机器。第一台是水泵。");
  assert.equal(script.tokens[1].joined, true);
  say(t, "今天我想给大家介绍");
  assert.equal(t.position, 9);
});

const { layOutScript } = require("../.test-build/app/apps/teleprompter/script-layout.js");
const pace = require("../.test-build/app/apps/teleprompter/reading-time.js");
/** Ten pixels a character. */
const lay = (text, width = 200) => layOutScript(tracker.tokenizeScript(text), width, (piece) => Array.from(piece).length * 10);
const seen = (line) => [...line.words].sort((a, b) => a.x - b.x).map((word) => word.text).join(" ");

test("lines fit, never overlap, and know their first word", () => {
  const { lines, wordLines } = lay(TALK);
  for (const { words } of lines) {
    const sorted = [...words].sort((a, b) => a.x - b.x);
    sorted.forEach((word, i) => {
      assert.ok(word.x >= 0 && word.x + word.width <= 200);
      if (i) assert.equal(word.x, sorted[i - 1].x + sorted[i - 1].width + 10);
    });
  }
  wordLines.forEach((line, word) => assert.ok(lines[line].firstWord <= word && (lines[line + 1]?.firstWord ?? Infinity) > word, String(word)));
});

test("blank lines show as one, and a word wider than the line is cut", () => {
  const { lines, wordLines } = lay("one\n\n\n\ntwo\nthree");
  assert.deepEqual(lines.map(seen), ["one", "", "two", "three"]);
  assert.deepEqual(wordLines, [0, 2, 3]);
  assert.deepEqual(lay("a " + "x".repeat(45)).lines.map(seen), ["a", "x".repeat(20), "x".repeat(20), "x".repeat(5)]);
  assert.deepEqual(lay(" \n ").lines, []);
});

test("the time left goes by the speaker's own pace once there is one", () => {
  const speaker = new pace.SpeakingPace();
  assert.equal(speaker.wordsPerMinute(140), 140);
  for (let i = 0; i <= 60; i++) speaker.at(i, i * 600);
  assert.equal(Math.round(speaker.wordsPerMinute(140)), 100);
  // A pause, a skip and going back say nothing about it.
  speaker.at(61, 60 * 600 + 60_000);
  speaker.at(150, 60 * 600 + 60_600);
  speaker.at(20, 60 * 600 + 61_200);
  assert.equal(Math.round(speaker.wordsPerMinute(140)), 100);
  assert.deepEqual([1, 100, 140, 160, 1400].map((words) => pace.readingTimeLabel(words, 140)), ["10 s", "50 s", "1 min", "1 min", "10 min"]);
});
