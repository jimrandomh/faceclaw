const test = require('node:test');
const assert = require('node:assert/strict');
const { loader } = require('./helpers/load-typescript.cjs');
const { choicePrompt } = loader({}, {})('app/apps/terminal/choice-prompt.ts');

const HIDDEN = false, VISIBLE = true;
/** A drawing of a screen, with the blank rows a terminal has under it. */
const screen = (text) => [...text.replace(/^\n/, '').split('\n'), '', ''];
const prompt = (text, cursor = HIDDEN) => choicePrompt(screen(text), cursor);
const choiceIn = (text, cursor) => prompt(text, cursor)?.choice ?? null;
const asks = (text, cursor) => choiceIn(text, cursor) !== null;

const PERMISSION = `
● I will run the tests first.

 Bash command
   npm test

 Do you want to proceed?
 ❯ 1. Yes
   2. Yes, and don't ask again for npm test
   3. No

 Esc to cancel · Tab to amend · ctrl+e to explain`;

const TRUST = `
 Do you trust the files in this folder?
 /home/me/project

 ❯ Yes, I trust this folder
   No, exit

 Enter to confirm · Esc to cancel`;

test('numbered choices, wherever the pointer is', () => {
  assert.equal(choiceIn(PERMISSION), 1);
  assert.equal(choiceIn(PERMISSION.replace('❯ 1.', '  1.').replace('  2.', '❯ 2.')), 2);
  assert.equal(choiceIn(PERMISSION.replace('❯ 1.', '  1.').replace('  3.', '❯ 3.')), 3);
});

test('choices without numbers, wherever the pointer is', () => {
  assert.equal(choiceIn(TRUST), 1);
  assert.equal(choiceIn(TRUST.replace('❯ Yes', '  Yes').replace('  No', '❯ No')), 2);
});

test('the pointer of another agent, whose keys start in the column of the choices', () => {
  assert.ok(asks(`
  Would you like to run the following command?

› 1. Yes, proceed (y)
  2. No, and say what to do differently (esc)

  Press enter to confirm or esc to cancel`));
});

test('choices that wrap or carry a description, with a divider among them', () => {
  assert.ok(asks(`
Which database should it use?

❯ 1. Postgres, because the rest of the services on this host already talk to
     one and it is backed up every night
  2. SQLite
     One file, nothing to run
────────────────────────────────
  3. Something else

Enter to select · Tab/Arrow keys to navigate · Esc to cancel`));
  assert.ok(asks(`
 Start in which mode?

 ❯ Careful, which asks before every command
     that it wants to run
   Fast

 Enter to confirm · Esc to cancel`));
});

test('a question in a box', () => {
  assert.ok(asks(`
╭───────────────────────────╮
│ Do you want to proceed?   │
│ ❯ 1. Yes                  │
│   2. No                   │
╰───────────────────────────╯
 Esc to cancel`));
});

test('a shell prompt that looks like the pointer', () => {
  for (const cursor of [HIDDEN, VISIBLE]) {
    // Starship: a line of its own above the prompt, and blank lines between commands.
    assert.equal(asks(`
~/project on main
❯ ./deploy.sh
  Uploading to staging
  Esc to cancel`, cursor), false, 'a command still running');
    assert.equal(asks(`
~/project on main
❯ ./deploy.sh
  Uploading to staging

  Esc to cancel`, cursor), false, 'with a blank line before the keys');
    assert.equal(asks(`
❯ ./deploy.sh
  Uploading to staging
  Esc to cancel`, cursor), false, 'without the line above');
    assert.equal(asks(`
❯ ./deploy.sh
Press Esc to cancel
Done

~/project on main
❯`, cursor), false, 'finished, at an empty prompt');
    assert.equal(asks(`
❯ ./deploy.sh
  Uploading to staging

  Esc to cancel`, cursor), false, 'laid out just like a list, but at the left edge');
    assert.equal(asks('❯ echo Esc to cancel', cursor), false, 'typed');
  }
});

test('an answered question still on the screen above a prompt', () => {
  for (const cursor of [HIDDEN, VISIBLE]) {
    for (const prompt of ['❯', '❯ git status', '› ', '$', '$ git status', 'me@host ~ %', '$ echo Esc to cancel', '  2 files changed']) {
      assert.equal(asks(`${PERMISSION}\n${prompt}`, cursor), false, prompt);
      assert.equal(asks(`${TRUST}\n\n~/project on main\n${prompt}`, cursor), false, prompt);
    }
  }
});

