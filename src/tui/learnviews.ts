/** /why, /stats and the model table for the CLI, in the monochrome HUD style. */
import { AA_ATTRIBUTION, aaKey, ageText } from '../aa';
import { profile } from '../capabilities';
import { Decided, Engine } from '../engine';
import { Stats } from '../learn/stats';
import { allModels, pickId } from '../models';
import { whyData } from '../why';
import { badge, dim, faint, glyph, hair, light, mid, spaced, text, white, width } from './theme';

const pct = (p: number) => `${Math.round(p * 100)}%`.padStart(4);
const bar = (frac: number, cells = 14) => {
  const full = Math.round(Math.max(0, Math.min(1, frac)) * cells);
  return white('█'.repeat(full)) + hair('░'.repeat(cells - full));
};
const two = (x: number) => x.toFixed(2).replace(/^0/, '');
const rule = (n: number) => '─'.repeat(Math.max(0, n));
const DIM_ORDER = ['intelligence', 'coding', 'agentic', 'visual', 'speed'] as const;

export function benchmarkNote(e: Engine): string {
  const aa = e.benchmarks;
  if (aa) return `${dim(AA_ATTRIBUTION)} ${faint(`· ${aa.models.length} models · updated ${ageText(Date.now() - aa.fetchedAt)}`)}`;
  return aaKey()
    ? dim('Benchmarks: fetching from Artificial Analysis… built-in estimates until then')
    : `${dim('Benchmarks: built-in estimates.')} ${faint('Add a free Artificial Analysis key for real data:')} ${light('highwai aa-key')}`;
}

export function whyLines(dec: Decided | undefined, e: Engine): string[] {
  if (!dec) return [`  ${dim('No decision yet in this session.')}`];
  const r = dec.d.route;
  const out = ['', `  ${mid(spaced('why'))}   ${badge(`${glyph(r.harness)} ${r.model}${r.effort ? ' · ' + r.effort : ''}`)}`, `  ${text(dec.d.plain ?? dec.d.reason)}`, ''];
  const w = whyData(dec, e);
  if (!w) {
    out.push(`  ${dim(`Lane mode (${e.s.routingMode}): picked from the three lanes, without the rubric.`)}`, '');
    return out;
  }
  out.push(`  ${dim('The task')}${w.task ? `   ${light(w.task)}` : ''}  ${faint(w.readBy)}`);
  for (const n of w.needs) out.push(`  ${(n.level ? light : faint)(n.label.padEnd(15))}${bar(n.level / 3, 12)} ${n.level ? light(String(n.level)) : faint('0')}`);

  out.push('', `  ${dim('The options')}   ${faint('fit out of 100 · your feedback adds or takes points')}`);
  out.push(`  ${dim(`  ${'model'.padEnd(18)}${'effort'.padEnd(8)}${'fit'.padStart(4)}  ${'feedback'.padStart(8)}  ${'wait'.padStart(5)}  ${'usage'.padStart(6)}`)}`);
  for (const o of w.options) {
    const ink = o.chosen ? white : light;
    const wait = o.wait == null ? '–' : `${o.wait < 10 ? o.wait.toFixed(1) : Math.round(o.wait)}s`;
    const learned = Math.abs(o.learned) < 0.1 ? '–' : `${o.learned > 0 ? '+' : '−'}${Math.abs(o.learned).toFixed(1)}`;
    const usage = o.usage == null ? '–' : `${o.usage < 10 ? o.usage.toFixed(1) : Math.round(o.usage)}×`;
    out.push(`  ${o.chosen ? white('▸ ') : '  '}${ink(`${glyph(o.harness)} ${o.name}`.padEnd(18))}${(o.chosen ? light : dim)(o.effort.padEnd(8))}${ink(o.fit.toFixed(0).padStart(4))}  ${dim(learned.padStart(8))}  ${dim(wait.padStart(5))}  ${dim(usage.padStart(6))}`);
  }
  if (w.notes.length) out.push('', ...w.notes.map((n) => `  ${mid(n)}`));
  const off = Object.keys(e.unavailable());
  if (off.length) out.push(`  ${dim(`Not available to you, so set aside: ${off.join(', ')}`)}`);
  out.push('', `  ${benchmarkNote(e)}`, `  ${w.options.some((o) => o.usage != null) ? dim('Usage is measured against the pick.') + ' ' : ''}${light('highwai models')} ${dim("shows each model's strengths.")}`, '');
  return out;
}

