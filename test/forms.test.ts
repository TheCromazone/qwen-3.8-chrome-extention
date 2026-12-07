/**
 * Forms built the way real ones are: the native input hidden behind a styled
 * label, ARIA radios, answer cards that are plain divs, the same "Yes / No"
 * under every question, facts in a table and a chart drawn as a picture.
 * The agent can only act on what the index lists and the text says.
 */
import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { extractReadableText } from '../src/content/extract.ts';
import { formatElements, indexInteractiveElements } from '../src/content/elements.ts';
import { reachable } from '../src/content/actions.ts';
import { handleCommand, type Located } from '../src/content/page-agent.ts';
import type { ActionResult } from '../src/content/actions.ts';
import { withDom, type DomHandle } from './helpers/dom.ts';
import { present } from './helpers/present.ts';

let handle: DomHandle | null = null;
afterEach(() => {
  handle?.restore();
  handle = null;
});

const page = (body: string) => `<html><head><title>Form</title></head><body><main>${body}</main></body></html>`;
const index = (h: DomHandle) => indexInteractiveElements(h.document);
const click = (ref: number) => handleCommand({ command: 'act', action: { kind: 'click', ref } }) as Promise<ActionResult>;

describe('choices the page draws itself', () => {
  test('a radio hidden behind its label is listed, and clicking it checks it', async () => {
    handle = withDom(page(`
      <label class="opt"><input type="radio" name="plan" value="a" style="opacity:0">Basic</label>
      <input type="radio" name="plan" value="b" id="pro" style="display:none"><label for="pro">Pro</label>`));
    const [basic, pro] = index(handle);
    assert.deepEqual([basic?.role, basic?.name, basic?.value], ['radio', 'Basic', 'unchecked']);
    assert.deepEqual([pro?.role, pro?.name, pro?.value], ['radio', 'Pro', 'unchecked']);

    assert.equal((await click(present(pro, 'pro').ref)).ok, true);
    assert.equal(present(handle.document.querySelector<HTMLInputElement>('#pro'), '#pro').checked, true);
    assert.equal(index(handle)[1]?.value, 'checked', 'the next observation shows the choice');
  });

  test('an input with nothing to click in its place stays out', () => {
    handle = withDom(page('<input type="checkbox" style="display:none"><button>Go</button>'));
    assert.deepEqual(index(handle).map((el) => el.name), ['Go']);
  });

  test('ARIA state is reported: checked, selected, pressed, expanded', () => {
    handle = withDom(page(`
      <div role="radio" aria-checked="true">May</div>
      <div role="checkbox" aria-checked="mixed">All</div>
      <div role="tab" aria-selected="true">Details</div>
      <button aria-pressed="false">Bold</button>
      <button aria-expanded="true">Menu</button>`));
    assert.deepEqual(index(handle).map((el) => el.value), ['checked', 'partly checked', 'selected', 'not pressed', 'expanded']);
  });

  test('a div that only has a pointer cursor is listed as clickable, with the state its class names', () => {
    handle = withDom(page(`
      <div class="card option--selected" style="cursor:pointer">Cedar Loft</div>
      <div class="card not-selected" style="cursor:pointer">Pine Lodge</div>
      <div style="cursor:pointer">A box around <button>a real button</button></div>
      <label style="cursor:pointer"><input type="checkbox">Remember me</label>`));
    const listed = index(handle).map((el) => `${el.role} ${el.name}${el.value ? ` (${el.value})` : ''}`);
    assert.deepEqual(listed, ['clickable Cedar Loft (selected)', 'clickable Pine Lodge', 'button a real button', 'checkbox Remember me (unchecked)']);
  });

  test('a click on the label of a disabled input is refused, not reported as done', async () => {
    handle = withDom(page('<label><input type="radio" disabled style="opacity:0">Sold out</label>'));
    const [option] = index(handle);
    assert.equal(option?.disabled, true);
    const result = await click(present(option, 'option').ref);
    assert.equal(result.ok, false);
    assert.match(result.detail, /disabled, so it was not clicked/);
    const where = (await handleCommand({ command: 'locate', target: { ref: 1 } })) as Located;
    assert.equal(where.ok && where.disabled, true);
  });
});