test('output that quotes a question', () => {
  assert.equal(asks(`$ tail -f agent.log${PERMISSION}`, VISIBLE), false, 'a command leaves the cursor showing');
  assert.equal(asks(`$ cat agent.log${PERMISSION}\nmore of the log`), false);
  assert.equal(asks(PERMISSION.replaceAll('\n', '\n> ')), false, 'as a quotation');
});

test('parts of a question', () => {
  assert.equal(asks(PERMISSION.replace(/ Esc.*/, '')), false, 'no keys');
  assert.equal(asks(PERMISSION.replace(' Esc', '\n\n\n Esc')), false, 'keys far below');
  assert.equal(asks(PERMISSION.replace(/ {3}2\.[^]*3\. No/, '')), false, 'one choice');
  assert.equal(asks(PERMISSION.replace('❯ 1.', '❯ 7.')), false, 'numbers that do not follow');
  assert.equal(asks(PERMISSION.replace('   2.', '  2.')), false, 'columns that do not line up');
  assert.equal(asks('press enter to confirm\n❯ hello'), false, 'the keys stand under the choices');
  assert.equal(asks(''), false);
});

test('an agent at work, or waiting for words', () => {
  assert.equal(asks('✻ Thinking… (esc to interrupt)\n\n❯ \n  ? for shortcuts'), false);
  assert.equal(asks('❯ fix the bug\n\n✻ Working… (esc to interrupt)'), false);
});

// As Claude Code 2.1.358 draws it, with the line it keeps over a question.
const SEVERAL = `
✻ Working
────────────────────────────────
  Ask · Parts

  Which parts should I build?
  ❯ 1. [ ] Search
           Find items by name
    2. [ ] Export
           Save the list as a file
    3. [ ] Type something else
       Submit

  ↑/↓ to navigate · space to toggle · esc to cancel`;
const ON_SUBMIT = SEVERAL.replace('❯ 1.', '  1.').replace('       Submit', '  ❯    Submit').replace('space to toggle', 'enter to confirm');

test('a question with several answers, down to the row that submits them', () => {
  assert.equal(choiceIn(SEVERAL), 1);
  assert.equal(choiceIn(SEVERAL.replace('❯ 1.', '  1.').replace('  3.', '❯ 3.')), 3);
  assert.equal(choiceIn(ON_SUBMIT), 4);
  assert.equal(choiceIn(ON_SUBMIT.replace('something else\n', 'something else\n           and more of it\n')), 4, 'under text that wraps');
  assert.equal(choiceIn(ON_SUBMIT.replace('❯    Submit', '❯  Submit')), null, 'not in the column of the texts');
  assert.deepEqual([prompt(SEVERAL).isNumbered, prompt(ON_SUBMIT).isNumbered], [true, false]);
});

test('the text of a question leaves out the highlight and what is above the line over it', () => {
  const { text } = prompt(SEVERAL);
  assert.equal(prompt(ON_SUBMIT).text, text);
  assert.equal(prompt(SEVERAL.replace('✻', '✶')).text, text);
  assert.notEqual(prompt(SEVERAL.replace('build?', 'delete?')).text, text);
  assert.notEqual(prompt(SEVERAL.replace('1. [ ]', '1. [x]')).text, text);
  // A line among the choices is not the one over the question.
  const divided = (question, pointer) => prompt(`
────────────────────────────────
 ${question}
 ${pointer === 1 ? '❯' : ' '} 1. Yes
   2. No
────────────────────────────────
 ${pointer === 3 ? '❯' : ' '} 3. Something else

 Esc to cancel`).text;
  assert.equal(divided('Run it?', 3), divided('Run it?', 1));
  assert.notEqual(divided('Run it?', 3), divided('Wipe it?', 3));
  const plain = (question) => prompt(`
 ${question}
   Yes
────────────────────────────────
 ❯ No
   Later

 Esc to cancel`).text;
  assert.notEqual(plain('Run it?'), plain('Wipe it?'));
  // With no line at all, everything on the screen counts.
  assert.notEqual(prompt(TRUST).text, prompt(TRUST.replace('/project', '/other')).text);
});

test('the row of the highlighted choice', () => {
  assert.equal(prompt(TRUST).row, TRUST.replace(/^\n/, '').split('\n').findIndex((line) => line.includes('❯')));
});
