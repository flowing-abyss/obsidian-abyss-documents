import { JSDOM } from 'jsdom';
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

test('companion choices support keyboard selection without double-activating buttons', (t) => {
  const dom = new JSDOM(
    `<div class="cards">
      <div data-choice="a" class="selected">A</div>
      <div data-choice="b">B</div>
      <button data-choice="c">C</button>
    </div>`,
    { runScripts: 'outside-only' },
  );
  const { window } = dom;
  t.after(() => window.close());
  // Keep the connection pending so the helper queues events locally.
  window.WebSocket = class {
    static OPEN = 1;
    readyState = 0;
  };
  const script = new URL('../skills/brainstorming/scripts/helper.js', import.meta.url);
  window.eval(readFileSync(script, 'utf8'));
  const choices = window.document.querySelectorAll('[data-choice]');
  const [first, second, button] = choices;
  const clicks = [];
  for (const choice of choices) {
    choice.addEventListener('click', () => {
      clicks.push(choice.dataset.choice);
      window.toggleSelect(choice);
    });
  }
  const press = (target, key, repeat = false) =>
    target.dispatchEvent(new window.KeyboardEvent('keydown', { key, repeat, bubbles: true }));

  assert.equal(second.tabIndex, 0);
  assert.equal(second.getAttribute('role'), 'button');
  assert.equal(first.getAttribute('aria-pressed'), 'true');
  press(second, 'Enter');
  assert.equal(first.getAttribute('aria-pressed'), 'false');
  assert.equal(second.getAttribute('aria-pressed'), 'true');
  press(first, ' ');
  press(first, ' ', true);
  press(button, 'Enter');
  assert.deepEqual(clicks, ['b', 'a']);
  assert.equal(window.selectedChoice, 'a');
});
