'use strict';
/** Запуск PowerShell-скриптов сборщика, монитора и исправлений */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const PS_EXE = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const SCRIPTS_DIR = path.join(__dirname, '..', 'ps');
const WORK_DIR = path.join(os.tmpdir(), '1c-doktor');

function ensureWorkDir() {
  fs.mkdirSync(WORK_DIR, { recursive: true });
  return WORK_DIR;
}

/** Скрипты лежат в app.asar — PowerShell не может читать оттуда, копируем во временный каталог */
function materialize(name, seen) {
  ensureWorkDir();
  const src = path.join(SCRIPTS_DIR, name);
  const content = fs.readFileSync(src, 'utf8');
  const dst = path.join(WORK_DIR, name);
  fs.writeFileSync(dst, '\ufeff' + content.replace(/^\ufeff/, ''), 'utf8');
  // подключаемые модули: . (Join-Path $PSScriptRoot 'diskprobe.ps1')
  const done = seen || new Set([name]);
  for (const m of content.matchAll(/Join-Path \$PSScriptRoot '([\w.-]+\.ps1)'/g)) {
    if (!done.has(m[1])) { done.add(m[1]); materialize(m[1], done); }
  }
  return dst;
}

function tmpFile(prefix, ext) {
  ensureWorkDir();
  return path.join(WORK_DIR, `${prefix}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}${ext}`);
}

function baseArgs() {
  return ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass'];
}

/** Декодирование UTF-8 на уровне потока: многобайтные символы, разрезанные границей блока, не портятся */
function utf8Streams(child) {
  if (child.stdout) child.stdout.setEncoding('utf8');
  if (child.stderr) child.stderr.setEncoding('utf8');
}

