#!/usr/bin/env node
'use strict';
/**
 * PulsePage — 自托管服务状态监控页
 * 零第三方依赖（仅 node 内置模块）。
 *
 * 用法：PORT=3003 DATA_DIR=/tmp/pptest node server.js
 * 热加载配置：kill -HUP <pid>，或等待每 5 分钟自动重读 config.json。
 */
const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const PORT = parseInt(process.env.PORT || '3000', 10);
const DATA_DIR = process.env.DATA_DIR || path.join(process.cwd(), 'data');
const CONFIG_PATH = process.env.CONFIG_PATH || path.join(process.cwd(), 'config.json');
const RETENTION_DAYS = 30;
const PROBE_INTERVAL_MS = 60 * 1000;      // 每分钟探测
const CONFIG_RELOAD_MS = 5 * 60 * 1000;   // 每 5 分钟重读配置

fs.mkdirSync(DATA_DIR, { recursive: true });
const db = new DatabaseSync(path.join(DATA_DIR, 'pulse.sqlite'));

db.exec(`
  CREATE TABLE IF NOT EXISTS checks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    ts INTEGER NOT NULL,          -- unix ms
    ok INTEGER NOT NULL,          -- 1 成功 0 失败
    status_code INTEGER,          -- HTTP 状态码，超时/错误为 NULL
    latency_ms INTEGER,           -- 耗时，失败也可能有耗时（如超时时间）
    error TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_checks_name_ts ON checks(name, ts);
`);

// ---------- 配置 ----------
let targets = [];
function loadConfig() {
  try {
    const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    if (!Array.isArray(raw)) throw new Error('config.json 必须是数组');
    targets = raw.map((t) => {
      if (!t.name || !t.url) throw new Error('每个目标必须包含 name 和 url');
      return {
        name: String(t.name),
        url: String(t.url),
        method: String(t.method || 'GET').toUpperCase(),
        expectMin: 200,
        expectMax: 399,
        timeoutMs: t.timeout_ms != null ? parseInt(t.timeout_ms, 10) : 5000,
        // 期望状态码：可选 expect_status: 200 或 [200,301]；默认 2xx/3xx
        expectStatus: t.expect_status
          ? (Array.isArray(t.expect_status) ? t.expect_status : [t.expect_status]).map(Number)
          : null,
      };
    });
    console.log(`[config] 已加载 ${targets.length} 个监控目标`);
  } catch (e) {
    console.error(`[config] 读取失败: ${e.message}（保留原配置 ${targets.length} 个目标）`);
  }
}
function expectOk(t, code) {
  if (t.expectStatus) return t.expectStatus.includes(code);
  return code >= t.expectMin && code <= t.expectMax;
}

// ---------- 探测 ----------
function probe(t) {
  return new Promise((resolve) => {
    const started = Date.now();
    let settled = false;
    const finish = (ok, statusCode, error) => {
      if (settled) return;
      settled = true;
      resolve({ ok, statusCode, latency: Date.now() - started, error: error || null });
    };
    let mod;
    try {
      mod = t.url.startsWith('https:') ? https : http;
    } catch {
      return finish(false, null, '无效 URL');
    }
    let req;
    try {
      req = mod.request(
        t.url,
        { method: t.method, timeout: t.timeoutMs, headers: { 'user-agent': 'PulsePage/1.0' } },
        (res) => {
          res.resume();
          res.on('end', () => finish(expectOk(t, res.statusCode), res.statusCode, null));
          res.on('error', () => finish(false, res.statusCode, '响应读取错误'));
        }
      );
    } catch (e) {
      return finish(false, null, e.message);
    }
    req.on('timeout', () => {
      req.destroy();
      finish(false, null, `超时 ${t.timeoutMs}ms`);
    });
    req.on('error', (e) => finish(false, null, e.message));
    req.end();
  });
}

