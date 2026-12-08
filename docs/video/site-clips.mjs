// Not imported anywhere yet. Site clips (宣传站 v2): silent GIF scenes for the promo site, written against the
// uncommitted make.mjs of 2026-10-31 (QUIET, RETRO and their helpers). When that make.mjs is committed, paste this
// block right before `if (process.env.TC_GIFS) VIDEOS.gifs = ...` and delete this file.
// Render: TC_GIFS=quiet,retro node make.mjs gifs; the site's encoding is in site/README.md.
const SITE_GIFS = [
  // Gone quiet, on a computer: the dot on Goals, the row of quiet lines, one question, one click.
  { name: 'quiet', page: 'app', fresh: true, view: 'canvas', zoom: 1, focus: { x: 640, y: 360 }, text: [], preload: qtData,
    run: async h => {
      await h.move('#goals-btn', 0, 700);
      await h.wait(700);
      await mchGoals(h);
      await h.camera('.q-strip', 1.7, 600);
      for (const tid of Object.keys(QT_LINES)) await h.move(`.q-chip[data-quiet="${tid}"]`, 0, 450);
      await qtChip(h, 'sc_jcv');
      await h.wait(400);
      await h.camera('.q-ask', 1.7, 500);
      for (const s of ['done', 'parked', 'ack']) await h.move(`.q-ask [data-quiet-set="${s}"]`, 0, 400);
      await h.click('.q-ask [data-quiet-set="done"]', { ms: 350 });
      await h.wait(900);
      await h.camera('.q-strip', 1.7, 500);
      await h.wait(1200);
    } },
  // Retro: press it on a line, then the ranking: rounds, where it got stuck, the sentence that made it clear, the rule.
  { name: 'retro', page: 'app', fresh: true, view: 'canvas', zoom: 1.4, text: [], preload: rtData,
    ready: h => h.js(`(() => { const of = window.fetch; window.fetch = async (u, o) => { if (String(u).endsWith('/api/retro')) { while (!window.__rt) await new Promise(r => setTimeout(r, 100)); return new Response(JSON.stringify({ id: window.__rt })); } return of(u, o); }; })()`),
    run: async h => {
      await h.click('#cv-cards [data-tid="sc_main"] .card-head', { ms: 500 });
      await h.wait(400);
      await h.js(`document.querySelector('#detail [data-act="retro"]').scrollIntoView({ block: 'center', behavior: 'smooth' })`);
      await h.wait(600);
      await h.click('#detail [data-act="retro"]', { ms: 500 });
      await h.wait(300);
      await h.js(`document.querySelector('#detail .rt-range').scrollIntoView({ block: 'center', behavior: 'smooth' })`);
      await h.wait(500);
      await h.move('#detail .rt-range-head', 0, 450);
      await h.wait(400);
      await h.click('#detail [data-act="retro-go"]', { ms: 450 });
      await h.wait(900);
      const id = mutate(d => retroRecord(d, 'sc_main', rtRes(h.lang), h.lang).id);
      await h.js(`window.__rt = ${JSON.stringify(id)}`);
      for (let i = 0; i < 30 && !(await h.at('#detail .rt-list li')); i++) await sleep(100);
      await h.js(`document.querySelector('#detail .rt-list li').scrollIntoView({ block: 'start', behavior: 'smooth' })`);
      await h.wait(700);
      await h.move('#detail .rt-list li .rt-stats', 0, 600);
      await h.wait(900);
      for (const n of [0, 1, 2]) { await h.move('#detail .rt-list li .rt-why dd', n, 500); await h.wait(n === 2 ? 1200 : 900); }
      await h.move('#detail .rt-layer[data-n="1"]', 0, 400);
      await h.wait(1500);
    } },
];
GIFS.push(...SITE_GIFS);

