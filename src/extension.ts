import * as vscode from 'vscode';
import * as os from 'os';
import * as path from 'path';
import { Conversation } from './conversation';
import { AA_ATTRIBUTION, ageText, refreshAa, saveAaKey } from './aa';
import { Compare, Decided, Engine, Settings } from './engine';
import { modelTable } from './tui/learnviews';
import { allModels, EFFORTS, pickId } from './models';
import { DecisionRecord } from './learn/feedback';
import { statsLines, whyLines } from './tui/learnviews';
import { whyData } from './why';
import { RunHandle } from './harness/types';
import { Route } from './router';

const cfg = () => vscode.workspace.getConfiguration('highwai');
const routes = (): Route[] => {
  const r = cfg().get<Route[]>('routes') ?? [];
  return r.length ? r : [{ id: 'claude', label: 'Claude Code', harness: 'claude', model: '' }];
};
const settings = (): Settings => {
  const c = cfg();
  return {
    routes: routes(),
    routingMode: c.get('routingMode', 'adaptive'),
    classifierModel: c.get('classifierModel', 'haiku'),
    stickyFollowUps: c.get('stickyFollowUps', true),
    shareContextAcrossHarnesses: c.get('shareContextAcrossHarnesses', true),
    rubric: c.get('rubric', 'ai'),
    maxEffort: c.get('maxEffort', 'xhigh'),
    goodEnough: c.get('goodEnough', 3),
    excludeModels: c.get('excludeModels', []),
    modelProfiles: c.get('modelProfiles', {}),
    learning: c.get('learning.enabled', true),
    explore: c.get('learning.explore', true),
    claudePath: c.get('claude.path', ''),
    claudePermissionMode: c.get('claude.permissionMode', 'acceptEdits'),
    codexPath: c.get('codex.path', ''),
    codexSandbox: c.get('codex.sandbox', 'workspace-write'),
  };
};
const cwd = () => vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? os.homedir();

class ChatView implements vscode.WebviewViewProvider {
  static readonly id = 'highwai.chat';
  private view?: vscode.WebviewView;
  private convo = new Conversation();
  private running?: RunHandle;
  private turnSeq = 0;
  private pendingInsert?: string;
  /** One engine for the panel; it shares the learned model with the highwai CLI. */
  readonly engine = new Engine(settings());
  private records = new Map<string, DecisionRecord>();
  private decisions = new Map<string, Decided>();
  private compares = new Map<string, Compare>();

  constructor(private readonly ctx: vscode.ExtensionContext) {}

