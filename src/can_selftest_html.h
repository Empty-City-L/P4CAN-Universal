#pragma once
#include <Arduino.h>
// Diagnostic page for the MCP2515 loopback self-test. Served at /can-selftest.
static const char CAN_SELFTEST_HTML[] PROGMEM = R"HTMLPAGE(
<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"/>
<meta name="theme-color" content="#111"/>
<title>CAN 自检</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body {
    margin: 0; padding: 16px;
    font: 14px/1.5 -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif;
    background: #111; color: #e8e8e8;
  }
  h1 { font-size: 17px; margin: 0 0 4px; font-weight: 600; }
  .sub { color: #888; font-size: 12px; margin-bottom: 16px; }
  .bar { display: flex; gap: 8px; margin-bottom: 16px; flex-wrap: wrap; }
  button {
    flex: 1 1 120px; padding: 11px 14px; border-radius: 9px;
    border: 1px solid #333; background: #1c1c1c; color: #e8e8e8;
    font: inherit; font-weight: 600; cursor: pointer;
  }
  button:active { background: #2a2a2a; }
  button.primary { background: #0a84ff; border-color: #0a84ff; color: #fff; }
  button:disabled { opacity: .45; cursor: default; }
  .card {
    background: #1a1a1a; border: 1px solid #2a2a2a; border-radius: 11px;
    padding: 14px; margin-bottom: 12px;
  }
  .head { display: flex; align-items: center; gap: 8px; margin-bottom: 10px; }
  .name { font-weight: 600; font-size: 15px; }
  .tag { font-size: 11px; color: #888; }
  .pill {
    margin-left: auto; padding: 3px 10px; border-radius: 999px;
    font-size: 11px; font-weight: 700; letter-spacing: .3px;
  }
  .ok { background: #0d3b1e; color: #4ade80; }
  .bad { background: #3d1418; color: #f87171; }
  .skip { background: #2a2a2a; color: #999; }
  table { width: 100%; border-collapse: collapse; font-size: 12.5px; }
  td { padding: 4px 0; vertical-align: top; }
  td:first-child { color: #888; width: 42%; }
  td:last-child { font-family: ui-monospace, Consolas, monospace; word-break: break-all; }
  .mono { font-family: ui-monospace, Consolas, monospace; }
  .err { color: #f87171; }
  .foot { color: #666; font-size: 11.5px; margin-top: 18px; line-height: 1.7; }
  #status { font-size: 12px; color: #888; margin-bottom: 12px; min-height: 17px; }
</style>
</head>
<body>
<h1>CAN 自检</h1>
<div class="sub">MCP2515 内部回环 · 无需接车</div>

<div class="bar">
  <button class="primary" id="run">运行自检</button>
  <button id="auto">自动刷新：关</button>
</div>
<div id="status">就绪</div>
<div id="out"></div>

<div class="foot">
回环由控制器自己应答，验证 SPI 写入、TX 装载、RTS 触发、RX 解析。<br>
总线未接车辆时 RX 计数为 0 属正常。
</div>

<script>
const out = document.getElementById('out');
const statusEl = document.getElementById('status');
const runBtn = document.getElementById('run');
const autoBtn = document.getElementById('auto');
let timer = null;

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"]/g, c =>
    ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
}

function rows(list) {
  return list.map(([k, v]) => '<tr><td>' + esc(k) + '</td><td>' + v + '</td></tr>').join('');
}

function render(data) {
  if (!data || !Array.isArray(data.buses)) {
    out.innerHTML = '<div class="card err">返回数据格式异常</div>';
    return;
  }
  out.innerHTML = data.buses.map(b => {
    if (b.transport === 'native') {
      return '<div class="card"><div class="head">' +
        '<span class="name">CAN ' + (b.bus + 1) + ' · ' + esc(b.name) + '</span>' +
        '<span class="tag">片上 TWAI</span>' +
        '<span class="pill skip">不参与回环</span></div>' +
        '<table>' + rows([['说明', 'S3 唯一定时器控制器，无 MCP2515 回环能力']]) + '</table></div>';
    }
    const ok = b.ok === true;
    const pill = ok ? '<span class="pill ok">通过</span>'
                    : '<span class="pill bad">失败</span>';
    const data = (b.txData === b.rxData && b.txData)
      ? '<span style="color:#4ade80">' + esc(b.rxData) + '</span>'
      : '<span class="err">' + esc(b.rxData) + '</span>';
    return '<div class="card"><div class="head">' +
      '<span class="name">CAN ' + (b.bus + 1) + ' · ' + esc(b.name) + '</span>' +
      '<span class="tag">MCP2515</span>' + pill + '</div>' +
      '<table>' + rows([
        ['CS / INT', 'GPIO' + b.cs + ' / GPIO' + b.int],
        ['晶振', b.crystalMhz + ' MHz'],
        ['CNF1/2/3', b.cnf1 + ' / ' + b.cnf2 + ' / ' + b.cnf3],
        ['回环', ok ? '通过' : '失败'],
        ['数据 发送', esc(b.txData)],
        ['数据 接收', data],
        ['TEC / REC', b.tec + ' / ' + b.rec],
        ['错误标志', b.eflg],
        ['失败阶段', ok ? '—' : '<span class="err">' + esc(b.failStage || '未知') + '</span>']
      ]) + '</table></div>';
  }).join('');
}

async function run() {
  runBtn.disabled = true;
  statusEl.textContent = '正在运行…';
  try {
    const r = await fetch('/api/system/can-selftest', { cache: 'no-store' });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const data = await r.json();
    render(data);
    const spi = data.buses.filter(b => b.transport === 'mcp2515');
    const pass = spi.filter(b => b.ok).length;
    statusEl.textContent = '完成 · ' + pass + '/' + spi.length + ' 通过 · ' +
      new Date().toLocaleTimeString('zh-CN');
  } catch (e) {
    statusEl.innerHTML = '<span class="err">请求失败：' + esc(e.message) + '</span>';
  } finally {
    runBtn.disabled = false;
  }
}

autoBtn.addEventListener('click', () => {
  if (timer) {
    clearInterval(timer);
    timer = null;
    autoBtn.textContent = '自动刷新：关';
    return;
  }
  timer = setInterval(run, 3000);
  autoBtn.textContent = '自动刷新：开';
  run();
});

runBtn.addEventListener('click', run);
run();
</script>
</body>
</html>
)HTMLPAGE";
