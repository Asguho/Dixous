import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Dixous, UnexpectedResponseError } from '../dist/index.js';
import { RateLimitedError, memoryPauseStore, rateLimit } from '../dist/rate-limit.js';

const tooManyRequests = (headers = {}) => new Response('slow down', { status: 429, headers });

// Answers each request with the next response in line and records when it was sent.
const client = (extension, ...responses) => {
  const sent = [];
  const api = Dixous.create({
    extensions: [extension],
    fetch: async request => { sent.push({ url: request.url, at: Date.now() }); return responses.shift() ?? new Response('ok'); },
  });
  return { api, sent };
};

const recordingStore = () => {
  const pauses = [];
  return { pauses, remainingMs: () => 0, pause: (key, ms) => { pauses.push({ key, ms }); } };
};

test('a 429 is returned unchanged and holds later requests to the same host', async () => {
  const { api, sent } = client(rateLimit({ defaultPauseMs: 50 }), tooManyRequests());

  const limited = api.request('https://api.example.com/a');
  assert.equal((await limited.response()).status, 429);
  await assert.rejects(limited.text(), UnexpectedResponseError);

  const started = Date.now();
  assert.equal(await api.request('https://api.example.com/b').text(), 'ok');
  assert.ok(sent.at(-1).at - started >= 45, 'waited for the pause');
});

test('match() still sees the 429', async () => {
  const { api } = client(rateLimit({ defaultPauseMs: 1 }), tooManyRequests());
  const result = await api.request('https://api.example.com/').match({ 429: operation => operation.text() });
  assert.equal(result, 'slow down');
});

test('pauses for Retry-After in seconds or as an HTTP date, else the default', async () => {
  const store = recordingStore();
  const { api } = client(
    rateLimit({ store, defaultPauseMs: 123 }),
    tooManyRequests({ 'retry-after': '7' }),
    tooManyRequests({ 'retry-after': new Date(Date.now() + 60_000).toUTCString() }),
    tooManyRequests(),
    tooManyRequests({ 'retry-after': 'soon' }),
  );
  for (let i = 0; i < 4; i++) await api.request('https://api.example.com/').response();

  assert.deepEqual(store.pauses.map(({ key }) => key), Array(4).fill('api.example.com'));
  assert.equal(store.pauses[0].ms, 7000);
  assert.ok(store.pauses[1].ms > 58_000 && store.pauses[1].ms <= 60_000);
  assert.equal(store.pauses[2].ms, 123);
  assert.equal(store.pauses[3].ms, 123);
});

test('a shared store pauses other clients, and only for the same host', async () => {
  const store = memoryPauseStore();
  const first = client(rateLimit({ store, defaultPauseMs: 50 }), tooManyRequests());
  const second = client(rateLimit({ store }));
  await first.api.request('https://api.example.com/').response();

  const started = Date.now();
  await second.api.request('https://other.example.com/').response();
  assert.ok(second.sent.at(-1).at - started < 40, 'other host was not paused');

  await second.api.request('https://api.example.com/').response();
  assert.ok(second.sent.at(-1).at - started >= 45, 'same host waited');
});

test('rejects without sending when the pause is longer than maxWaitMs', async () => {
  const store = { remainingMs: () => 10_000, pause() {} };
  const { api, sent } = client(rateLimit({ store, maxWaitMs: 5_000 }));

  await assert.rejects(api.request('https://api.example.com/').response(), error =>
    error instanceof RateLimitedError && error.remainingMs === 10_000);
  assert.equal(sent.length, 0);
});

test('aborting while paused rejects with the abort reason without sending', async () => {
  const store = memoryPauseStore();
  store.pause('api.example.com', 10_000);
  const { api, sent } = client(rateLimit({ store }));
  const controller = new AbortController();

  const pending = api.request('https://api.example.com/', { signal: controller.signal }).response();
  controller.abort(new Error('gave up'));
  await assert.rejects(pending, { message: 'gave up' });
  assert.equal(sent.length, 0);
});

test('other statuses do not pause', async () => {
  const store = recordingStore();
  const { api } = client(rateLimit({ store }), new Response('down', { status: 503 }));
  await api.request('https://api.example.com/').response();
  assert.deepEqual(store.pauses, []);
});