function run(name, args, timeoutMs = 180000) {
  const script = materialize(name);
  return new Promise((resolve) => {
    const child = spawn(PS_EXE, [...baseArgs(), '-File', script, ...args], { windowsHide: true });
    utf8Streams(child);
    let stdout = '', stderr = '';
    const timer = setTimeout(() => { try { child.kill(); } catch (e) { /* ignore */ } }, timeoutMs);
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', (err) => { clearTimeout(timer); resolve({ code: -1, stdout, stderr: String(err) }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}

function readJson(file) {
  const txt = fs.readFileSync(file, 'utf8').replace(/^\ufeff/, '');
  return JSON.parse(txt);
}

function safeUnlink(f) { try { fs.unlinkSync(f); } catch (e) { /* ignore */ } }

/** Запуск скрипта, который пишет результат в JSON-файл (-OutFile) */
async function runJson(name, input, timeoutMs) {
  const out = tmpFile(name.replace('.ps1', ''), '.out.json');
  const args = ['-OutFile', out];
  let inFile = null;
  if (input !== undefined) {
    inFile = tmpFile(name.replace('.ps1', ''), '.in.json');
    fs.writeFileSync(inFile, JSON.stringify(input), 'utf8');
    args.unshift('-InputFile', inFile);
  }
  const res = await run(name, args, timeoutMs);
  try {
    if (!fs.existsSync(out)) throw new Error(`Скрипт ${name} не вернул результат (код ${res.code}). ${res.stderr.slice(0, 2000)}`);
    return readJson(out);
  } finally {
    safeUnlink(out);
    if (inFile) safeUnlink(inFile);
  }
}

function psQuote(s) { return "'" + String(s).replace(/'/g, "''") + "'"; }
function encode(cmd) { return Buffer.from(cmd, 'utf16le').toString('base64'); }

/** То же, но с повышением прав (запрос UAC). Одно окно UAC на пакет действий. */
async function runJsonElevated(name, input, timeoutMs = 600000) {
  const script = materialize(name);
  const out = tmpFile(name.replace('.ps1', ''), '.out.json');
  const inFile = tmpFile(name.replace('.ps1', ''), '.in.json');
  fs.writeFileSync(inFile, JSON.stringify(input), 'utf8');
  const inner = `& ${psQuote(script)} -InputFile ${psQuote(inFile)} -OutFile ${psQuote(out)}`;
  const innerArgs = `-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -EncodedCommand ${encode(inner)}`;
  const outer = `try { $p = Start-Process -FilePath ${psQuote(PS_EXE)} -Verb RunAs -Wait -PassThru -WindowStyle Hidden -ArgumentList ${psQuote(innerArgs)}; exit $p.ExitCode } catch { Write-Error $_.Exception.Message; exit 1223 }`;
  const res = await new Promise((resolve) => {
    const child = spawn(PS_EXE, [...baseArgs(), '-EncodedCommand', encode(outer)], { windowsHide: true });
    utf8Streams(child);
    let stderr = '';
    const timer = setTimeout(() => { try { child.kill(); } catch (e) { /* ignore */ } }, timeoutMs);
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', (err) => { clearTimeout(timer); resolve({ code: -1, stderr: String(err) }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, stderr }); });
  });
  try {
    if (!fs.existsSync(out)) {
      const cancelled = res.code === 1223 || /cancel|отмен/i.test(res.stderr);
      const err = new Error(cancelled ? 'Запрос прав администратора отклонён' : `Не удалось выполнить действие с правами администратора. ${res.stderr.slice(0, 1000)}`);
      err.cancelled = cancelled;
      throw err;
    }
    return readJson(out);
  } finally {
    safeUnlink(out);
    safeUnlink(inFile);
  }
}

/**
 * Потоковый скрипт (монитор): вызывает onLine для каждой строки JSON.
 * onExit(code, details) — details содержит хвост stderr/нестандартного вывода для диагностики.
 */
function stream(name, args, onLine, onExit) {
  const script = materialize(name);
  const child = spawn(PS_EXE, [...baseArgs(), '-File', script, ...args], { windowsHide: true });
  utf8Streams(child);
  let buf = '';
  let errTail = '';
  let otherTail = '';
  const keep = (acc, add) => (acc + add).slice(-4000);
  child.stdout.on('data', (d) => {
    buf += d;
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      if (line[0] !== '{') { otherTail = keep(otherTail, line + '\n'); continue; }
      try { onLine(JSON.parse(line)); } catch (e) { otherTail = keep(otherTail, line.slice(0, 300) + '\n'); }
    }
  });
  child.stderr.on('data', (d) => { errTail = keep(errTail, d); });
  let exited = false;
  const done = (code) => {
    if (exited) return;
    exited = true;
    if (onExit) onExit(code, (errTail || otherTail).trim());
  };
  child.on('close', (code) => done(code));
  child.on('error', (err) => { errTail = keep(errTail, String(err && err.message || err)); done(-1); });
  child.details = () => (errTail || otherTail).trim();
  return child;
}

/**
 * Запуск программы через Start-Process (ShellExecute корректно обрабатывает пути с пробелами
 * и кириллицей, строка аргументов передаётся как есть). Возвращает PID и точное время старта.
 */
function startProcess(exe, args, cwd) {
  const cmd = [
    '$ErrorActionPreference = "Stop"',
    `$p = Start-Process -FilePath ${psQuote(exe)}` + (args ? ` -ArgumentList ${psQuote(args)}` : '') + (cwd ? ` -WorkingDirectory ${psQuote(cwd)}` : '') + ' -PassThru',
    '$st = 0; try { $st = ([DateTimeOffset]$p.StartTime).ToUnixTimeMilliseconds() } catch {}',
    '[Console]::Out.WriteLine(("PID:{0}|{1}" -f $p.Id, $st))',
  ].join('; ');
  return new Promise((resolve, reject) => {
    const child = spawn(PS_EXE, [...baseArgs(), '-EncodedCommand', encode(cmd)], { windowsHide: true });
    utf8Streams(child);
    let out = '', err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', reject);
    child.on('close', () => {
      const m = /PID:(\d+)\|(\d+)/.exec(out);
      if (m) resolve({ pid: Number(m[1]), startedAt: Number(m[2]) || null });
      else reject(new Error((err || out || 'не удалось запустить процесс').trim().slice(0, 500)));
    });
  });
}

/** Мягкое закрытие окна процесса */
function closeProcessWindow(pid) {
  const cmd = `$p = Get-Process -Id ${Number(pid)} -ErrorAction SilentlyContinue; if ($p) { [void]$p.CloseMainWindow() }`;
  return new Promise((resolve) => {
    const child = spawn(PS_EXE, [...baseArgs(), '-EncodedCommand', encode(cmd)], { windowsHide: true });
    utf8Streams(child);
    child.on('close', () => resolve());
    child.on('error', () => resolve());
  });
}

module.exports = { run, runJson, runJsonElevated, stream, closeProcessWindow, startProcess, PS_EXE, WORK_DIR };