  resolveWebviewView(view: vscode.WebviewView) {
    this.view = view;
    view.webview.options = { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(this.ctx.extensionUri, 'media')] };
    view.webview.html = this.html(view.webview);
    view.webview.onDidReceiveMessage((m) => this.onMessage(m));
  }

  private post(msg: unknown) {
    void this.view?.webview.postMessage(msg);
  }

  private sendInit() {
    this.post({
      type: 'init',
      routes: routes().map((r) => ({ id: r.id, label: r.label, harness: r.harness, model: r.model, description: r.description })),
      models: allModels().map((m) => ({ pick: pickId(m), id: m.id, label: m.label, harness: m.harness, description: m.description })),
      efforts: EFFORTS,
      maxEffort: this.engine.s.maxEffort,
      workspace: vscode.workspace.workspaceFolders?.[0]?.name ?? '~',
      mode: cfg().get('routingMode'),
      bench: this.benchText(),
      rubric: this.engine.s.rubric === 'ai' ? this.engine.s.classifierModel : 'keywords',
      learned: this.learnedText(),
    });
    if (this.pendingInsert) {
      this.post({ type: 'insert', text: this.pendingInsert });
      this.pendingInsert = undefined;
    }
  }

  private learnedText(): string {
    const st = this.engine.stats();
    return !st ? 'learning off' : st.rewards ? `${st.rewards} outcomes learned` : 'learning · nothing yet';
  }

  private benchText(): string {
    if (cfg().get('routingMode') !== 'adaptive') return '';
    const aa = this.engine.benchmarks;
    return aa ? `${AA_ATTRIBUTION} · ${ageText(Date.now() - aa.fetchedAt)}` : 'Built-in model estimates · add an Artificial Analysis key for benchmarks';
  }

  refreshRoutes() {
    this.sendInit();
  }

  newChat() {
    this.running?.cancel();
    this.convo = new Conversation();
    this.records.clear();
    this.decisions.clear();
    this.post({ type: 'clear' });
  }

  insert(text: string) {
    if (this.view) this.post({ type: 'insert', text });
    else this.pendingInsert = text;
  }

  private async onMessage(m: any) {
    switch (m.type) {
      case 'ready':
        this.sendInit();
        break;
      case 'preview': {
        clearTimeout(this.prefetchTimer);
        this.latestText = String(m.text ?? '');
        if (!m.text?.trim()) return this.post({ type: 'preview' });
        this.engine.s = settings();
        this.postPreview(m.text, m.routeId);
        // Once typing pauses, start reading the prompt so the decision is ready on send.
        this.prefetchTimer = setTimeout(() => {
          const p = this.engine.prefetch(m.text, m.routeId, this.convo, cwd());
          if (!p || this.latestText !== m.text) return;
          this.postPreview(m.text, m.routeId);
          void p.then(() => {
            if (this.latestText === m.text) this.postPreview(m.text, m.routeId);
          });
        }, 650);
        break;
      }
      case 'openUrl':
        if (/^https:\/\/artificialanalysis\.ai\//.test(String(m.url))) void vscode.env.openExternal(vscode.Uri.parse(m.url));
        break;
      case 'send':
        await this.send(String(m.text ?? ''), String(m.routeId ?? 'auto'));
        break;
      case 'stop':
        this.running?.cancel();
        break;
      case 'rate': {
        const rec = this.records.get(m.turnId);
        if (rec && this.engine.rate(this.convo, !!m.good, rec)) this.post({ type: 'rated', turnId: m.turnId, good: !!m.good });
        break;
      }
      case 'comparePick': {
        const cmp = this.compares.get(m.id);
        if (cmp && this.engine.resolveCompare(cmp, this.convo, m.which)) this.post({ type: 'comparePicked', id: m.id, which: m.which });
        break;
      }
      case 'why':
        {
          const dec = this.decisions.get(m.turnId) ?? this.engine.last;
          const why = whyData(dec, this.engine);
          // Adaptive decisions open inside the chat; other modes have only a line to show.
          if (why) this.post({ type: 'whyData', turnId: m.turnId, why });
          else showLines(whyLines(dec, this.engine), 'Why this model');
        }
        break;
      case 'newChat':
        this.newChat();
        break;
      case 'openFile':
        try {
          const uri = vscode.Uri.file(path.resolve(cwd(), m.path));
          await vscode.window.showTextDocument(uri, { preview: true });
        } catch {
          /* not a file */
        }
        break;
    }
  }

  private prefetchTimer?: NodeJS.Timeout;
  private latestText = '';

  private postPreview(text: string, routeId: string) {
    const d = this.engine.preview(text, routeId, this.convo, cwd());
    const ai = cfg().get('routingMode') === 'ai' && d.how !== 'override' && d.how !== 'picker';
    const reading = d.how === 'learned' && this.engine.reading(text, this.convo) ? ' · reading…' : '';
    this.post({ type: 'preview', label: d.route.label, harness: d.route.harness, model: d.route.model, effort: d.route.effort, reason: (ai ? 'AI picks on send' : d.plain ?? d.reason) + reading });
  }

  /** Fetch fresh benchmarks (after a key change) and tell the panel. */
  async refreshBenchmarks(): Promise<string> {
    const data = await refreshAa(this.engine.stateDir);
    this.sendInit();
    return `${data.models.length} models`;
  }

  private async send(text: string, routeId: string) {
    if (!text.trim() || this.running) return;
    const cm = /^\/compare\s+([\s\S]+)$/.exec(text.trim());
    if (cm) return this.sendCompare(cm[1], routeId);
    const turnId = `t${++this.turnSeq}`;
    this.engine.s = settings();
    this.post({ type: 'userTurn', turnId, text });
    this.post({ type: 'busy', busy: true });
    let canRate = false;
    try {
      const dec = await this.engine.decide(text, routeId, this.convo, cwd(), { onAi: () => this.post({ type: 'routing', turnId }) });
      const { route } = dec.d;
      if (dec.rec) this.records.set(turnId, dec.rec);
      this.decisions.set(turnId, dec);
      this.post({
        type: 'turnStart',
        turnId,
        route: { id: route.id, label: route.label, harness: route.harness, model: route.model, effort: route.effort },
        reason: dec.d.plain ?? dec.d.reason,
        how: dec.d.how,
      });
      const turn = this.engine.runTurn(dec, this.convo, cwd(), (event) => this.post({ type: 'event', turnId, event }));
      this.running = turn.handle;
      const { aborted } = await turn.finished;
      canRate = !!dec.rec && !aborted;
    } catch (e: any) {
      this.post({ type: 'event', turnId, event: { kind: 'error', text: e?.message ?? String(e) } });
    } finally {
      this.running = undefined;
      this.post({ type: 'turnEnd', turnId, canRate });
      this.post({ type: 'busy', busy: false });
      this.post({ type: 'learned', text: this.learnedText() });
    }
  }

  /** /compare: the best option and the strongest other model answer side by side, read-only. */
  private async sendCompare(text: string, routeId: string) {
    const turnId = `t${++this.turnSeq}`;
    const sideId = `${turnId}b`;
    this.engine.s = settings();
    this.post({ type: 'userTurn', turnId, text });
    this.post({ type: 'busy', busy: true });
    let cmp: Compare | undefined;
    let started = false;
    try {
      const dec = await this.engine.decide(text, routeId, this.convo, cwd(), { onAi: () => this.post({ type: 'routing', turnId }), noExplore: true });
      const ch = this.engine.s.routingMode === 'adaptive' ? this.engine.challenger(dec) : undefined;
      if (!ch) throw new Error(this.engine.s.routingMode === 'adaptive' ? 'No other model to compare with.' : '/compare needs adaptive routing mode.');
      this.decisions.set(turnId, dec);
      const pill = (r: Route) => ({ id: r.id, label: r.label, harness: r.harness, model: r.model, effort: r.effort });
      this.post({ type: 'turnStart', turnId, route: pill(dec.d.route), reason: `Answer 1 · ${dec.d.plain ?? dec.d.reason}`, how: dec.d.how });
      this.post({ type: 'sideTurn', turnId: sideId });
      this.post({ type: 'turnStart', turnId: sideId, route: pill(ch.route), reason: 'Answer 2 · the strongest other model', how: 'learned' });
      started = true;
      const run = this.engine.runCompare(
        dec,
        ch,
        this.convo,
        cwd(),
        (event) => this.post({ type: 'event', turnId, event }),
        (event) => this.post({ type: 'event', turnId: sideId, event }),
      );
      this.running = run.handle;
      cmp = await run.finished;
      if (!cmp.aborted) this.compares.set(cmp.id, cmp);
    } catch (e: any) {
      this.post({ type: 'event', turnId, event: { kind: 'error', text: e?.message ?? String(e) } });
    } finally {
      this.running = undefined;
      const pick = cmp && !cmp.aborted ? cmp.id : undefined;
      this.post({ type: 'turnEnd', turnId, compare: pick, which: 'a' });
      if (started) this.post({ type: 'turnEnd', turnId: sideId, compare: pick, which: 'b' });
      this.post({ type: 'busy', busy: false });
      this.post({ type: 'learned', text: this.learnedText() });
    }
  }

  private html(webview: vscode.Webview): string {
    const nonce = Array.from({ length: 24 }, () => Math.floor(Math.random() * 36).toString(36)).join('');
    const media = (f: string) => webview.asWebviewUri(vscode.Uri.joinPath(this.ctx.extensionUri, 'media', f));
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}'; img-src ${webview.cspSource} data:;">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${media('chat.css')}">
</head>
<body>
<main id="log" aria-live="polite">
  <section id="empty">
    <div id="logo" aria-label="highwAI"></div>
    <div class="tagline">ADAPTIVE MODEL ROUTING<span class="ver">v0.1.0</span></div>
    <p class="lede">Each prompt goes to Claude Code or Codex, at the model and effort that fit the task. It learns from how the replies go.</p>
    <section class="card">
      <h3>System</h3>
      <dl>
        <dt>dir</dt><dd id="ws"></dd>
        <dt>mode</dt><dd id="modeRow"></dd>
        <dt>bench</dt><dd id="benchRow"></dd>
        <dt>link</dt><dd><span class="m">◆ claude code · ◇ codex</span></dd>
      </dl>
    </section>
    <section class="card">
      <h3>Shortcuts</h3>
      <ul id="routeList"></ul>
    </section>
    <section class="card">
      <h3>Controls</h3>
      <ul>
        <li><kbd>@opus</kbd><span>use this model</span></li>
        <li><kbd>@opus:max</kbd><span>this model at this effort</span></li>
        <li><kbd>!high</kbd><span>pin the effort for one prompt</span></li>
        <li><kbd>think harder</kbd><span>rerun one effort up</span></li>
        <li><kbd>/compare</kbd><span>two models side by side, you pick</span></li>
      </ul>
    </section>
  </section>
</main>
<footer id="composer">
  <div id="box">
    <div class="line"><span class="caret">❯</span><textarea id="input" rows="1" placeholder="Ask anything"></textarea></div>
    <div id="preview"></div>
    <div id="bar">
      <select id="route" title="Route"></select>
      <select id="effort" title="Reasoning effort"></select>
      <button id="send" title="Send (Enter)" aria-label="Send">⏎</button>
    </div>
  </div>
  <div id="status"><span id="mode"></span><span id="learned"></span><span class="keys">⏎ send · ⇧⏎ new line · esc stop</span></div>
  <div id="bench"></div>
</footer>
<script nonce="${nonce}" src="${media('chat.js')}"></script>
</body>
</html>`;
  }
}

let output: vscode.OutputChannel | undefined;
/** Show plain-text report lines (the CLI's views render without color outside a terminal). */
function showLines(lines: string[], title: string) {
  output ??= vscode.window.createOutputChannel('highwAI');
  output.clear();
  output.appendLine(`highwAI · ${title}`);
  lines.forEach((l) => output!.appendLine(l));
  output.show(true);
}

export function activate(ctx: vscode.ExtensionContext) {
  const view = new ChatView(ctx);
  ctx.subscriptions.push(
    vscode.window.registerWebviewViewProvider(ChatView.id, view, { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.commands.registerCommand('highwai.newChat', () => view.newChat()),
    vscode.commands.registerCommand('highwai.focus', () => vscode.commands.executeCommand(`${ChatView.id}.focus`)),
    vscode.commands.registerCommand('highwai.openSettings', () =>
      vscode.commands.executeCommand('workbench.action.openSettings', 'highwai'),
    ),
    vscode.commands.registerCommand('highwai.askAboutSelection', async () => {
      const ed = vscode.window.activeTextEditor;
      if (!ed || ed.selection.isEmpty) return;
      const rel = vscode.workspace.asRelativePath(ed.document.uri);
      const s = ed.selection.start.line + 1;
      const e = ed.selection.end.line + 1;
      const code = ed.document.getText(ed.selection).slice(0, 8000);
      view.insert(`In \`${rel}\` lines ${s}-${e}:\n\`\`\`${ed.document.languageId}\n${code}\n\`\`\`\n`);
      await vscode.commands.executeCommand(`${ChatView.id}.focus`);
    }),
    vscode.commands.registerCommand('highwai.showStats', () => showLines([...statsLines(view.engine.stats(), view.engine), ...modelTable(view.engine)], 'Routing stats')),
    vscode.commands.registerCommand('highwai.why', () => showLines(whyLines(view.engine.last, view.engine), 'Why this model')),
    vscode.commands.registerCommand('highwai.forget', async () => {
      const ok = await vscode.window.showWarningMessage(
        'Forget everything highwAI has learned about routing? This also resets the highwai CLI and cannot be undone.',
        { modal: true },
        'Forget',
      );
      if (ok === 'Forget') {
        view.engine.forget();
        void vscode.window.showInformationMessage('highwAI: routing history cleared. Starting again from the benchmarks.');
      }
    }),
    vscode.commands.registerCommand('highwai.setAaKey', async () => {
      const key = await vscode.window.showInputBox({
        title: 'Artificial Analysis API key',
        prompt: 'Free key from artificialanalysis.ai/data-api. Saved to ~/.config/highwai/credentials.json (only you can read it); the highwai CLI uses it too. Leave empty to remove it.',
        password: true,
        ignoreFocusOut: true,
      });
      if (key === undefined) return;
      saveAaKey(key);
      if (!key.trim()) return void vscode.window.showInformationMessage('highwAI: Artificial Analysis key removed. Using built-in estimates.');
      await vscode.commands.executeCommand('highwai.refreshBenchmarks');
    }),
    vscode.commands.registerCommand('highwai.refreshBenchmarks', () =>
      vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'highwAI: fetching Artificial Analysis benchmarks…' }, async () => {
        try {
          const n = await view.refreshBenchmarks();
          void vscode.window.showInformationMessage(`highwAI: ${n} benchmarked. ${AA_ATTRIBUTION}.`);
        } catch (e: any) {
          void vscode.window.showErrorMessage(`highwAI: ${e?.message ?? e}`);
        }
      }),
    ),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('highwai')) view.refreshRoutes();
    }),
  );
}

export function deactivate() {}
