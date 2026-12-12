import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import vm from 'node:vm';
import { createRequire } from 'node:module';

function fixture() {
  const debug = new EventEmitter();
  let active = false;
  let timeout;
  debug.attach = () => { active = true; };
  debug.isAttached = () => active;
  debug.detach = () => { active = false; };
  debug.sendCommand = async (method) => assert.equal(method, 'Network.enable');
  const file = new URL('../src/main/image-diagnostics.js', import.meta.url);
  const module = {};
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), {
    module, require: createRequire(file), URL, process,
    setTimeout(fn, ms) { assert.equal(ms, 300000); timeout = fn; },
    clearTimeout() {},
  });
  const send = (name, data) => debug.emit('message', {}, 'Network.' + name, { requestId: 'r', ...data });
  const image = (id) => send('requestWillBeSent', {
    requestId: id, type: 'Image', timestamp: 1,
    request: { url: 'https://sensitive.example/private?sig=PRIVATE', headers: { Cookie: 'PRIVATE' } },
  });
  return { debug, send, image, capture: module.exports.createCapture(debug), expire: () => timeout() };
}

test('image metrics only: no URL, cookies, headers or untrusted error text; timings are bounded', async () => {
  const { capture, image, send, debug } = fixture();
  await capture.start();
  send('requestWillBeSent', { type: 'Fetch', request: { url: 'https://sensitive.example' } });
  image('r');
  send('responseReceived', { timestamp: 1.121, response: {
    connectionId: 23, connectionReused: true, protocol: 'h2', status: 200, headers: { private: 'PRIVATE' },
    timing: { requestTime: 1.01, sendStart: 3, sendEnd: 4, receiveHeadersStart: 99, receiveHeadersEnd: 100 },
  } });
  send('loadingFinished', { timestamp: 1.12, encodedDataLength: 500 });
  image('r');
  send('loadingFailed', { timestamp: 2, errorText: 'https://sensitive.example' });
  capture.stop('manual');
  image('ignored');
  const rows = capture.report.rows;
  assert.equal(rows.length, 2);
  assert.equal(rows[0].protocol, 'h2');
  assert.equal(rows[0].beforeSendMs, 13);
  assert.equal(rows[0].waitMs, 95);
  assert.equal(rows[0].downloadMs, 10);
  assert.equal(rows[1].error, 'other');
  assert.doesNotMatch(JSON.stringify(rows), /private|sensitive|cookie|https:/i);
  assert(!debug.isAttached());
  assert.equal(debug.listenerCount('message'), 0);
});

test('diagnostics stop on timeout, limit, debugger detach or attach conflict', async () => {
  for (const reason of ['timeout', 'limit', 'detached']) {
    const { capture, image, debug, expire } = fixture();
    await capture.start();
    if (reason === 'timeout') expire();
    if (reason === 'limit') {
      for (let i = 0; i < 501; i++) image(String(i));
      assert.equal(capture.report.rows.length, 500);
    }
    if (reason === 'detached') debug.emit('detach');
    assert.equal(capture.report.stopped, reason);
    assert.equal(debug.listenerCount('message'), 0);
    assert.equal(debug.listenerCount('detach'), 0);
  }
  const { capture, debug } = fixture();
  debug.attach();
  await assert.rejects(capture.start(), /busy/);
  assert(debug.isAttached());
});