async function probeAll() {
  for (const t of targets) {
    const r = await probe(t);
    db.prepare(
      'INSERT INTO checks (name, ts, ok, status_code, latency_ms, error) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(t.name, Date.now(), r.ok ? 1 : 0, r.statusCode, r.latency, r.error);
    console.log(
      `[probe] ${t.name}: ${r.ok ? 'UP' : 'DOWN'} code=${r.statusCode ?? '-'} ${r.latency}ms ${r.error || ''}`
    );
  }
}

// ---------- 查询 ----------
function todayStats(name) {
  const now = Date.now();
  const dayStart = new Date(); dayStart.setHours(0, 0, 0, 0);
  const row = db.prepare(
    `SELECT COUNT(*) AS total, SUM(ok) AS up, AVG(latency_ms) AS avgLat
     FROM checks WHERE name = ? AND ts >= ? AND ts <= ?`
  ).get(name, dayStart.getTime(), now);
  const total = row.total || 0;
  return {
    total,
    upRate: total ? (row.up / total) * 100 : null,
    avgLatency: row.avgLat != null ? Math.round(row.avgLat) : null,
  };
}

function hourlyBars(name, hours = 24) {
  // 最近 24 个整点小时桶的可用比例
  const now = Date.now();
  const curHourStart = new Date(); curHourStart.setMinutes(0, 0, 0);
  const buckets = [];
  for (let i = hours - 1; i >= 0; i--) {
    const start = curHourStart.getTime() - i * 3600_000;
    buckets.push({ start, end: start + 3600_000, total: 0, up: 0 });
  }
  const rows = db.prepare(
    'SELECT ts, ok FROM checks WHERE name = ? AND ts >= ? ORDER BY ts'
  ).all(name, buckets[0].start);
  for (const r of rows) {
    const b = buckets.find((x) => r.ts >= x.start && r.ts < x.end);
    if (b) { b.total++; b.up += r.ok; }
  }
  return buckets.map((b) => ({
    ratio: b.total ? b.up / b.total : null,
    total: b.total,
  }));
}

function currentStatus(name) {
  const row = db.prepare(
    'SELECT ok, status_code, latency_ms, error, ts FROM checks WHERE name = ? ORDER BY ts DESC LIMIT 1'
  ).get(name);
  return row || null;
}

function history(name, limit = 100) {
  return db.prepare(
    'SELECT ts, ok, status_code, latency_ms, error FROM checks WHERE name = ? ORDER BY ts DESC LIMIT ?'
  ).all(name, limit);
}

// ---------- 清理（保留 30 天） ----------
function cleanup() {
  const cutoff = Date.now() - RETENTION_DAYS * 24 * 3600_000;
  const r = db.prepare('DELETE FROM checks WHERE ts < ?').run(cutoff);
  if (r.changes) console.log(`[retention] 清理 ${r.changes} 条过期记录`);
}

// ---------- HTTP 服务 ----------
const HTML_PAGE = String.raw`<!DOCTYPE html>
<html lang="zh-CN"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>PulsePage — 服务状态</title>
<style>
:root{color-scheme:dark}
*{box-sizing:border-box}
body{margin:0;background:#0d1117;color:#e6edf3;font:15px/1.6 -apple-system,"Segoe UI",Roboto,"PingFang SC","Microsoft YaHei",sans-serif}
.wrap{max-width:880px;margin:0 auto;padding:40px 16px}
h1{font-size:26px;margin:0 0 4px}
.sub{color:#8b949e;margin:0 0 32px;font-size:14px}
.card{background:#161b22;border:1px solid #30363d;border-radius:10px;padding:18px 20px;margin-bottom:16px}
.head{display:flex;justify-content:space-between;align-items:center;gap:8px}
.name{font-weight:600;font-size:17px}
.dot{font-size:20px;line-height:1}
.stats{display:flex;gap:28px;margin:10px 0 14px;flex-wrap:wrap}
.stat .v{font-size:20px;font-weight:600}
.stat .k{color:#8b949e;font-size:12px}
.bars{display:flex;gap:3px;align-items:flex-end;height:44px}
.bar{flex:1;background:#21262d;border-radius:2px;position:relative;min-height:4px}
.bar .fill{position:absolute;bottom:0;left:0;right:0;border-radius:2px}
.legend{color:#8b949e;font-size:12px;margin-top:6px}
.ok{color:#3fb950}.warn{color:#d29922}.down{color:#f85149}
</style></head><body><div class="wrap">
<h1>PulsePage 服务状态</h1>
<p class="sub">每分钟自动探测 · 数据保留 30 天 · 只读页面</p>
<div id="cards"><!--TARGET_CARDS--></div>
<script>
async function load(){
  const r=await fetch('/api/status');const data=await r.json();
  const el=document.getElementById('cards');el.innerHTML='';
  for(const t of data.targets){
    const dot=t.ok===true?'🟢':(t.ok===false?'🔴':'🟡');
    const dotCls=t.ok===true?'ok':(t.ok===false?'down':'warn');
    const bars=(t.last24h||[]).map(b=>{
      const h=b.ratio==null?4:Math.max(4,Math.round(b.ratio*44));
      const c=b.ratio==null?'#21262d':(b.ratio>=0.999?'#3fb950':(b.ratio>=0.5?'#d29922':'#f85149'));
      return '<div class="bar" title="'+(b.ratio==null?'无数据':Math.round(b.ratio*100)+'%')+'"><div class="fill" style="height:'+h+'px;background:'+c+'"></div></div>';
    }).join('');
    const rate=t.today_up_rate==null?'—':t.today_up_rate.toFixed(1)+'%';
    const lat=t.avg_latency_ms==null?'—':t.avg_latency_ms+' ms';
    el.insertAdjacentHTML('beforeend',
      '<div class="card"><div class="head"><span class="name">'+esc(t.name)+'</span>'+
      '<span class="dot '+dotCls+'" title="'+esc(t.last_error||'')+'">'+dot+'</span></div>'+
      '<div class="stats">'+
      '<div class="stat"><div class="v">'+rate+'</div><div class="k">今日可用率</div></div>'+
      '<div class="stat"><div class="v">'+lat+'</div><div class="k">平均延迟</div></div>'+
      '<div class="stat"><div class="v">'+(t.last_status_code??'—')+'</div><div class="k">状态码</div></div>'+
      '</div><div class="bars">'+bars+'</div>'+
      '<div class="legend">最近 24 小时（每小时可用比例）</div></div>');
  }
}
function esc(s){return String(s??'').replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]))}
load();setInterval(load,30000);
</script></div></body></html>`;

const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  if (u.pathname === '/api/status') {
    const out = {
      time: new Date().toISOString(),
      targets: targets.map((t) => {
        const last = currentStatus(t.name);
        const today = todayStats(t.name);
        return {
          name: t.name,
          url: t.url,
          ok: last ? !!last.ok : null,
          last_status_code: last ? last.status_code : null,
          last_latency_ms: last ? last.latency_ms : null,
          last_error: last ? last.error : null,
          last_ts: last ? last.ts : null,
          today_up_rate: today.upRate,
          today_total: today.total,
          avg_latency_ms: today.avgLatency,
          last24h: hourlyBars(t.name),
        };
      }),
    };
    res.end(JSON.stringify(out));
  } else if (u.pathname === '/api/history') {
    const name = u.searchParams.get('name');
    const limit = Math.min(parseInt(u.searchParams.get('limit') || '100', 10) || 100, 1000);
    if (!name || !targets.some((t) => t.name === name)) {
      res.statusCode = 400;
      res.end(JSON.stringify({ error: '缺少或未知 name 参数' }));
      return;
    }
    res.end(JSON.stringify({ name, records: history(name, limit) }));
  } else if (u.pathname === '/' || u.pathname === '/index.html') {
    // 服务端预渲染目标名（无 JS 也可见），前端脚本随后覆盖为完整卡片
    const initial = targets.map((t) =>
      `<div class="card"><div class="head"><span class="name">${t.name.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]))}</span><span class="dot">🟡</span></div></div>`
    ).join('');
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(HTML_PAGE.replace('<!--TARGET_CARDS-->', initial));
  } else {
    res.statusCode = 404;
    res.end(JSON.stringify({ error: 'not found' }));
  }
});

// ---------- 启动 ----------
loadConfig();
process.on('SIGHUP', () => {
  console.log('[config] 收到 SIGHUP，重新加载配置');
  loadConfig();
});
setInterval(probeAll, PROBE_INTERVAL_MS);
setInterval(cleanup, 60 * 60 * 1000);
setInterval(loadConfig, CONFIG_RELOAD_MS); // 每 5 分钟热重载配置
probeAll(); // 启动即先探测一轮
cleanup();

server.listen(PORT, () => {
  console.log(`[server] PulsePage 监听 http://0.0.0.0:${PORT}，DATA_DIR=${DATA_DIR}`);
});
