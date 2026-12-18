'use strict';

const vscode = require('vscode');
const { randomBytes } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { discover, startStream } = require('./device');
const { startMcp } = require('./mcp');

function html(view, media) {
  const uri = file => view.asWebviewUri(vscode.Uri.joinPath(media, file)).toString();
  const replacements = {
    csp: view.cspSource, nonce: randomBytes(16).toString('hex'),
    style: uri('view.css'), tools: uri('format.js'), query: uri('query.js'), app: uri('view.js'),
  };
  return readFileSync(vscode.Uri.joinPath(media, 'index.html').fsPath, 'utf8')
    .replace(/\{\{(\w+)\}\}/g, (_, key) => replacements[key]);
}

function activate(context) {
  const media = vscode.Uri.joinPath(context.extensionUri, 'media');
  let session, endpoint;
  const changed = new vscode.EventEmitter();
  context.subscriptions.push(changed);
  if (vscode.lm?.registerMcpServerDefinitionProvider && vscode.McpHttpServerDefinition) {
    context.subscriptions.push(vscode.lm.registerMcpServerDefinitionProvider('itcNativeLogs.mcp', {
      onDidChangeMcpServerDefinitions: changed.event,
      provideMcpServerDefinitions() {
        return endpoint ? [new vscode.McpHttpServerDefinition('ITC 设备日志',
          vscode.Uri.parse(endpoint.url), endpoint.headers, context.extension.packageJSON.version)] : [];
      },
    }));
  }
  async function copyMcpConfig() {
    if (!endpoint) return vscode.window.showInformationMessage('请先在设备日志面板开启 MCP');
    const config = { type: 'http', url: endpoint.url, headers: endpoint.headers };
    const choice = await vscode.window.showQuickPick(['VS Code · mcp.json', 'Claude Code · .mcp.json', 'Codex · config.toml'], {
      title: '复制本次日志 MCP 配置（包含临时访问令牌，请勿提交到 Git）',
    });
    if (!choice || config.url !== endpoint?.url) return;
    const text = choice.startsWith('Codex') ?
      '[mcp_servers.itc-native-logs]\nurl = "' + config.url + '"\nhttp_headers = { Authorization = "' +
        config.headers.Authorization + '" }' :
      JSON.stringify({ [choice.startsWith('VS') ? 'servers' : 'mcpServers']: { 'itc-native-logs': config } }, null, 2);
    await vscode.env.clipboard.writeText(text);
    vscode.window.showInformationMessage('已复制本次配置，关闭日志 MCP 后失效。');
  }
  const provider = {
    resolveWebviewView(panel) {
      session?.dispose();
      const view = panel.webview;
      view.options = { enableScripts: true, localResourceRoots: [media] };
      let devices = [], stream, version = 0, disposed = false;
      const send = event => {
        if (!disposed) void view.postMessage(event).then(undefined, () => {});
      };
      const requests = new Map();
      let enabling = false, generation = 0;
      function query(name, args) {
        return new Promise((resolve, reject) => {
          const id = randomBytes(12).toString('hex');
          const timer = setTimeout(() => {
            requests.delete(id);
            reject(Error('日志面板未响应，请打开设备日志面板再试'));
          }, 4000);
          requests.set(id, { resolve, reject, timer });
          send({ type: 'query', name, args, id });
        });
      }
      function stopMcp() {
        generation++;
        for (const request of requests.values()) {
          clearTimeout(request.timer);
          request.reject(Error('本次日志共享已结束'));
        }
        requests.clear();
        if (!endpoint) return;
        endpoint.dispose();
        endpoint = undefined;
        changed.fire();
        send({ type: 'mcp', enabled: false });
      }
      async function toggleMcp() {
        if (endpoint) return stopMcp();
        if (enabling) return;
        enabling = true;
        const current = ++generation;
        try {
          const choice = await vscode.window.showWarningMessage(
            '允许 MCP 客户端读取本面板筛选后的日志？',
            { modal: true, detail: '包括当前和后续匹配的原文，可能含有令牌或个人信息。重置筛选会扩大共享范围。切换设备或重新采集时自动关闭。' },
            '开启只读共享');
          if (choice !== '开启只读共享' || disposed || current !== generation) return;
          const server = await startMcp(query);
          if (disposed || current !== generation) { server.dispose(); return; }
          endpoint = server;
          changed.fire();
          send({ type: 'mcp', enabled: true });
        } catch (error) {
          vscode.window.showErrorMessage('日志 MCP 启动失败，' + error.message);
        } finally { enabling = false; }
      }
      const stop = () => { stream?.stop(); stream = undefined; };
      async function refresh() {
        const request = ++version;
        const config = vscode.workspace.getConfiguration('itcNativeLogs');
        const results = await discover({ adbPath: config.get('adbPath'), hdcPath: config.get('hdcPath') });
        if (disposed || request !== version) return;
        devices = results.flatMap(result => result.devices);
        send({ type: 'devices', devices: devices.map(({ label, platform }) => ({ label, platform })),
          note: results.map(item => item.note).filter(Boolean).join(' · ') });
      }
      const listener = view.onDidReceiveMessage(async message => {
        switch (message?.type) {
          case 'toggleMcp': await toggleMcp(); break;
          case 'stopMcp': stopMcp(); break;
          case 'copyMcpConfig': await copyMcpConfig(); break;
          case 'queryResult': {
            const request = requests.get(message.id);
            if (!request) break;
            clearTimeout(request.timer);
            requests.delete(message.id);
            if (message.error) request.reject(Error(message.error));
            else request.resolve(message.result);
            break;
          }
          case 'ready':
          case 'refresh':
            stopMcp();
            stop();
            await refresh();
            break;
          case 'start': {
            stopMcp();
            const device = Number.isInteger(message.index) && devices[message.index];
            if (!device) return send({ type: 'status', active: false, reason: '请刷新设备后重试' });
            stop();
            try { stream = startStream(device, send); }
            catch (e) { send({ type: 'status', active: false, reason: e.message }); }
            break;
          }
          case 'clear':
            stream?.clear();
            send({ type: 'cleared' });
            break;
          case 'stop': stop(); break;
          case 'settings':
            await vscode.commands.executeCommand('workbench.action.openSettings', '@ext:itc-devtools.itc-native-logs');
            break;
          case 'copy':
            if (typeof message.text !== 'string' || message.text.length > 8 * 1024 * 1024) return;
            try {
              await vscode.env.clipboard.writeText(message.text);
              send({ type: 'copied', selection: !!message.selection, success: true });
            } catch { send({ type: 'copied', selection: !!message.selection, success: false }); }
            break;
        }
      });
      const current = { stop, stopMcp, dispose() {
        if (disposed) return;
        disposed = true;
        stopMcp();
        listener.dispose();
        stop();
      } };
      session = current;
      panel.onDidDispose(() => {
        current.dispose();
        if (session === current) session = undefined;
      });
      view.html = html(view, media);
    },
  };
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider('itcNativeLogs.stream', provider,
      { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.commands.registerCommand('itcNativeLogs.open', () =>
      vscode.commands.executeCommand('itcNativeLogs.stream.focus')),
    vscode.commands.registerCommand('itcNativeLogs.stop', () => session?.stop()),
    vscode.commands.registerCommand('itcNativeLogs.copyMcpConfig', copyMcpConfig),
    vscode.commands.registerCommand('itcNativeLogs.stopMcp', () => session?.stopMcp()),
    { dispose() { session?.dispose(); } }
  );
}

module.exports = { activate };
