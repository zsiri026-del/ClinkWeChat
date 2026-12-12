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
    setTimeout(fn, ms) { assert.equal(ms, 600000); timeout = fn; },
    clearTimeout() {},
  });
  const send = (name, data) => debug.emit('message', {}, 'Network.' + name, { requestId: 'r', ...data });
  const image = (id) => send('requestWillBeSent', {
    requestId: id, type: 'Image', timestamp: 1,
    request: { url: 'https://sensitive.example/private?sig=PRIVATE', headers: { Cookie: 'PRIVATE' } },
  });
  return { debug, send, image, capture: module.exports.createCapture(debug), expire: () => timeout() };
}

test('anonymous request metrics: no URL, cookies, headers or untrusted error text; timings are bounded', async () => {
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
      for (let i = 0; i < 3001; i++) image(String(i));
      assert.equal(capture.report.rows.length, 3000);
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

test('anonymous IDs separate changed queries; redirects, cache and errors are attributed', async () => {
  const { capture, send } = fixture();
  await capture.start();
  const request = (suffix, id = 'r', extra = {}) => send('requestWillBeSent', {
    requestId: id, type: 'Fetch', timestamp: 2,
    request: { method: 'GET', url: 'https://private.example/ticket/abc?sig=' + suffix }, ...extra,
  });
  const response = { status: 200, mimeType: 'image/png', protocol: 'h2',
    headers: { 'Cache-Control': 'no-store, max-age=12', ETag: 'PRIVATE' },
    timing: { requestTime: 2, sendStart: 1, sendEnd: 2, receiveHeadersStart: 502, receiveHeadersEnd: 504 } };
  request('PRIVATE');
  send('responseReceived', { timestamp: 2.51, response });
  send('dataReceived', { timestamp: 2.52, dataLength: 1200 });
  send('loadingFinished', { timestamp: 2.55, encodedDataLength: 1220 });
  request('PRIVATE');
  send('requestServedFromCache', {});
  send('responseReceived', { timestamp: 2.52, response });
  send('loadingFinished', { timestamp: 2.55, encodedDataLength: 0 });
  request('SECOND');
  request('THIRD','r',{ timestamp: 2.2, redirectResponse: {status:302} });
  send('loadingFailed', { timestamp: 2.6, errorText: 'net::ERR_TIMED_OUT' });
  request('FOURTH','pending',{type:'XHR'});
  await capture.stop('manual');
  const { rows, summary } = capture.report;
  assert.equal(rows.length, 5);
  assert.equal(rows[1].repeatOf, rows[0].id);
  assert.equal(rows[0].pathId, rows[2].pathId);
  assert.notEqual(rows[0].resourceId, rows[2].resourceId);
  assert.equal(rows[2].outcome,'redirect');
  assert.equal(rows[3].redirectFrom,rows[2].id);
  assert.equal(rows[3].error,'net::ERR_TIMED_OUT');
  assert.equal(rows[0].sendMs,1);
  assert.equal(rows[0].receiveHeadersMs,2);
  assert.equal(rows[0].firstChunkMs,520);
  assert.equal(rows[0].bodyBytes,1200);
  assert.equal(rows[0].cachePolicy.noStore,true);
  assert.equal(rows[0].cachePolicy.maxAgeSec,12);
  assert.equal(summary.medianWaitMs,500);
  assert.equal(summary.waitPct,90.9);
  assert.equal(summary.repeatGets,1);
  assert.equal(summary.cacheHits,1);
  assert.equal(summary.errors,1);
  assert.equal(summary.pending,1);
  assert.equal(summary.repeatNetwork,0);
  assert.doesNotMatch(JSON.stringify(capture.report), /private|SECOND|THIRD|FOURTH|ticket|sig=|https:|cookie/i);
});

test('a non-image request or an incomplete download is not a measured image', async () => {
  const { capture, image, send } = fixture();
  await capture.start();
  send('requestWillBeSent', { timestamp: 1, type:'XHR', request:{method:'POST',url:'https://example.test/',postData:'PRIVATE'} });
  send('responseReceived', { timestamp: 1.2,response:{status:503,mimeType:'text/plain'} });
  send('loadingFinished', { timestamp: 1.3,encodedDataLength:600 });
  image('unfinished');
  await capture.stop('timeout');
  assert.equal(capture.report.summary.requests,2);
  assert.equal(capture.report.summary.images,1);
  assert.equal(capture.report.summary.measuredImages,0);
  assert.equal(capture.report.summary.p50Ms,null);
  assert.equal(capture.report.summary.errors,1);
  assert.doesNotMatch(JSON.stringify(capture.report), /example|PRIVATE/i);
});
