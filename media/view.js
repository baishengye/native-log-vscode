'use strict';

(() => {
  const vscode = acquireVsCodeApi();
  const { filterFor, formatMessage } = window.LogTools;
  const $ = id => document.getElementById(id);
  const post = (type, data) => vscode.postMessage({ type, ...data });
  const pressed = (id, flag) => $(id).setAttribute('aria-pressed', String(flag));
  const filters = ['tag', 'bundle', 'keyword', 'level'];
  const state = vscode.getState() || {};
  const height = 24;
  const list = $('scroll'), spacer = $('spacer');
  let devices = [], active = false, scanning = true, follow = true;
  let records = [], visible = [], pids = new Map(), selected = null, raw = false;
  let size = 0, dropped = 0, sequence = 0, pendingFrame = false, copyTimer;
  let snapshot, dragging = false, anchorIndex = -1;
  const body = $('body');
  function selectedText() {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed) return '';
    const inPane = el => el.contains(sel.anchorNode) && el.contains(sel.focusNode);
    return inPane(spacer) || inPane(body) || inPane($('meta')) ? sel.toString() : '';
  }
  function releaseSelection() {
    if (selectedText()) window.getSelection().removeAllRanges();
    dragging = false;
    snapshot = null;
    anchorIndex = -1;
    $('selection').disabled = true;
  }
  function copySelection() {
    const text = selectedText();
    if (text) post('copy', { text, selection: true });
  }
  $('selection').onmousedown = e => e.preventDefault();
  $('selection').onclick = copySelection;
  document.addEventListener('copy', e => {
    if (!selectedText() || e.target.closest?.('input')) return;
    e.preventDefault();
    copySelection();
  });
  document.addEventListener('selectionchange', () => {
    const hasText = !!selectedText();
    $('selection').disabled = !hasText;
    if (!dragging && snapshot && !hasText) {
      releaseSelection();
      update();
    }
  });
  spacer.addEventListener('pointerdown', e => {
    if (e.button !== 0) return;
    const entry = e.target.closest('.entry');
    if (!entry) return;
    setFollow(false);
    snapshot ||= visible.slice();
    anchorIndex = Number(entry.dataset.index);
    dragging = true;
  });
  function endDrag() {
    if (!dragging) return;
    dragging = false;
    if (!selectedText()) {
      releaseSelection();
      update();
    }
  }
  window.addEventListener('pointerup', endDrag);
  window.addEventListener('pointercancel', endDrag);
  window.addEventListener('blur', endDrag);
  let match = () => true;
  const oaName = () => devices[$('device').selectedIndex]?.platform === 'harmony'
    ? 'com.itc.oa.harmonys' : 'com.itc.oa';
  function notice(text) {
    $('notice').textContent = text || '';
    $('notice').hidden = !text;
  }
  function setFollow(flag) {
    if (flag && snapshot) { releaseSelection(); spacer.style.height = visible.length * height + 'px'; schedule(); }
    follow = flag;
    pressed('follow', follow);
    $('follow').title = follow ? '暂停自动滚动，继续收集日志' : '滚动到最新日志并自动跟随';
    if (flag) list.scrollTop = Math.max(0, visible.length * height - list.clientHeight);
  }
  function filter() {
    releaseSelection();
    const current = Object.fromEntries(filters.map(key => [key, $(key).value]));
    // Do not persist searches or any part of the captured logs.
    vscode.setState({ ...vscode.getState(), level: current.level, tag: current.tag, bundle: current.bundle });
    pressed('oa', current.bundle === oaName());
    pressed('go', current.tag === 'GoLog');
    match = filterFor(current);
    visible = records.filter(match);
    if (selected && !visible.includes(selected)) closeDetails();
    setFollow(true);
    update();
  }

  function update() {
    $('count').textContent = visible.length.toLocaleString() + ' / ' + records.length.toLocaleString() +
      (dropped ? ' · 丢弃 ' + dropped : '');
    $('count').title = '匹配条数 / 当前缓存条数';
    $('empty').hidden = !!visible.length;
    $('empty').textContent = records.length ? '没有匹配的日志，试试重置过滤条件' :
      active ? '正在等待设备日志…' : scanning ? '正在查找 Android 和 HarmonyOS 设备…' :
      devices.length ? '选择设备并开始采集，点击日志可查看 JSON 和原文' : '连接设备并开启 USB 调试，然后刷新设备';
    spacer.style.height = (snapshot || visible).length * height + 'px';
    if (follow) setFollow(true);
    schedule();
  }

  function append(rows) {
    for (const row of rows) {
      row.key = ++sequence;
      if (!row.bundle) row.bundle = pids.get(row.pid) || '';
      size += row.raw.length;
      records.push(row);
      if (match(row)) visible.push(row);
    }
    let removed = 0;
    while (records.length > 5000 || size > 4 * 1024 * 1024) {
      const expired = records.shift();
      size -= expired.raw.length;
      if (visible[0] === expired) { visible.shift(); removed++; }
    }
    if (!follow && !snapshot && removed) list.scrollTop = Math.max(0, list.scrollTop - removed * height);
    update();
  }

  function schedule() {
    if (pendingFrame) return;
    pendingFrame = true;
    requestAnimationFrame(() => {
      pendingFrame = false;
      const rows = snapshot || visible;
      let start = Math.max(0, Math.floor(list.scrollTop / height) - 4);
      let end = Math.min(rows.length, start + Math.ceil(list.clientHeight / height) + 9);
      // Keep native Range endpoints alive as the pointer crosses virtual pages.
      if (snapshot) {
        start = Math.min(start, anchorIndex);
        end = Math.max(end, anchorIndex + 1);
        const focus = window.getSelection()?.focusNode?.parentElement?.closest('.entry');
        if (focus) {
          start = Math.min(start, Number(focus.dataset.index));
          end = Math.max(end, Number(focus.dataset.index) + 1);
        }
      }
      const keep = new Set(rows.slice(start, end).map(r => 'log-' + r.key));
      for (const child of Array.from(spacer.children)) {
        if (!keep.has(child.id)) child.remove();
      }
      let cursor = spacer.firstElementChild;
      for (let i = start; i < end; i++) {
        const row = rows[i];
        if (cursor?.id === 'log-' + row.key) {
          cursor.dataset.index = i;
          cursor.style.top = i * height + 'px';
          cursor.setAttribute('aria-selected', String(selected === row));
          if (!snapshot && row.bundle && cursor.children[3].textContent !== row.bundle) {
            cursor.children[3].textContent = cursor.children[3].title = row.bundle;
          }
          cursor = cursor.nextElementSibling;
          continue;
        }
        const entry = document.createElement('div');
        entry.dataset.index = i;
        entry.className = 'entry columns';
        entry.id = 'log-' + row.key;
        entry.style.top = i * height + 'px';
        entry.dataset.level = row.level;
        entry.setAttribute('role', 'option');
        entry.setAttribute('aria-selected', String(selected === row));
        const values = [row.time.split(/\s+/).pop(), row.level, row.pid,
          row.bundle || '—', row.tag, row.summary.replace(/[\t\r\n]+/g, ' ')];
        for (let j = 0; j < values.length; j++) {
          const span = document.createElement('span');
          span.textContent = values[j];
          if (j < 5) span.title = values[j];
          entry.appendChild(span);
        }
        entry.onclick = () => { if (!selectedText()) show(row); };
        spacer.insertBefore(entry, cursor);
      }
      $('heading').firstElementChild.style.width = list.clientWidth + 'px';
      $('heading').firstElementChild.style.transform = 'translateX(' + -list.scrollLeft + 'px)';
      if (follow) setFollow(true);
    });
  }

  function show(row) {
    selected = row;
    setFollow(false);
    $('detail').hidden = $('split').hidden = false;
    list.setAttribute('aria-activedescendant', 'log-' + row.key);
    $('meta').textContent = [row.time, row.level === row.nativeLevel ? row.level :
      row.level + ' (原生 ' + row.nativeLevel + ')', row.domain, row.tag, row.bundle,
      'PID ' + row.pid + ' / TID ' + row.tid, row.source].filter(Boolean).join(' · ');
    pressed('raw', raw);
    pressed('formatted', !raw);
    updateWrap();
    $('body').textContent = raw ? row.raw : formatMessage(row.source ? row.summary : row.message);
    body.scrollTop = body.scrollLeft = 0;
    $('copy').textContent = '复制';
    schedule();
  }
  function closeDetails() {
    selected = null;
    $('detail').hidden = $('split').hidden = true;
    $('body').textContent = $('meta').textContent = '';
    list.removeAttribute('aria-activedescendant');
    schedule();
  }
  function clear() {
    releaseSelection();
    list.scrollLeft = 0;
    size = dropped = 0;
    records = [];
    visible = [];
    closeDetails();
    setFollow(true);
    update();
  }
  function controls() {
    $('live').classList.toggle('active', active);
    $('state').textContent = active ? '采集中' : scanning ? '扫描中' : '未采集';
    $('device').disabled = active || !devices.length || scanning;
    $('run').disabled = scanning || !devices.length;
    $('run').textContent = active ? '停止采集' : '开始采集';
    $('refresh').disabled = active || scanning;
    update();
  }
  function deviceChanged() {
    post('stopMcp');
    if ($('oa').getAttribute('aria-pressed') === 'true') $('bundle').value = oaName();
    pids.clear();
    clear();
    filter();
  }
  $('device').onchange = deviceChanged;
  $('refresh').onclick = () => { scanning = true; notice(''); controls(); post('refresh'); };
  $('run').onclick = () => {
    if (!active) {
      notice('');
      pids.clear();
      clear();
      post('start', { index: $('device').selectedIndex });
    } else post('stop');
    $('run').disabled = $('refresh').disabled = $('device').disabled = true;
  };
  $('clear').onclick = () => post('clear');
  $('follow').onclick = () => setFollow(!follow);
  $('mcp').onclick = () => post('toggleMcp');
  $('config').onclick = () => post('copyMcpConfig');
  $('settings').onclick = () => post('settings');
  $('reset').onclick = () => {
    for (const name of filters) $(name).value = name === 'level' ? 'V' : '';
    filter();
  };
  $('oa').onclick = () => { $('bundle').value = $('bundle').value === oaName() ? '' : oaName(); filter(); };
  $('go').onclick = () => { $('tag').value = $('tag').value === 'GoLog' ? '' : 'GoLog'; filter(); };
  for (const name of filters) {
    if (state[name]) $(name).value = state[name];
    $(name).oninput = filter;
  }
  $('close').onclick = closeDetails;
  $('formatted').onclick = () => { raw = false; show(selected); };
  $('raw').onclick = () => { raw = true; show(selected); };
  $('copy').onmousedown = e => e.preventDefault();
  $('copy').onclick = () => post('copy', { text: selectedText() || body.textContent });
  let wrapFormatted = state.wrapFormatted ?? true, wrapRaw = state.wrapRaw ?? false;
  function updateWrap() {
    const wrap = raw ? wrapRaw : wrapFormatted;
    body.classList.toggle('wrap', wrap);
    pressed('wrap', wrap);
  }
  $('wrap').onclick = () => {
    if (raw) wrapRaw = !wrapRaw;
    else wrapFormatted = !wrapFormatted;
    updateWrap();
    vscode.setState({ ...vscode.getState(), wrapFormatted, wrapRaw });
  };
  const divider = $('split');
  function resize(px) {
    const width = Math.min(divider.parentElement.clientWidth - 280, Math.max(310, px));
    $('detail').style.setProperty('--detail-width', width + 'px');
  }
  divider.onpointerdown = e => {
    if (e.button !== 0) return;
    e.preventDefault();
    divider.setPointerCapture(e.pointerId);
  };
  divider.onpointermove = e => {
    if (divider.hasPointerCapture(e.pointerId)) resize(divider.parentElement.getBoundingClientRect().right - e.clientX);
  };
  divider.ondblclick = () => $('detail').style.removeProperty('--detail-width');
  divider.onkeydown = e => {
    if (!['ArrowLeft', 'ArrowRight'].includes(e.key)) return;
    e.preventDefault();
    resize($('detail').offsetWidth + (e.key === 'ArrowLeft' ? 30 : -30));
  };
  for (const pane of [list, body]) {
    pane.addEventListener('wheel', e => {
      if (!e.shiftKey || e.deltaX || !e.deltaY || pane.scrollWidth <= pane.clientWidth) return;
      e.preventDefault();
      pane.scrollLeft += e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? pane.clientWidth : 1);
    }, { passive: false });
  }
  let lastX = 0;
  list.onscroll = () => {
    if (list.scrollLeft !== lastX) {
      lastX = list.scrollLeft;
      if (lastX > 0) setFollow(false);
    }
    if (follow && list.scrollHeight - list.scrollTop - list.clientHeight > 2) setFollow(false);
    schedule();
  };
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && selectedText()) { releaseSelection(); update(); return; }
    if (e.key === 'Escape' && selected) { closeDetails(); list.focus(); }
    if (selectedText() || document.activeElement !== list || !visible.length || !['ArrowDown', 'ArrowUp'].includes(e.key)) return;
    e.preventDefault();
    const delta = e.key === 'ArrowDown' ? 1 : -1;
    const index = selected ? visible.indexOf(selected) + delta : Math.floor(list.scrollTop / height);
    const i = Math.max(0, Math.min(visible.length - 1, index));
    show(visible[i]);
    if (i * height < list.scrollTop) list.scrollTop = i * height;
    if ((i + 1) * height > list.scrollTop + list.clientHeight) list.scrollTop = (i + 1) * height - list.clientHeight;
  });
  new ResizeObserver(update).observe(list);
  window.addEventListener('message', ({ data }) => {
    switch (data.type) {
      case 'mcp':
        $('mcp').textContent = data.enabled ? '关闭 MCP' : '开启 MCP';
        pressed('mcp', data.enabled);
        $('config').hidden = !data.enabled;
        break;
      case 'query':
        try {
          const result = window.LogQuery.run(data.name, data.args, visible, {
            active, platform: devices[$('device').selectedIndex]?.platform || null, dropped,
          });
          post('queryResult', { id: data.id, result });
        } catch (error) { post('queryResult', { id: data.id, error: error.message }); }
        break;
      case 'devices': {
        const previous = $('device').selectedOptions[0]?.textContent;
        scanning = false;
        devices = data.devices;
        $('device').replaceChildren(...devices.map(d => new Option(d.label)));
        const index = devices.findIndex(d => d.label === previous);
        if (index >= 0) $('device').selectedIndex = index;
        if (!devices.length) $('device').add(new Option('没有可用设备'));
        $('device').title = data.note;
        notice(!devices.length ? data.note : '');
        if (index < 0) deviceChanged();
        controls();
        break;
      }
      case 'status':
        active = data.active;
        notice(data.reason);
        controls();
        break;
      case 'processes': {
        pids = new Map(data.entries);
        if (data.warning) notice(data.warning);
        else if (active) notice('');
        let changed = false;
        for (const row of records) {
          if (row.bundle || !pids.has(row.pid)) continue;
          row.bundle = pids.get(row.pid);
          changed = true;
        }
        if (changed) {
          visible = records.filter(match);
          update();
        }
        break;
      }
      case 'rows': dropped += data.dropped; append(data.rows); break;
      case 'cleared': clear(); break;
      case 'copied':
        const target = data.selection ? $('selection') : $('copy');
        target.textContent = data.success ? '已复制' : '复制失败';
        clearTimeout(copyTimer);
        copyTimer = setTimeout(() => { $('copy').textContent = '复制'; $('selection').textContent = '复制选区'; }, 1500);
        break;
    }
  });
  filter();
  post('ready');
})();
