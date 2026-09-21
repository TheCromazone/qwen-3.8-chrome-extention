import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { humanizeStep } from '../src/lib/humanize.ts';

describe('humanizeStep', () => {
  test('names the element it acts on', () => {
    assert.deepEqual(humanizeStep('click', { ref: 3 }, 'Reply'), { title: 'Clicking "Reply"', verb: 'Clicking' });
    assert.deepEqual(humanizeStep('type_text', { ref: 1, text: 'kettle' }, 'Search the shop'), {
      title: 'Typing "kettle" into "Search the shop"',
      verb: 'Typing',
    });
    assert.deepEqual(humanizeStep('select_option', { ref: 2, value: 'Large' }, 'Size'), {
      title: 'Choosing "Large" in "Size"',
      verb: 'Choosing',
    });
  });

  test('falls back to the ref when the element has no name', () => {
    assert.equal(humanizeStep('click', { ref: 7 }).title, 'Clicking element 7');
  });

  test('names the site for navigation', () => {
    assert.deepEqual(humanizeStep('navigate', { url: 'https://www.kayak.com/flights' }), {
      title: 'Opening kayak.com',
      verb: 'Opening',
    });
    assert.equal(humanizeStep('open_tab', { url: 'https://google.com/travel' }).title, 'Opening google.com in a new tab');
  });

  test('covers every other tool', () => {
    assert.equal(humanizeStep('scroll', { direction: 'down' }).title, 'Scrolling down');
    assert.equal(humanizeStep('press_key', { key: 'Enter' }).title, 'Pressing Enter');
    assert.equal(humanizeStep('find_text', { text: 'checkout' }).title, 'Looking for "checkout"');
    assert.equal(humanizeStep('observe', {}).title, 'Reading the page');
    assert.equal(humanizeStep('wait', { ms: 2000 }).title, 'Waiting for the page');
    assert.equal(humanizeStep('take_screenshot', {}).title, 'Taking a screenshot');
    assert.equal(humanizeStep('list_tabs', {}).title, 'Checking open tabs');
    assert.equal(humanizeStep('switch_tab', { index: 2 }).title, 'Switching to tab 2');
    assert.equal(humanizeStep('get_transcript', {}).title, 'Reading the video transcript');
    assert.deepEqual(humanizeStep('finish', { summary: 'x' }), { title: 'Finishing up', verb: 'Finishing' });
    assert.equal(humanizeStep('mystery', {}).title, 'mystery');
  });

  test('keeps long text short', () => {
    const title = humanizeStep('type_text', { ref: 1, text: 'a'.repeat(80) }, 'Notes').title;
    assert.ok(title.length < 70, title);
    assert.match(title, /…/);
  });
});