describe('which question an option answers', () => {
  const QUESTIONS = page(`
    <fieldset><legend>Do you have a passport?</legend>
      <label><input type="radio" name="q1">Yes</label><label><input type="radio" name="q1">No</label></fieldset>
    <p id="q2">Do you need a visa?</p>
    <div role="radiogroup" aria-labelledby="q2"><div role="radio" aria-checked="false">Yes</div><div role="radio" aria-checked="false">No</div></div>
    <div class="q"><p><b>3.</b> Have you travelled before?</p>
      <div><label><input type="radio" name="q3">Yes</label><label><input type="radio" name="q3">No</label></div></div>
    <div class="q">Are you over 18? <label><input type="radio" name="q4">Yes</label><label><input type="radio" name="q4">No</label></div>
    <label><input type="checkbox" name="terms">I agree to the terms</label>`);

  test('from a legend, an ARIA group, or the text just above the first option', () => {
    handle = withDom(QUESTIONS);
    const groups = index(handle).map((el) => el.group);
    assert.deepEqual(groups, [
      'Do you have a passport?', 'Do you have a passport?',
      'Do you need a visa?', 'Do you need a visa?',
      '3. Have you travelled before?', '3. Have you travelled before?',
      'Are you over 18?', 'Are you over 18?',
      undefined,
    ]);
  });

  test('the listing names each question once, above its options', () => {
    handle = withDom(QUESTIONS);
    const listing = formatElements(index(handle));
    // jsdom has no layout, so everything is also flagged offscreen.
    assert.match(listing, /Options for "Do you need a visa\?":\n {2}\[3\] radio "Yes" \[offscreen, value="unchecked"\]\n {2}\[4\] radio "No"/);
    assert.equal(listing.match(/Options for/g)?.length, 4);
    assert.match(listing, /\n\[9\] checkbox "I agree to the terms"/, 'an option with no question is not indented');
  });

  test("a checkbox's hidden twin of the same name does not make it a question", () => {
    handle = withDom(page('<p>Some unrelated paragraph.</p><input type="hidden" name="news" value="0"><label><input type="checkbox" name="news" value="1">Newsletter</label>'));
    assert.deepEqual(index(handle).map((el) => [el.name, el.group]), [['Newsletter', undefined]]);
  });

  test('the last option of one question is not taken for the heading of the next', () => {
    handle = withDom(page(`
      <label><input type="radio" name="a">Yes</label><label><input type="radio" name="a">No</label>
      <label><input type="radio" name="b">Yes</label><label><input type="radio" name="b">No</label>`));
    assert.deepEqual(index(handle).map((el) => el.group), [undefined, undefined, undefined, undefined]);
  });
});

describe('what the text says about tables and pictures', () => {
  test('a table row is one line, and an empty cell keeps its column', () => {
    handle = withDom(page(`<table>
      <tr><th>Venue</th><th>Capacity</th><th>Price</th></tr>
      <tr><td>Harbor Hall</td><td>60</td><td>$1,800</td></tr>
      <tr><td>Pine Lodge</td><td></td><td>$900</td></tr>
      <tr><td></td><td></td><td></td></tr></table>`));
    assert.equal(extractReadableText(handle.document), 'Venue | Capacity | Price\nHarbor Hall | 60 | $1,800\nPine Lodge | | $900');
  });

  test('answer labels and buttons do not run together', () => {
    handle = withDom(page('<p>Pick one</p><label><input type="radio">Yes</label><label><input type="radio">No</label><button>Back</button><button>Next</button>'));
    assert.equal(extractReadableText(handle.document), 'Pick one\nYes\nNo\nBack\nNext');
  });

  test('a picture big enough to be content leaves a line where it is; an icon and a linked thumbnail do not', () => {
    handle = withDom(page(`
      <p>Rainfall</p><img id="chart" alt="" src="c.png"><p>After</p>
      <img id="described" alt="Floor plan of level 2" src="p.png">
      <img id="icon" alt="" src="i.png"><a href="/x"><img id="thumb" alt="" src="t.png"></a>
      <canvas id="plot" aria-label="Sales by month"></canvas>`));
    const size = (id: string, width: number, height: number) => {
      present(handle!.document.getElementById(id), id).getBoundingClientRect = () => ({ width, height, top: 0, bottom: height, left: 0, right: width }) as DOMRect;
    };
    size('chart', 520, 270);
    size('described', 400, 300);
    size('icon', 24, 24);
    size('thumb', 300, 200);
    size('plot', 600, 300);
    assert.equal(
      extractReadableText(handle.document),
      'Rainfall\n[image with no text description]\nAfter\n[image: "Floor plan of level 2"]\n[canvas graphic: "Sales by month"]',
    );
  });
});

describe('whether a click would land', () => {
  test('an element with something else on top of its centre is not reachable', () => {
    handle = withDom(page('<button id="next">Next</button><div id="banner">Accept cookies</div>'));
    const next = present(handle.document.getElementById('next'), '#next');
    const banner = present(handle.document.getElementById('banner'), '#banner');
    const doc = handle.document as Document & { elementFromPoint: (x: number, y: number) => Element | null };
    doc.elementFromPoint = () => banner;
    assert.equal(reachable(next, 10, 10), false);
    doc.elementFromPoint = () => next;
    assert.equal(reachable(next, 10, 10), true);
  });

  test('an input parked off the page is clicked through its label, near the left edge where the box is drawn', async () => {
    handle = withDom(page('<input type="checkbox" id="t"><label for="t" id="l">I agree to the <a href="/terms">terms and conditions</a></label>'));
    const box = (left: number, width: number, height: number) => () => ({ left, right: left + width, top: 40, bottom: 40 + height, width, height }) as DOMRect;
    present(handle.document.getElementById('t'), '#t').getBoundingClientRect = box(-9999, 13, 13);
    present(handle.document.getElementById('l'), '#l').getBoundingClientRect = box(100, 300, 20);
    const [terms] = index(handle);
    assert.deepEqual([terms?.role, terms?.value], ['checkbox', 'unchecked']);
    const where = (await handleCommand({ command: 'locate', target: { ref: 1 }, scroll: false })) as Located;
    assert.deepEqual(where.ok && where.center, { x: 114, y: 50 }, 'not the middle of the label, where the link is');
  });

  test('a label is reachable through the invisible input that covers it', () => {
    handle = withDom(page('<label id="l"><input id="i" type="radio" style="opacity:0">Yes</label>'));
    const doc = handle.document as Document & { elementFromPoint: (x: number, y: number) => Element | null };
    doc.elementFromPoint = () => handle!.document.getElementById('i');
    assert.equal(reachable(present(handle.document.getElementById('l'), '#l'), 5, 5), true);
  });
});
