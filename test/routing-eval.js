// Offline checks of the routing decision itself. No model calls, no network, no login.
//   npm run compile && node test/routing-eval.js [--lib <another build's out dir>] [--json]
// The readings come from test/rubric-prompts.csv, so this measures what happens after a prompt is read.
// "Points lost" is benchmark fit given up against the pick the same prompt gets in a new chat, × 100.
// Benchmarks here are made up (see fixture): they have the shape of the real ones, not their values.
const fs = require('fs'), path = require('path'), os = require('os');
const arg = (n, d) => { const i = process.argv.indexOf('--' + n); return i < 0 ? d : process.argv[i + 1]; };
const root = path.join(__dirname, '..');
const lib = path.resolve(arg('lib', path.join(root, 'out')));

// Keep the machine's own settings, benchmarks and learning out of it.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'routing-'));
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));
process.env.CODEX_HOME = process.env.XDG_CONFIG_HOME = process.env.XDG_STATE_HOME = tmp;
delete process.env.ARTIFICIAL_ANALYSIS_API_KEY;
const { Engine, defaultSettings } = require(path.join(lib, 'engine.js'));
const { Conversation } = require(path.join(lib, 'conversation.js'));
const { keywordReading } = require(path.join(lib, 'rubric.js'));
const KEYS = ['coding', 'agentic', 'visual', 'reasoning', 'speed', 'vague', 'risk'];

