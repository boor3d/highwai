// Scores the prompt reader against test/rubric-prompts.csv (edit the expected scores there).
//   node test/rubric-eval.js [--set check|tune|all] [--models haiku,sonnet] [--runs 2] [--save file] [--old <old out dir>]
// Each run costs one small call per prompt on your Claude plan.
const fs = require('fs'), path = require('path'), os = require('os');
const root = path.join(__dirname, '..');
const arg = (n, d) => { const i = process.argv.indexOf('--' + n); return i < 0 ? d : process.argv[i + 1]; };
const { askClaude } = require(path.join(root, 'out/harness/claude.js'));
const { locate } = require(path.join(root, 'out/harness/locate.js'));
const cur = require(path.join(root, 'out/rubric.js'));
const KEYS = ['coding', 'agentic', 'visual', 'reasoning', 'speed', 'vague', 'risk'];

function load(set) {
  const split = (l) => [...l.matchAll(/("([^"]|"")*"|[^,]*)(,|$)/g)].map((m) => m[1].replace(/^"|"$/g, '').replace(/""/g, '"'));
  return fs.readFileSync(path.join(__dirname, 'rubric-prompts.csv'), 'utf8').trim().split('\n').slice(1).map(split)
    .map((c) => ({ set: c[0], prompt: c[1], want: Object.fromEntries(KEYS.map((k, i) => [k, Number(c[i + 2])])) }))
    .filter((x) => set === 'all' || x.set === set);
}
const readers = arg('models', 'haiku').split(',').map((m) => ({ name: `new · ${m}`, model: m, lib: cur }));
if (arg('old')) readers.unshift(...arg('models', 'haiku').split(',').map((m) => ({ name: `old · ${m}`, model: m, lib: require(path.resolve(arg('old'), 'rubric.js')) })));
const prompts = load(arg('set', 'all')), runs = Number(arg('runs', 2));

(async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'rubric-'));
  const bin = locate('claude', '');
  const jobs = [];
  for (let r = 0; r < runs; r++) for (const p of prompts) for (const rd of readers) jobs.push({ p, rd, r });
  const out = [];
  await Promise.all(Array.from({ length: 6 }, async () => {
    for (let j; (j = jobs.shift()); ) {
      const t = Date.now();
      try {
        const got = j.rd.lib.parseRubric(await askClaude(bin, j.rd.model, j.rd.lib.rubricPrompt(j.p.prompt), cwd, 30000));
        out.push({ reader: j.rd.name, prompt: j.p.prompt, set: j.p.set, run: j.r, ms: Date.now() - t, want: j.p.want, got: got && Object.fromEntries(Object.entries(got.needs).map(([k, v]) => [k, Math.round(v * 3)])) });
      } catch (e) { out.push({ reader: j.rd.name, prompt: j.p.prompt, set: j.p.set, run: j.r, error: e.message }); }
    }
  }));
  if (arg('save')) fs.writeFileSync(arg('save'), JSON.stringify(out));
  const med = (a) => a.sort((x, y) => x - y)[Math.floor(a.length / 2)];
  for (const rd of readers) {
    const mine = out.filter((o) => o.reader === rd.name), good = mine.filter((o) => o.got);
    const cells = (ks) => good.flatMap((o) => ks.filter((k) => k in o.got).map((k) => Math.abs(o.got[k] - o.want[k])));
    const stat = (ks) => { const c = cells(ks); return c.length ? `exact ${Math.round((100 * c.filter((d) => !d).length) / c.length)}%  avg miss ${(c.reduce((a, b) => a + b, 0) / c.length).toFixed(2)}  off by 2+: ${c.filter((d) => d > 1).length}/${c.length}` : '-'; };
    let same = 0, n = 0;
    for (const p of prompts) { const rs = good.filter((o) => o.prompt === p.prompt); for (let i = 1; i < rs.length; i++) for (const k of KEYS) if (k in rs[0].got) { n++; same += rs[i].got[k] === rs[0].got[k]; } }
    console.log(`\n${rd.name}  (${mine.length - good.length} failed)\n  old five needs: ${stat(KEYS.slice(0, 5))}\n  all seven:      ${stat(KEYS)}\n  same score when asked again: ${n ? Math.round((100 * same) / n) : '-'}%   median ${(med(good.map((o) => o.ms)) / 1000).toFixed(1)}s`);
    console.log('  avg miss by need: ' + KEYS.filter((k) => good[0] && k in good[0].got).map((k) => { const c = good.map((o) => o.got[k] - o.want[k]); return `${k} ${(c.reduce((a, b) => a + Math.abs(b), 0) / c.length).toFixed(2)} (${(c.reduce((a, b) => a + b, 0) / c.length).toFixed(1).replace(/^(?!-)/, '+')})`; }).join('  '));
  }
  if (process.argv.includes('--misses')) for (const o of out.filter((o) => o.got && !o.reader.startsWith('old') && o.run === 0)) { const d = KEYS.filter((k) => o.got[k] !== o.want[k]).map((k) => `${k} ${o.want[k]}→${o.got[k]}`); if (d.length) console.log(`  [${o.reader}] ${o.prompt.slice(0, 52)}: ${d.join(', ')}`); }
})();