/** Every model with its capability profile, for `highwai models`. */
export function modelTable(e: Engine, pinned = 'auto'): string[] {
  const aa = e.benchmarks;
  const off = e.unavailable();
  const out = ['', `  ${dim('  model             int  code  agent  vis  speed   benchmark entry')}`];
  for (const h of ['claude', 'codex'] as const) {
    out.push(`  ${mid(spaced(h === 'claude' ? 'claude code' : 'codex'))}`);
    for (const m of allModels().filter((x) => x.harness === h)) {
      const p = profile(m, 'high', aa, e.s.modelProfiles?.[m.id]);
      const key = pickId(m);
      const lanes = e.s.routes.filter((r) => r.harness === h && r.model === m.id).map((r) => '@' + r.id);
      const on = pinned === key || e.s.routes.some((r) => r.id === pinned && r.harness === h && r.model === m.id);
      const caps = DIM_ORDER.map((d, i) => (p.aa?.dims.includes(d) ? light : dim)(two(p.caps[d]).padStart(i === 2 ? 6 : 5)));
      const tail = off[key] ? faint('set aside: not available to you') : p.aa ? faint(p.aa.name + (p.aa.lastPublished ? ` · score last published ${new Date(p.aa.lastPublished).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}` : '')) : faint('built-in estimate');
      out.push(`  ${on ? white('▸') : ' '} ${(on ? white : light)(m.id.padEnd(17))}${caps.join('')}   ${tail}${lanes.length ? '  ' + faint(lanes.join(' ')) : ''}`);
    }
    out.push('');
  }
  out.push(`  ${benchmarkNote(e)}`);
  out.push(`  ${faint('shown at high effort · /route <model> pins one · @<model> for one prompt, e.g.')} ${light('@terra')}`, '');
  return out;
}

export function statsLines(st: Stats | undefined, e: Engine): string[] {
  if (!st) return ['', `  ${dim('Learning is off (learning: false), so there is nothing to show.')}`, ''];
  const since = st.since ? new Date(st.since).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }) : 'now';
  const out = [
    '',
    `  ${mid(spaced('stats'))}   ${dim(`learning since ${since}`)} ${faint('·')} ${light(String(st.decisions))} ${dim('decisions')} ${faint('·')} ${light(String(st.rewards))} ${dim('outcomes')}`,
    '',
  ];
  if (!st.decisions) {
    out.push(`  ${dim('Nothing learned yet. Use highwAI for a while; press + or − after a reply to teach it faster.')}`, '');
    return out;
  }
  const info = new Map(e.laneInfo().map((l) => [l.id, l]));
  const used = st.lanes.filter((l) => l.turns > 0 || l.good + l.bad > 0);
  const nameOf = (id: string) => {
    const i = info.get(id);
    return i ? `${glyph(i.harness as 'claude' | 'codex')} ${i.model}` : `${id} (old lane)`;
  };
  const idW = Math.max(...used.map((l) => nameOf(l.lane).length), 6) + 2;
  out.push(`  ${dim('model'.padEnd(idW) + 'turns'.padStart(5) + '   ' + 'quality'.padEnd(21) + '  ▲   ▼   abort  redo')}`);
  for (const l of used) {
    const judged = l.good + l.bad;
    const q = judged > 0 ? l.good / judged : undefined;
    out.push(
      `  ${(info.has(l.lane) ? white : dim)(nameOf(l.lane).padEnd(idW))}${light(String(l.turns).padStart(5))}   ` +
        (q === undefined ? faint('─'.repeat(14) + '      ') : `${bar(q)} ${light(pct(q))} `) +
        `  ${light(String(l.ratedUp).padStart(2))}  ${light(String(l.ratedDown).padStart(2))}   ${dim(String(l.aborted).padStart(5))}  ${dim(String(l.redone).padStart(4))}`,
    );
  }
  const dep = st.departures;
  out.push('');
  out.push(
    `  ${dim('departures  ')}${light(String(dep.count))} ${dim('times learning overrode the benchmark pick')}` +
      (dep.judged ? `${faint(' · ')}${light(`${dep.good}/${dep.judged}`)} ${dim('went well')}` : ''),
  );
  out.push(`  ${dim('near ties   ')}${light(String(st.explorations))} ${dim('times it tried another option')}`);
  out.push(`  ${dim('compares    ')}${light(String(st.compares ?? 0))} ${dim('side-by-side picks (/compare)')}`);
  out.push(
    `  ${dim('teaching    ')}${light(String(st.ratings))} ${dim('ratings')}${faint(' · ')}${light(String(st.overrides))} ${dim('redos on another model')}${faint(' · ')}${light(String(st.manualPicks))} ${dim('manual picks')}`,
  );
  if (st.recent.goodRate !== undefined)
    out.push(`  ${dim(`last ${st.recent.days} days `)}${light(String(st.recent.decisions))} ${dim('decisions')}${faint(' · ')}${light(pct(st.recent.goodRate).trim())} ${dim('went well')}`);
  out.push('', `  ${hair(rule(width() - 4))}`, `  ${dim('highwai forget')} ${faint('wipes all of this')}`, '');
  return out;
}

export const learnedSummary = (e: Engine) => {
  const st = e.stats();
  return !st ? dim('learning off') : st.rewards ? `${light(String(st.rewards))} ${dim('outcomes learned')}` : dim('learning · nothing yet');
};