const split = (l) => [...l.matchAll(/("([^"]|"")*"|[^,]*)(,|$)/g)].map((m) => m[1].replace(/^"|"$/g, '').replace(/""/g, '"'));
const load = (file) => fs.readFileSync(path.join(__dirname, file), 'utf8').trim().split('\n').slice(1).map(split)
  .map((c) => ({ set: c[0], text: c[1], needs: Object.fromEntries(KEYS.map((k, i) => [k, Number(c[i + 2]) / 3])) }));
const prompts = load('rubric-prompts.csv');
/** For the word lists only: labelled before they were last changed, and not used to change them. */
const freshPrompts = load('routing-prompts.csv');

/** Short messages that really do continue the previous turn. */
const FOLLOW_UPS = ['ok do it', 'yes', 'yes please', 'go ahead', 'try again', 'keep going', 'continue', 'do the same for the other one', 'now the second one', 'sounds good, go for it', 'no, undo that', 'same thing again', 'the first option', 'and the other two?', 'option 2', 'why?'];

/** Made-up benchmarks: [name, intelligence at medium, tokens/s, seconds to answer, $ per task]. */
const fixture = () => {
  const M = [['Claude Fable 5', 60, 45, 14, 1.6], ['Claude Opus 5.5', 56, 60, 9, 0.9], ['Claude Sonnet 5', 49, 85, 6, 0.35], ['Claude Haiku 5', 38, 170, 2, 0.08],
    ['GPT-6.3 Astra', 59, 70, 12, 0.8], ['GPT-6.2 Astra', 55, 70, 12, 0.7], ['GPT-6.2 Sol', 51, 130, 5, 0.28], ['GPT-6.1 Terra', 46, 150, 4, 0.2], ['GPT-6.1 Sol', 48, 125, 5, 0.26],
    ['GPT-6 Astra', 51, 65, 12, 0.65], ['GPT-6 Sol', 44, 120, 5, 0.22], ['GPT-6 Luna', 37, 190, 2, 0.05], ['GPT-5.6 Luna', 31, 190, 2, 0.04]];
  const E = { Low: [-7, 0.4, 0.5], Medium: [0, 1, 1], High: [3, 2.2, 1.7], xHigh: [5, 4, 2.6], Max: [6, 8, 4.5] };
  return { fetchedAt: Date.now(), models: M.flatMap(([n, i, tps, t, c]) => Object.entries(E).map(([e, [di, ft, fc]]) => ({ id: n + e, name: `${n} (${e})`, slug: '', creator: '', intelligence: i + di, coding: null, agentic: null, tps, ttfat: t * ft, cost: c * fc }))) };
};

let n = 0;
function engine(bench, over = {}) {
  const dir = path.join(tmp, 's' + n++);
  fs.mkdirSync(dir);
  if (bench) fs.writeFileSync(path.join(dir, 'aa-benchmarks.json'), JSON.stringify(fixture()));
  const e = new Engine({ ...defaultSettings(), learning: false, explore: false, ...over }, dir);
  const byText = new Map([...prompts, ...freshPrompts].map((p) => [p.text, { needs: p.needs, source: 'ai', hits: 0 }]));
  e.reader.cached = (t) => byText.get(t); // the labels stand in for Haiku
  e.reader.read = async () => undefined;
  return e;
}
const keyOf = (r) => `${r.harness}:${r.model}@${r.effort}`;
const avg = (a) => a.reduce((x, y) => x + y, 0) / (a.length || 1);
const pct = (a) => Math.round(100 * avg(a.map(Number)));
let seed = 1;
const rand = () => ((seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) / 2 ** 32);

/** What each prompt gets in a new chat, and every option's fit for it. */
async function fresh(e) {
  const m = new Map();
  for (const p of [...prompts, ...freshPrompts]) {
    const d = await e.decide(p.text, 'auto', new Conversation(), tmp, { dryRun: true });
    m.set(p.text, { key: keyOf(d.d.route), util: new Map(d.cands.map((c) => [c.ckey, c.util])) });
  }
  return m;
}
const lostOf = (f, key) => 100 * Math.max(0, f.util.get(f.key) - (f.util.get(key) ?? 0));

const only = arg('only'); // 'words' or 'learn': just those checks
async function run(bench) {
  const out = {};
  const base = await fresh(engine(bench));

  if (only !== 'learn') {
  // 1. No AI reading in time: how good is the pick from word lists?
  for (const set of ['tune', 'check', 'fresh']) {
    const ps = [...prompts, ...freshPrompts].filter((p) => p.set === set);
    const e = engine(bench);
    e.reader.cached = () => undefined;
    const lost = [];
    for (const p of ps) lost.push(lostOf(base.get(p.text), keyOf((await e.decide(p.text, 'auto', new Conversation(), tmp, { dryRun: true })).d.route)));
    const miss = ps.flatMap((p) => { const k = keywordReading(p.text).needs; return KEYS.map((x) => Math.abs(k[x] - p.needs[x]) * 3); });
    out['words_' + set] = { lost: avg(lost), worst: Math.max(...lost), miss: avg(miss) };
  }

  if (only === 'words') return out;
  // 2. A new task after another one in the same chat: every ordered pair of prompts.
  const turn = async (e, text, c) => { const d = await e.decide(text, 'auto', c, tmp); c.record(d.d.route.harness, undefined, d.d.route, text, 'ok'); return d; };
  for (const learning of [false, true]) {
    const lost = [], same = [], asFollow = [];
    const e = engine(bench, { learning });
    for (const a of prompts) for (const b of prompts) {
      if (a === b) continue;
      const c = new Conversation();
      const first = base.get(a.text).key;
      const m = /^(\w+):(.+)@(\w+)$/.exec(first);
      c.record(m[1], undefined, e.resolvePick(first), a.text, 'ok');
      c.lastNeeds = a.needs;
      const d = await e.decide(b.text, 'auto', c, tmp, { dryRun: true });
      const key = keyOf(d.d.route);
      lost.push(lostOf(base.get(b.text), key));
      same.push(key === base.get(b.text).key);
      asFollow.push(d.d.how === 'follow-up');
    }
    out[learning ? 'switch_learning' : 'switch'] = { lost: avg(lost), worst: Math.max(...lost), over5: pct(lost.map((x) => x > 5)), same: pct(same), asFollowUp: pct(asFollow) };
  }

  // 3. Real follow-ups should stay on the model they follow.
  {
    const e = engine(bench, { learning: true });
    const kept = [];
    for (const a of prompts) for (const f of FOLLOW_UPS) {
      const c = new Conversation();
      c.record(e.resolvePick(base.get(a.text).key).harness, undefined, e.resolvePick(base.get(a.text).key), a.text, 'ok');
      c.lastNeeds = a.needs;
      kept.push(keyOf((await e.decide(f, 'auto', c, tmp, { dryRun: true })).d.route) === base.get(a.text).key);
    }
    out.followUps = { kept: pct(kept) };
  }

  }

  // 4. Learning. Each prompt opens a new chat; the user reacts by rating or by moving on.
  const learn = async (turns, react) => {
    const runs = [];
    for (let s = 1; s <= 5; s++) {
      seed = s * 7919;
      const e = engine(bench, { learning: true });
      const log = [];
      for (let i = 0; i < turns; i++) {
        const p = prompts[Math.floor(rand() * prompts.length)];
        const c = new Conversation();
        const d = await e.decide(p.text, 'auto', c, tmp);
        const key = keyOf(d.d.route);
        const r = react(p, key);
        log.push({ p, key, lost: lostOf(base.get(p.text), key), bad: r === 'bad' });
        if (r === 'bad') e.rate(c, false, d.rec);
        else e.emitAll(d.rec, [{ lane: d.rec.lane, good: true, weight: 0.25, signal: 'moved-on' }]);
      }
      runs.push(log);
    }
    return runs;
  };
  // 4a. Content with everything: nothing to learn, so picks should stay the best fit.
  const calm = (await learn(400, () => 'ok')).flatMap((l) => l.slice(-100));
  out.content = { lost: avg(calm.map((x) => x.lost)), worst: Math.max(...calm.map((x) => x.lost)), same: pct(calm.map((x) => x.key === base.get(x.p.text).key)) };
  // 4a'. One turn in ten disappoints, whichever model ran it: still nothing to learn about models.
  const noisy = (await learn(400, () => (rand() < 0.1 ? 'bad' : 'ok'))).flatMap((l) => l.slice(-100));
  out.noise = { lost: avg(noisy.map((x) => x.lost)), worst: Math.max(...noisy.map((x) => x.lost)) };
  // 4b. Dislikes one model on visual work: it should be dropped there, soon, and kept elsewhere.
  const isVisual = (p) => p.needs.visual >= 0.6;
  const tally = new Map();
  for (const p of prompts.filter(isVisual)) { const k = base.get(p.text).key.replace(/@.*/, ''); tally.set(k, (tally.get(k) ?? 0) + 1); }
  const hated = [...tally].sort((a, b) => b[1] - a[1])[0][0];
  const picky = await learn(200, (p, key) => (isVisual(p) && key.startsWith(hated + '@') ? 'bad' : 'ok'));
  const rest = picky.flatMap((l) => l.slice(-100)).filter((x) => !isVisual(x.p));
  out.picky = { badTurns: avg(picky.map((l) => l.filter((x) => x.bad).length)), otherLost: avg(rest.map((x) => x.lost)) };
  // 4c. Always moves visual work to a model Auto ranks lower: how many times before Auto follows?
  {
    const e = engine(bench, { learning: true });
    const want = 'gpt-6.1-terra';
    let moves = 0, other = [];
    seed = 42;
    for (let i = 0; i < 200; i++) {
      const p = prompts[Math.floor(rand() * prompts.length)];
      const c = new Conversation();
      let d = await e.decide(p.text, 'auto', c, tmp, { dryRun: true });
      if (isVisual(p) && d.d.route.model !== want) { moves++; d = await e.decide(p.text, 'codex:' + want, c, tmp); }
      else { d = await e.decide(p.text, 'auto', c, tmp); if (!isVisual(p) && i >= 100) other.push(lostOf(base.get(p.text), keyOf(d.d.route))); }
      e.emitAll(d.rec, [{ lane: d.rec.lane, good: true, weight: 0.25, signal: 'moved-on' }]);
    }
    out.moves = { byHand: moves, otherLost: avg(other) };
  }
  // 4d. Always wants xhigh on hard work: how many times must they ask?
  {
    const e = engine(bench, { learning: true });
    let asked = 0, hard = 0;
    seed = 42;
    for (let i = 0; i < 200; i++) {
      const p = prompts[Math.floor(rand() * prompts.length)];
      const c = new Conversation();
      let d = await e.decide(p.text, 'auto', c, tmp, { dryRun: true });
      const pin = p.needs.reasoning >= 0.6 && d.d.route.effort !== 'xhigh';
      if (p.needs.reasoning >= 0.6) hard++;
      if (pin) asked++;
      d = await e.decide(p.text, 'auto', c, tmp, pin ? { effort: 'xhigh' } : {});
      e.emitAll(d.rec, [{ lane: d.rec.lane, good: true, weight: 0.25, signal: 'moved-on' }]);
    }
    out.effort = { asked, hard };
  }
  return out;
}

(async () => {
  const res = { 'built-in estimates': await run(false), 'with benchmarks (made up)': await run(true) };
  if (process.argv.includes('--json')) return console.log(JSON.stringify(res, null, 1));
  const f = (x) => (typeof x === 'number' ? +x.toFixed(2) : x);
  for (const [name, r] of Object.entries(res)) {
    console.log(`\n${name}`);
    for (const [k, v] of Object.entries(r)) console.log('  ' + k.padEnd(16) + Object.entries(v).map(([a, b]) => `${a} ${f(b)}`).join('  '));
  }
})();
