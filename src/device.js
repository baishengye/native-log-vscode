'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn, execFile } = require('node:child_process');
const { promisify } = require('node:util');
const readline = require('node:readline');
const { createAssembler, parseTargets, parseProcesses } = require('./parse');
const exec = promisify(execFile);

function executable(platform, settings) {
  const android = platform === 'android';
  const tool = android ? 'adb' : 'hdc';
  const configured = settings[tool + 'Path']?.trim();
  if (configured) {
    if (!path.isAbsolute(configured)) throw Error(tool + 'Path 需要填写绝对路径');
    return configured;
  }
  const binary = process.platform === 'win32' ? tool + '.exe' : tool;
  const env = process.env;
  const candidates = (env.PATH || '').split(path.delimiter).map(p => p.replace(/^"|"$/g, ''));
  const sdks = android ? [env.ANDROID_HOME, env.ANDROID_SDK_ROOT] :
    [env.DEVECO_SDK_HOME, env.OHOS_SDK_HOME, env.HOS_SDK_HOME];
  for (const sdk of sdks.filter(Boolean)) {
    for (const subdir of android ? ['platform-tools'] :
      ['toolchains', 'openharmony/toolchains', 'default/openharmony/toolchains']) {
      candidates.push(path.join(sdk, subdir));
    }
  }
  for (const dir of candidates) {
    if (!path.isAbsolute(dir)) continue;
    const file = path.join(dir, binary);
    if (fs.existsSync(file)) return file;
  }
  throw Error('未找到 ' + tool + '，请在设置中填写 itcNativeLogs.' + tool + 'Path');
}

async function discover(settings) {
  return Promise.all(['android', 'harmony'].map(async platform => {
    const android = platform === 'android';
    const name = android ? 'Android' : 'HarmonyOS';
    try {
      const file = executable(platform, settings);
      const { stdout } = await exec(file, android ? ['devices', '-l'] : ['list', 'targets'],
        { windowsHide: true, timeout: 7000 });
      const devices = parseTargets(platform, stdout).map(d => ({ ...d, file }));
      const hint = android && /\s(unauthorized|offline)\b/.test(stdout) ? '，请检查 USB 调试授权' : '';
      return { devices, note: devices.length ? '' : name + ' 暂无在线设备' + hint };
    } catch (e) {
      return { devices: [], note: name + ' · ' + e.message.slice(0, 260) };
    }
  }));
}

function commands(device) {
  const android = device.platform === 'android';
  const prefix = [android ? '-s' : '-t', device.id];
  return {
    logs: prefix.concat(android ? ['logcat', '-v', 'threadtime', '-T', '300'] : ['shell', 'hilog']),
    processes: [['ps', '-A', '-o', 'PID,ARGS'], ['ps', '-ef'], ['ps', '-A'], ['ps']]
      .map(args => prefix.concat('shell', args)),
  };
}

// All command arguments originate from device enumeration or fixed strings.
// Filters stay in the view, so they cannot become shell commands.
function startStream(device, send) {
  const args = commands(device);
  const child = spawn(device.file, args.logs, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let closed = false, stderr = '', pending = [], size = 0, dropped = 0, table = new Map();
  let psIndex = 0, refreshTimer, reported = false;
  const controller = new AbortController();
  const assembler = createAssembler(device.platform, row => {
    if (closed) return;
    if (!row.bundle) row.bundle = table.get(row.pid) || '';
    pending.push(row);
    size += row.raw.length;
    while (pending.length > 1200 || size > 768 * 1024) {
      size -= pending.shift().raw.length;
      dropped++;
    }
  });
  const reader = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  reader.on('line', assembler.feed);
  const batchTimer = setInterval(flush, 120);
  function flush() {
    if (pending.length || dropped) send({ type: 'rows', rows: pending, dropped });
    pending = [];
    size = dropped = 0;
  }

  async function refreshProcesses() {
    for (let offset = 0; offset < args.processes.length; offset++) {
      const i = (psIndex + offset) % args.processes.length;
      try {
        const { stdout } = await exec(device.file, args.processes[i], {
          windowsHide: true, timeout: 4500, maxBuffer: 4 * 1024 * 1024, signal: controller.signal,
        });
        if (closed) return;
        const next = parseProcesses(stdout);
        if (!next.size) continue;
        psIndex = i;
        table = next;
        send({ type: 'processes', entries: Array.from(table), warning: '' });
        reported = false;
        break;
      } catch {
        if (closed) return;
      }
      if (offset === args.processes.length - 1 && !reported) {
        send({ type: 'processes', entries: [], warning: '无法读取进程表，部分包名可能无法识别' });
        reported = true;
      }
    }
    if (!closed) refreshTimer = setTimeout(refreshProcesses, 4000);
  }

  function stop(reason = '') {
    if (closed) return;
    reader.close();
    assembler.flush();
    flush();
    closed = true;
    clearInterval(batchTimer);
    clearTimeout(refreshTimer);
    controller.abort();
    if (child.exitCode === null && !child.killed) child.kill();
    send({ type: 'status', active: false, reason });
  }
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', data => { stderr = (stderr + data).slice(-450); });
  child.on('error', error => stop(error.message));
  reader.on('error', error => stop(error.message));
  child.on('close', code => stop(stderr.trim() || '日志连接已结束（' + code + '），请检查设备后重新开始'));
  child.on('spawn', () => {
    if (closed) return;
    send({ type: 'status', active: true, reason: '' });
    refreshProcesses();
  });
  return { stop, clear() { assembler.flush(); pending = []; size = dropped = 0; } };
}

module.exports = { discover, startStream, commands };
