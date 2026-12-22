// Three linked design states. All task data is illustrative.
const scene = document.body.dataset.scene.slice(0, 2)
const center = scene === '09'
const peek = scene === '08'
const home = '07-global-attention.html'
const quick = '08-quick-decisions.html'
const full = '09-decision-workbench.html'
const paths = {
  tasks: 'M4 6l2 2 4-5M13 6h8M4 16l2 2 4-5M13 16h8',
  clock: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M12 6v6l4 2',
  pulse: 'M2 12h5l3-9 4 18 3-9h5',
  folder: 'M3 5h7l2 3h9v12H3z',
  branch: 'M6 3v13m0 0c0-8 12-2 12-10M9 19a3 3 0 1 1-6 0 3 3 0 1 1 6 0M21 4a3 3 0 1 1-6 0 3 3 0 1 1 6 0',
  panel: 'M3 4h18v16H3zM15 4v16',
  term: 'M4 6l6 6-6 6m9 0h7',
  arrow: 'M4 12h16m-6-6 6 6-6 6',
  back: 'M20 12H4m6-6-6 6 6 6',
  close: 'M6 6l12 12M6 18 18 6',
  check: 'M4 12l5 5L20 6',
  bell: 'M3 18h18l-2-4v-4a7 7 0 0 0-14 0v4zM10 21h4',
  file: 'M5 3h9l5 5v13H5zM9 12h6M9 16h6',
  lock: 'M5 10h14v11H5zM8 10V7a4 4 0 0 1 8 0v3'
}
function icon(name) {
  return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="${paths[name]}"/></svg>`
}
function event(time, title, reason, tone) {
  return `<div class="event"><i class="pin ${tone}"></i><div class="flexline"><b class="${tone}">${title}</b><span class="end small dim">${time}</span></div><p>${reason}</p></div>`
}
const side = `
<aside class="sidebar">
  <div class="win-dots"><span></span><span></span><span></span><div class="brand">ORCA</div></div>
  <div class="nav-group">
    <a href="${home}" class="nav-item">${icon('panel')} 工作区</a>
    <div class="nav-item">${icon('tasks')} 任务</div>
    <div class="nav-item">${icon('clock')} 自动化</div>
  </div>
  <div class="nav-group">
    <a class="nav-item ${center ? 'active' : ''}" href="${full}">${icon('pulse')} <b>Auto Evolve</b><span class="end mint small">● 运行中</span></a>
    <a class="focusbox" href="${peek ? home : quick}">
      <div class="flexline gold">${icon('bell')}<strong>2 项待决策</strong><span class="end">›</span></div>
      <p class="small">阻塞 5 个任务<br><span class="gold">最近一项 38 分钟后到期</span></p>
    </a>
    <div class="nav-item">${icon('file')} 待审查 <span class="badge blue">6</span></div>
    <div class="nav-item">${icon('pulse')} 自主决策记录</div>
  </div>
  <div class="nav-group">
    <div class="nav-label">项目与工作树</div>
    <div class="nav-item">${icon('folder')} swarm-orca <span class="end gold small">阻塞 3</span></div>
    <a class="nav-item nav-sub ${center ? '' : 'active'}" href="${home}">${icon('branch')} fix-list-focus</a>
    <a class="nav-item nav-sub" href="${full}">${icon('branch')} task-records <span class="end gold">${icon('clock')}</span></a>
    <div class="nav-item">${icon('folder')} orca-web <span class="end gold small">阻塞 2</span></div>
    <div class="nav-item">${icon('folder')} eval-runner</div>
  </div>
  <div class="sidebar-footer">
    <div class="flexline small soft"><i class="pin mint"></i> 本地运行时 <span class="end dim">已连接</span></div>
    <div class="flexline small dim">上次同步 <span class="end">14:22:00</span></div>
  </div>
</aside>`
const question = '任务状态是否迁入独立存储？'
const second = '允许修改共享组件吗？'
const urgency = `<div class="flexline small"><span class="pill gold">高影响</span>swarm-orca <span class="end flexline gold">${icon('clock')} 38 分钟后到期</span></div>`
const activity = `
  ${event('14:20', '等待决策 · swarm-orca', '3 个任务共用同一存储方案，已合并为 1 个问题。', 'gold')}
  ${event('14:16', '选中 #128 · eval-runner', '优先修复失败重试。符合本周稳定性目标，且验证环境已就绪。', 'mint')}
  ${event('14:12', '跳过 #112 · orca-web', '依赖的接口尚未合并。下轮检查依赖状态，保留原优先级。', 'sky')}`
const terminal = `
<main>
  <div class="crumb">${icon('folder')} swarm-orca / <b>fix-list-focus</b><span class="end flexline">${icon('branch')} fix-list-focus</span>${icon('panel')}</div>
  <div class="workspace">
    <section class="console">
      <div class="switcher"><div class="current">${icon('term')} 终端 1</div> 变更 · 2 <span>＋</span></div>
      <div class="transcript">
        <div class="flexline"><b>Codex</b><span class="small dim mono">~/swarm-orca/orca</span></div>
        <div class="prompt">修复切换任务过滤条件后列表焦点丢失的问题，补上回归测试。</div>
        <div class="flexline small dim">${icon('check')} 已读取 TaskList.tsx、useTaskSelection.ts</div>
        <p style="margin:12px 0">过滤后列表会重新排序。这里需要按任务 ID 恢复焦点，原任务不可见时再选第一行。</p>
        <div class="flexline small">${icon('file')} TaskList.tsx <span class="mint">+3</span></div>
        <div class="codeblock mono">
          <span class="dim">  84　</span> const visible = filterTasks(tasks, filter)<br>
          <div class="added">+ 85　 const active = visible.find(task =&gt; task.id === selectedId)<br>+ 86　 const next = active ?? visible[0]<br>+ 87　 setFocusedId(next?.id)</div>
          <span class="dim">  88　</span> return visible
        </div>
        <div class="flexline small">${icon('term')} 运行定向测试</div>
        <div class="codeblock mono"><span class="dim">$</span> vitest run TaskList.test.tsx --maxWorkers=2<br><span class="mint">✓</span> TaskList.test.tsx <span class="dim">(12 tests)</span><br>Tests　<span class="mint">12 passed</span> <span class="dim">(12)</span></div>
        <p>筛选、清空筛选和空列表三个场景都已通过。正在检查键盘导航。</p>
      </div>
      <div class="box composer">发送后续指令…<div class="flexline small" style="margin-top:20px">＋　 本地工作区 <span class="end">运行中　 ■</span></div></div>
    </section>
    <aside class="rail">
      <h3 class="flexline">${icon('pulse')} Auto Evolve <span class="end pill mint">1 项执行中</span></h3>
      <div class="small dim">eval-runner　#128</div>
      <h2 style="margin:8px 0">修复失败用例的重复重试</h2>
      <div class="flexline small mint">✓ 选题　 ✓ 开发　 ● 验证中 <span class="dim">　审查</span></div>
      <div class="segment">
        <h3 class="flexline">最近动态 <span class="end dim small">全部项目</span></h3>
        ${activity}
        ${event('14:05', '等待授权 · orca-web', '2 个任务需要修改共享组件，当前授权仅覆盖页面目录。', 'gold')}
        <a class="flexline small soft" href="${full}" style="margin-top:18px">查看决策中心 ${icon('arrow')}</a>
      </div>
      <div class="box" style="padding:14px">
        <div class="flexline small sky">${icon('file')} 6 项待审查</div>
        <p class="small" style="margin-top:7px">已汇总到审查队列。接受后仍需单独合并。</p>
      </div>
    </aside>
  </div>
</main>`
const overlay = `
<a class="shade" href="${home}"></a>
<section class="peek">
  <div class="flexline"><h2>需要你决定</h2><span class="dim">2 项 · 阻塞 5 个任务</span><a class="end" href="${home}">${icon('close')}</a></div>
  <div>
    ${urgency}
    <h3>${question}</h3>
    <p>重启后认领状态可能丢失。若到期未答复，3 个任务将继续等待，需要重新确认。</p>
    <p class="small"><span class="mint">推荐 A</span>　独立保存任务状态，需验证旧版本兼容性。</p>
    <div class="flexline"><a class="action primary" href="${full}">对比方案与证据 ${icon('arrow')}</a><span class="action">10 分钟后提醒</span></div>
  </div>
  <div>
    <div class="flexline small"><span class="pill gold">权限</span> orca-web <span class="end dim">2 小时后到期</span></div>
    <h3>${second}</h3>
    <p>2 个任务需要修改共享按钮。当前只允许修改页面目录，等待期间不会扩大写入范围。</p>
    <span class="action">查看权限差异 ${icon('arrow')}</span>
  </div>
  <div class="flexline small sky">${icon('file')} 6 项待审查 <span class="end dim">可稍后处理　›</span></div>
  <a href="${full}" class="flexline">打开决策中心 <span class="end">${icon('arrow')}</span></a>
</section>`
const workbench = `
<main>
  <div class="crumb"><a href="${home}" class="flexline">${icon('back')} 返回 fix-list-focus</a> / <b>Auto Evolve</b><span class="end">刚刚同步</span><span class="action">暂停新任务</span></div>
  <div class="heading flexline"><h1>决策中心</h1><span class="dim">全部项目　⌄</span><span class="end small dim">1 项执行中　 ·　 5 个任务等待决定</span></div>
  <div class="switcher" style="padding-left:26px"><div class="current">待决策 <span class="badge amber">2</span></div><span>待审查　6</span><span>自主决策记录</span><span>通知</span><span class="end">策略与授权</span></div>
  <div class="workbench">
    <section class="queue">
      <div class="flexline small dim">待决策 <span class="end">按影响与期限排序　⌄</span></div>
      <article class="selected">
        <div class="flexline small gold">高影响 · 阻塞 3 个任务 <span class="end">剩余 38 分钟</span></div>
        <h3>${question}</h3><span class="small dim">swarm-orca　·　技术方案</span>
      </article>
      <article>
        <div class="flexline small soft">权限 · 阻塞 2 个任务 <span class="end">剩余 2 小时</span></div>
        <h3>${second}</h3><span class="small dim">orca-web　·　写入范围</span>
      </article>
      <div class="segment">
        <div class="flexline" style="margin-bottom:20px"><h3>最近动态</h3><span class="end dim small">查看全部　›</span></div>
        ${activity}
      </div>
    </section>
    <section class="detail">
      ${urgency}
      <h2>${question}</h2>
      <p>任务认领和结算记录跟随界面状态保存。重启后，两处记录可能不一致，导致同一任务再次被认领。</p>
      <div class="flexline small"><span class="dim">受阻任务</span><span class="pill">#272 生命周期</span><span class="pill">#274 持久化认领</span><span class="pill">#275 晨报与接管</span></div>
      <div class="pair">
        <article class="box chosen">
          <h3 class="flexline"><span class="mint">◉</span> A　独立保存任务状态 <span class="pill mint end">推荐</span></h3>
          <p>认领与结算共用一份持久化记录，重启后可直接核对。</p>
          <p class="dim">成本与风险　需验证旧版本能否保留新字段，存量数据迁移需另行授权。</p>
        </article>
        <article class="box">
          <h3 class="flexline"><span class="dim">○</span> B　修复现有同步逻辑</h3>
          <p>沿用界面存储，只改同步时序，改动范围小，可更早试用。</p>
          <p class="dim">成本与风险　仍有两份状态。跨进程写入时，可能再次出现记录不一致。</p>
        </article>
      </div>
      <h3>证据与回滚</h3>
      <div class="facts box">
        <div class="flexline"><span class="dim">复现结果</span>重启后，已认领任务再次出现在候选列表。<span class="end sky">查看复现记录 ↗</span></div>
        <div class="flexline"><span class="dim">回滚方案</span>保留旧记录，验证失败时切回原读取路径。<span class="end sky">查看步骤 ↗</span></div>
        <div class="flexline"><span class="dim">到期未答复</span><span class="gold">15:00 后本请求失效，3 个任务保持阻塞，不自动批准。</span></div>
      </div>
      <div class="flexline small soft">${icon('lock')} 仅本次 · 仅批准方案设计，不授权迁移、合并或部署。<span class="end">调整范围　⌄</span></div>
      <div class="flexline footline"><span class="action">退回调查</span><span class="action">稍后提醒</span><span class="end dim small">恢复前逐项复核基线、授权和预算</span><span class="action primary">确认本次选择 A</span></div>
    </section>
  </div>
</main>`
document.body.innerHTML = `<div class="shell">${side}${center ? workbench : terminal}${peek ? overlay : ''}</div>`
