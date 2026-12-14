'use strict';
// HR Payroll Tracker — zero-dependency Node server with JSON-file persistence.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = 3000;
const DATA_FILE = process.env.DATA_FILE || path.join(process.env.DATA_DIR || '/tmp', 'payroll-data.json');
const INDEX = fs.readFileSync(path.join(__dirname, 'public', 'index.html'));

let db = { employees: [], runs: [] };
try { db = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); } catch (_) { /* first start */ }
function save() {
  try { fs.writeFileSync(DATA_FILE, JSON.stringify(db)); } catch (e) { console.error('save failed', e.message); }
}

const round2 = (n) => Math.round(n * 100) / 100;
const num = (v) => { const n = Number(v); return Number.isFinite(n) && n >= 0 ? n : 0; };
const str = (v, max = 100) => String(v == null ? '' : v).trim().slice(0, max);
const id = () => crypto.randomBytes(6).toString('hex');
const net = (e) => round2(e.base + e.overtime + e.bonus - e.deductions);
const runTotal = (r) => round2(r.entries.reduce((s, e) => s + e.net, 0));

function send(res, code, body, type = 'application/json') {
  res.writeHead(code, { 'Content-Type': type, 'X-Content-Type-Options': 'nosniff' });
  res.end(type === 'application/json' ? JSON.stringify(body) : body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 1e5) { reject(new Error('too large')); req.destroy(); } });
    req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}

function validEmployee(b) {
  const name = str(b.name);
  const salary = num(b.annualSalary);
  if (!name) return { error: 'Name is required' };
  if (!salary) return { error: 'Annual salary must be greater than 0' };
  return { value: { name, department: str(b.department) || 'General', title: str(b.title), annualSalary: round2(salary), active: b.active !== false } };
}

async function route(req, res) {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname.replace(/\/+$/, '') || '/';
  const m = req.method;

  if (p === '/health') return send(res, 200, { status: 'ok' });
  if (p === '/' && m === 'GET') return send(res, 200, INDEX, 'text/html; charset=utf-8');

  if (p === '/api/summary' && m === 'GET') {
    const active = db.employees.filter((e) => e.active);
    const paid = db.runs.filter((r) => r.status === 'paid');
    return send(res, 200, {
      activeEmployees: active.length,
      monthlyBaseCost: round2(active.reduce((s, e) => s + e.annualSalary / 12, 0)),
      runs: db.runs.length,
      openRuns: db.runs.filter((r) => r.status !== 'paid').length,
      totalPaidYtd: round2(paid.reduce((s, r) => s + runTotal(r), 0)),
    });
  }

  if (p === '/api/employees') {
    if (m === 'GET') return send(res, 200, db.employees);
    if (m === 'POST') {
      const { value, error } = validEmployee(await readBody(req));
      if (error) return send(res, 400, { error });
      const emp = { id: id(), ...value };
      db.employees.push(emp); save();
      return send(res, 201, emp);
    }
  }

  let mt = p.match(/^\/api\/employees\/([a-f0-9]+)$/);
  if (mt) {
    const emp = db.employees.find((e) => e.id === mt[1]);
    if (!emp) return send(res, 404, { error: 'Employee not found' });
    if (m === 'PUT') {
      const { value, error } = validEmployee({ ...emp, ...(await readBody(req)) });
      if (error) return send(res, 400, { error });
      Object.assign(emp, value); save();
      return send(res, 200, emp);
    }
    if (m === 'DELETE') {
      emp.active = false; save(); // keep history, just deactivate
      return send(res, 200, emp);
    }
  }

  if (p === '/api/runs') {
    if (m === 'GET') return send(res, 200, db.runs.map((r) => ({ id: r.id, period: r.period, status: r.status, headcount: r.entries.length, total: runTotal(r) })));
    if (m === 'POST') {
      const b = await readBody(req);
      const period = str(b.period, 7);
      if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) return send(res, 400, { error: 'Period must be YYYY-MM' });
      if (db.runs.some((r) => r.period === period)) return send(res, 409, { error: 'A run for that period already exists' });
      const entries = db.employees.filter((e) => e.active).map((e) => {
        const en = { employeeId: e.id, name: e.name, department: e.department, base: round2(e.annualSalary / 12), overtime: 0, bonus: 0, deductions: 0, net: 0 };
        en.net = net(en); return en;
      });
      if (!entries.length) return send(res, 400, { error: 'Add at least one active employee first' });
      const run = { id: id(), period, status: 'draft', entries };
      db.runs.push(run); save();
      return send(res, 201, run);
    }
  }

  mt = p.match(/^\/api\/runs\/([a-f0-9]+)$/);
  if (mt && m === 'GET') {
    const run = db.runs.find((r) => r.id === mt[1]);
    return run ? send(res, 200, { ...run, total: runTotal(run) }) : send(res, 404, { error: 'Run not found' });
  }

  mt = p.match(/^\/api\/runs\/([a-f0-9]+)\/entries\/([a-f0-9]+)$/);
  if (mt && m === 'PUT') {
    const run = db.runs.find((r) => r.id === mt[1]);
    if (!run) return send(res, 404, { error: 'Run not found' });
    if (run.status !== 'draft') return send(res, 409, { error: 'Only draft runs can be edited' });
    const en = run.entries.find((e) => e.employeeId === mt[2]);
    if (!en) return send(res, 404, { error: 'Entry not found' });
    const b = await readBody(req);
    for (const k of ['overtime', 'bonus', 'deductions']) if (k in b) en[k] = round2(num(b[k]));
    en.net = net(en); save();
    return send(res, 200, en);
  }

  mt = p.match(/^\/api\/runs\/([a-f0-9]+)\/status$/);
  if (mt && m === 'POST') {
    const run = db.runs.find((r) => r.id === mt[1]);
    if (!run) return send(res, 404, { error: 'Run not found' });
    const next = { draft: 'approved', approved: 'paid' }[run.status];
    if (!next) return send(res, 409, { error: 'Run is already paid' });
    run.status = next; save();
    return send(res, 200, { id: run.id, status: run.status });
  }

  send(res, 404, { error: 'Not found' });
}

http.createServer((req, res) => {
  route(req, res).catch((e) => send(res, 400, { error: e.message === 'too large' ? 'Body too large' : 'Bad request' }));
}).listen(PORT, '0.0.0.0', () => console.log('HR Payroll Tracker listening on ' + PORT));
