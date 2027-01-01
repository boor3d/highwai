// Offline tests of routing and learning: npm test. No model calls, no login.
const test = require('node:test'), assert = require('node:assert'), fs = require('fs'), os = require('os'), path = require('path');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'routing-test-'));
process.env.CODEX_HOME = process.env.XDG_CONFIG_HOME = process.env.XDG_STATE_HOME = tmp;
delete process.env.ARTIFICIAL_ANALYSIS_API_KEY;
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const { Engine, defaultSettings } = require('../out/engine.js');
const { Conversation } = require('../out/conversation.js');
const { looksLikeFollowUp, keywordReading } = require('../out/rubric.js');
const { Store } = require('../out/learn/store.js');
const { V2_KEY } = require('../out/learn/pairs.js');

const needs = (coding, agentic, visual, reasoning, speed, vague = 0, risk = 0) =>
  Object.fromEntries(Object.entries({ coding, agentic, visual, reasoning, speed, vague, risk }).map(([k, v]) => [k, v / 3]));
const QUICK = needs(0, 0, 0, 0, 3);
const HARD_BUG = needs(3, 2, 0, 3, 0, 1, 1);
let n = 0;
/** An engine whose AI readings are the ones given. */
function engine(readings) {
  const dir = path.join(tmp, 's' + n++);
  const e = new Engine({ ...defaultSettings(), explore: false }, dir);
  e.reader.cached = () => undefined;
  e.reader.read = async (t) => (readings[t] ? { needs: readings[t], source: 'ai', hits: 0 } : undefined);
  return e;
}
const pick = (d) => `${d.d.route.model}@${d.d.route.effort}`;
/** A chat whose last turn was `text`. */
async function after(e, text) {
  const c = new Conversation();
  const d = await e.decide(text, 'auto', c, tmp);
  c.record(d.d.route.harness, undefined, d.d.route, text, 'ok');
  return { c, first: pick(d) };
}

test('a short new task in a chat is routed on its own needs', async () => {
  for (const bug of ['fix the race condition in the cache', 'orders vanish after a refresh']) {
    const e = engine({ 'what does -p do': QUICK, [bug]: HARD_BUG });
    const alone = pick(await e.decide(bug, 'auto', new Conversation(), tmp, { dryRun: true }));
    const { c, first } = await after(e, 'what does -p do');
    const d = await e.decide(bug, 'auto', c, tmp);
    assert.notStrictEqual(alone, first);
    assert.strictEqual(pick(d), alone, bug);
    assert.deepStrictEqual(c.lastNeeds, HARD_BUG);
  }
});

test('a real follow-up stays on the previous model', async () => {
  const e = engine({ 'find the deadlock in the worker pool': HARD_BUG });
  for (const f of ['ok do it', 'go ahead', 'yes please', 'try again', 'option 2', 'and the other two?']) {
    const { c, first } = await after(e, 'find the deadlock in the worker pool');
    const d = await e.decide(f, 'auto', c, tmp, { dryRun: true });
    assert.strictEqual(d.d.how, 'follow-up', f);
    assert.strictEqual(pick(d), first, f);
  }
});

test('a short prompt that could not be read stays put', async () => {
  const e = engine({ 'find the deadlock in the worker pool': HARD_BUG });
  const { c, first } = await after(e, 'find the deadlock in the worker pool');
  const d = await e.decide('orders vanish after a refresh', 'auto', c, tmp, { dryRun: true });
  assert.strictEqual(d.d.how, 'follow-up');
  assert.strictEqual(pick(d), first);
});

test('looksLikeFollowUp tells continuing from starting something new', () => {
  for (const t of ['ok', 'yes', 'go for it', 'make it blue', 'same for the footer', 'the second one', 'no, undo that']) assert.ok(looksLikeFollowUp(t), t);
  for (const t of ['orders vanish after a refresh', 'users get logged out at random', 'who owns this domain', 'next.js or remix for a blog']) assert.ok(!looksLikeFollowUp(t), t);
});

test('uneventful turns do not move the ranking away from the best fit', async () => {
  const e = engine({ task: needs(2, 1, 0, 1, 1) });
  const before = await e.decide('task', 'auto', new Conversation(), tmp);
  for (let i = 0; i < 150; i++) {
    const d = await e.decide('task', 'auto', new Conversation(), tmp);
    e.emitAll(d.rec, [{ lane: d.rec.lane, good: true, weight: 0.25, signal: 'moved-on' }]);
  }
  // Nothing was ever wrong with the pick, and nothing else earned a lift from it either.
  const other = (await e.decide('task', 'auto', new Conversation(), tmp, { dryRun: true })).cands.find((c) => c.info.id !== before.d.route.model);
  assert.ok(Math.abs(other.learned) < 0.3, `learned ${other.learned}`);
  const top = (await e.decide('task', 'auto', new Conversation(), tmp, { dryRun: true })).cands[0];
  assert.ok(top.learned < 0.4, `learned ${top.learned}`);
});

test('bad ratings still move similar work to another model', async () => {
  const e = engine({ task: needs(2, 1, 0, 1, 1) });
  const first = (await e.decide('task', 'auto', new Conversation(), tmp)).d.route.model;
  let turns = 0;
  for (; turns < 6; turns++) {
    const c = new Conversation();
    const d = await e.decide('task', 'auto', c, tmp);
    if (d.d.route.model !== first) break;
    e.rate(c, false, d.rec);
  }
  assert.ok(turns >= 1 && turns <= 4, `moved after ${turns} bad ratings`);
});

test('a snapshot from an older learning rule is rebuilt from the log', () => {
  const dir = path.join(tmp, 'old');
  fs.mkdirSync(dir);
  const x = [[3_100_001, 1]];
  const line = JSON.stringify({ type: 'reward', ts: Date.now(), decision: 'd', lane: 'l', key: V2_KEY, x, good: false, weight: 1, signal: 'rating' }) + '\n';
  fs.writeFileSync(path.join(dir, 'events.jsonl'), line);
  fs.writeFileSync(path.join(dir, 'model.json'), JSON.stringify({ offset: line.length, lanes: { [V2_KEY]: { n: 1, w: [[3_100_001, -9, 0.01, Date.now()]] } } }));
  const s = new Store(dir);
  const m = s.lane(V2_KEY).get(3_100_001, Date.now()).m;
  assert.ok(m < 0 && m > -1, `weight ${m}`);
  s.snapshot();
  assert.strictEqual(new Store(dir).lane(V2_KEY).get(3_100_001, Date.now()).m.toFixed(5), m.toFixed(5));
});

test('word lists place common kinds of request on the rubric', () => {
  const r = (t) => keywordReading(t).needs;
  assert.ok(r('upgrade the app from react 17 to 19 and fix what breaks').agentic > 0.9);
  assert.ok(r('our checkout sometimes charges people twice').reasoning > 0.9);
  assert.ok(r('delete all users who have not logged in for 2 years from the prod db').risk > 0.9);
  assert.ok(r('make the app faster').vague > 0.9);
  assert.ok(r('fix the typo in the footer').speed > 0.9);
  assert.ok(r('design a multi-tenant billing system').visual === 0);
});