// 0.4.0 (宣传站, 2026-12-07): the hero clip (hero04, two tripsplit cards close up as four agents and you add to them)
// and the dawn clip (dawn04, a phone: tell dawn one thing, it lands as a to-do on the right line, then a patrol).
// Written against the same uncommitted make.mjs (dpData, gmAgent, gedSee, gedCid, PHONE_SHOT, S4_* below) and recorded
// against the v0.4.0 app; ChatScene in Note.jsx needs whiteSpace: 'pre-line' on its bubbles for the patrol's lines.
// Render: TC_GIFS=hero04,dawn04 node make.mjs gifs; the site's encoding is in site/README.md.
// Site for 0.4.0 (宣传站): the hero clip and the dawn clip. Silent, made-up data (video 21's map).
const S4_AG = [
  ['sc_main', 'Claude Code', ['Settling up now reminds people to pay', '结清时会提醒对方转账了']],
  ['sc_meth', 'Codex', ['Chapter 3: the error figure is drawn', '第三章的误差对比图画好了']],
  ['sc_jtrack', 'Antigravity', ['A one-page brief for the robotics interview', '机器人公司的一页项目介绍写好了']],
  ['sc_vops', 'Grok Build', ['Video 22: subtitles checked', '视频 22 的字幕校对完了']],
];
const s4Top = async h => { h.camera({ x: 520, y: 250 }, 1.45, 0); await h.js(`document.getElementById('git-scroll').scrollTop = 0`); };
const S4_HERO = [
  ['sc_ocr', 'agent', 'Codex', ['A vision model reads 94% of receipt totals', '视觉模型认对 94% 的小票总额']],
  ['sc_main', 'agent', 'Grok Build', ['12 currency tests added, all pass', '补了 12 个多币种测试，全部通过']],
  ['sc_ocr', 'agent', 'Antigravity', ['30 blurry receipts added to the test set', '测试集加了 30 张模糊小票']],
  ['sc_main', 'decision', 'me', ['v0.2 ships with receipt reading', 'v0.2 带上小票识别']],
];
GIFS.push({ name: 'hero04', page: 'app', fresh: true, view: 'canvas', zoom: 1, focus: { x: 640, y: 360 }, text: [],
  preload: h => { h.loadScenario(); h.addSessions(); mutate(d => {
    d.threads.sc_ocr.status = 'active';
    Object.assign(d.threads.sc_main, { x: 80, y: 0 }); Object.assign(d.threads.sc_ocr, { x: 360, y: 0 });
    for (const t of ['sc_cur', 'sc_share']) { delete d.threads[t]; for (const [k, c] of Object.entries(d.commits)) if (c.thread === t) delete d.commits[k]; }
  }); },
  ready: async h => {
    await h.js(`(() => { localStorage.setItem('tc.inboxPos', JSON.stringify({ x: 640, y: 0 })); location.reload(); })()`);
    await h.wait(2000);
    await h.js(`(() => { document.getElementById('toast').hidden = true; document.getElementById('zoom-fit').click(); })()`);
    await h.wait(800);
  },
  run: async h => {
    const r = JSON.parse(await h.js(`JSON.stringify(['sc_main', 'sc_ocr'].map(t => document.querySelector('#cv-cards [data-tid="' + t + '"]').getBoundingClientRect()))`));
    const x0 = r[0].left - 16, x1 = r[1].right + 16, z = 1280 / (x1 - x0), yc = (r[0].top + Math.max(...r.map(b => b.bottom))) / 2;
    await h.camera({ x: (x0 + x1) / 2, y: yc }, z, 0);
    await h.wait(1200);
    for (const [thread, kind, agent, title] of S4_HERO) {
      h.record({ thread, kind, agent, title });
      await h.wait(400);
      const id = Object.values(readData().commits).find(c => c.title === pick(title, h.lang))?.id;
      const sel = `#cv-cards [data-cid="${id}"]`;
      for (let i = 0; i < 40 && !(await h.js(`!!document.querySelector('${sel.replace(/'/g, "\\'")}')`)); i++) await h.wait(100);
      await h.move(sel, 0, 500);
      await h.wait(900);
    }
    await h.wait(1200);
  } });
const S4_CHAT = (msg, reply) => ({ chat: { title: 'dawn', sub: ['Remote Control · your Mac', 'Remote Control · 你的 Mac'], ph: ['Reply to dawn…', '回复 dawn…'], msg, reply } });
const S4_TODO = ['Remind people to pay when settling up', '结清时提醒对方转账'];
GIFS.push(
  { name: 'dawn04', phone: true, page: S4_CHAT(['tripsplit: remind people to pay when settling up', 'tripsplit 结清时提醒对方转账'],
      ['Logged on the tripsplit line: “Remind people to pay when settling up”.\nHand it to that line’s Claude Code?', '记到 tripsplit 线上了：「结清时提醒对方转账」。\n派给这条线的 Claude Code 吗？']), text: [],
    run: async h => { await h.wait(7000); } },
  { name: 'dawn04', phone: true, page: S4_CHAT(['Yes', '派'], ['Sent: tripsplit · Claude Code.\nIt was running, so it got a message.', '已派：tripsplit · Claude Code。\n它正在跑，给它发了消息。']), text: [],
    run: async h => { await h.wait(4800); } },
  { name: 'dawn04', page: 'app', fresh: true, ...PHONE_SHOT, preload: h => {
      dpData(h);
      mutate(d => { addCommit(d, { thread: 'sc_main', kind: 'task', title: pick(S4_TODO, h.lang), agent: 'Claude Code' }).assignee = 'claude'; });
      gmAgent(h.lang, 'gm-ledger', 'tripsplit', S4_TODO);
    },
    ready: async h => { await h.js(`localStorage.setItem('tc.goalsTipHidden', '1'); document.getElementById('tab-goals').click()`); await h.wait(1200); }, text: [],
    run: async h => {
      await h.wait(600);
      const id = await gedCid(h, S4_TODO);
      await gedSee(h, `.gl-t[data-cid="${id}"]`);
      await h.move(`.gl-t[data-cid="${id}"]`, 0, 500);
      await h.wait(900);
      await h.move(`.gl-who[data-who="${id}"]`, 0, 500);
      await h.wait(1800);
    } },
  { name: 'dawn04', phone: true, page: S4_CHAT(['How are things?', '进展？'],
      ['Patrol, 4 lines:\n· Needs you: Thesis, which colours for the chapter 3 figure?\n· Done: tripsplit, the pay reminder is in\n· Stuck: Job hunt, the tracker sheet won’t open\n· Follow up: Video 22, no move in two days',
       '巡检，4 条：\n· 等你：论文，第三章的图用哪种配色？\n· 做完了：tripsplit，转账提醒做好了\n· 卡住了：求职，投递表打不开\n· 该跟进：视频 22，两天没动了']), text: [],
    run: async h => { await h.wait(8500); } },
);
