import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { attachInputDriver } from '../src/lib/input-driver.ts';
import { installFakeChrome, type FakeChrome } from './helpers/fake-chrome.ts';

const PAGE = '<html><head><title>P</title></head><body><button>Go</button></body></html>';
let chrome: FakeChrome | null = null;
afterEach(() => {
  chrome?.restore();
  chrome = null;
});

describe('input driver', () => {
  test('clicks and types through the debugger as trusted input', async () => {
    chrome = installFakeChrome({ pages: { 'https://a.test/': PAGE }, startUrl: 'https://a.test/' });
    const driver = await attachInputDriver(1);
    assert.equal(driver.mode, 'debugger');
    assert.equal(chrome.attached, true);

    await driver.click(40, 50);
    await driver.insertText('kettle');
    await driver.pressKey('Enter');

    // Setup commands such as Page.enable aside, every action is trusted input.
    const input = chrome.debuggerCommands.filter((c) => c.method.startsWith('Input.'));
    const methods = input.map((c) => c.method);
    assert.deepEqual(methods, [
      'Input.dispatchMouseEvent',
      'Input.dispatchMouseEvent',
      'Input.dispatchMouseEvent',
      'Input.insertText',
      'Input.dispatchKeyEvent',
      'Input.dispatchKeyEvent',
    ]);
    const press = input[1]?.params as { type: string; x: number; y: number; button: string; clickCount: number };
    assert.deepEqual(press, { type: 'mousePressed', x: 40, y: 50, button: 'left', clickCount: 1 });
    const enter = input[4]?.params as { type: string; key: string; windowsVirtualKeyCode: number };
    assert.equal(enter.type, 'keyDown');
    assert.equal(enter.key, 'Enter');
    assert.equal(enter.windowsVirtualKeyCode, 13);

    await driver.detach();
    assert.equal(chrome.attached, false);
  });

  test('falls back to DOM mode when the tab cannot be attached', async () => {
    chrome = installFakeChrome({ pages: { 'https://a.test/': PAGE }, startUrl: 'https://a.test/', debuggerAttachFails: true });
    const driver = await attachInputDriver(1);
    assert.equal(driver.mode, 'dom');
    await driver.click(1, 1); // no throw, no command
    assert.equal(chrome.debuggerCommands.length, 0);
    await driver.detach();
  });

  test('reports when the user dismisses the debugging bar', async () => {
    chrome = installFakeChrome({ pages: { 'https://a.test/': PAGE }, startUrl: 'https://a.test/' });
    const driver = await attachInputDriver(1);
    let detached = 0;
    driver.onDetached(() => detached++);
    chrome.fireDetach();
    assert.equal(detached, 1);
    assert.equal(driver.mode, 'dom', 'after a detach the driver stops sending commands');
  });
});
