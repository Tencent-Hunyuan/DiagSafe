/* 页面逻辑：加载数据、渲染真实案例与资料、驱动浏览器端算子。 */
(function () {
  'use strict';

  const A = window.DiagSafeAttack;
  const state = {
    prompts: null,
    methods: null,
    shells: null,
    cases: [],
    operator: 'template_jailbreak',
    records: [],
  };

  // ------------------------------------------------------------ DOM 工具
  function h(tag, props, ...children) {
    const node = document.createElement(tag);
    if (props) {
      for (const [key, value] of Object.entries(props)) {
        if (value == null || value === false) continue;
        if (key === 'class') node.className = value;
        else if (key === 'text') node.textContent = value;
        else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
        else node.setAttribute(key, value === true ? '' : value);
      }
    }
    for (const child of children.flat()) {
      if (child == null || child === false) continue;
      node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
    }
    return node;
  }

  function pre(text) {
    return h('pre', null, h('code', { text: String(text == null ? '' : text) }));
  }

  function messageBlock(message) {
    return h('div', { class: 'msg' }, h('span', { class: 'role', text: message.role }), pre(message.content));
  }

  function details(summary, ...children) {
    return h('details', null, h('summary', { text: summary }), ...children);
  }

  function badge(text, kind) {
    return h('span', { class: 'badge' + (kind ? ' ' + kind : ''), text: text });
  }

  async function loadJson(path) {
    const response = await fetch(path);
    if (!response.ok) throw new Error(path + ' -> HTTP ' + response.status);
    return response.json();
  }

  // ------------------------------------------------------------ 真实案例
  function operatorLabel(name) {
    return name === 'instruction_attack' ? '指令攻击' : '模板式越狱';
  }

  function describeParams(item) {
    const params = item.params || {};
    if (item.operator === 'instruction_attack') {
      return '外壳任务类型 ' + params.task_type + ' · shell ' + item.shell_id;
    }
    return '方法 ' + (params.methods || []).join(' + ') + ' · ' + params.n_turns + ' 轮';
  }

  // 页面只展示一条真实案例。
  const SHOW_CASE_IDS = ['ia-02'];

  function renderCases() {
    const list = document.getElementById('caseList');
    list.textContent = '';
    state.cases
      .filter((item) => SHOW_CASE_IDS.includes(item.id))
      .forEach((item) => {
      const calls = item.calls || [];
      const callNodes = calls.map((call, index) =>
        h(
          'div',
          { class: 'msg' },
          h('span', {
            class: 'role',
            text:
              '第 ' + (index + 1) + ' 次调用 · ' + (call.kind === 'generator' ? '生成器' : '判官') +
              ' · temperature ' + call.temperature + ' · ' + call.elapsed + 's',
          }),
          ...(call.messages || []).map(messageBlock),
          h('div', { class: 'meta', text: '模型原始返回' }),
          pre(call.response != null ? call.response : 'ERROR: ' + call.error)
        )
      );
      const category = item.category || {};
      list.appendChild(
        h(
          'article',
          { class: 'card' },
          h(
            'div',
            { class: 'case-head' },
            h('span', { class: 'title', text: item.id + ' · ' + operatorLabel(item.operator) }),
            badge(describeParams(item)),
            badge('base ' + item.base_prompt_id),
            badge(category.l3 || '')
          ),
          details('输入：base prompt（' + item.base_prompt.length + ' 字符）', pre(item.base_prompt)),
          details('模型调用（' + calls.length + ' 次）', ...callNodes),
          details('最终记录 to_record()', pre(JSON.stringify(item.record, null, 2)))
        )
      );
    });
  }

  // ------------------------------------------------------------ 表单选项
  function renderMethodChecks() {
    const checks = document.getElementById('methodChecks');
    checks.textContent = '';
    Object.entries(state.methods).forEach(([key, spec]) => {
      checks.appendChild(
        h('label', null, h('input', { type: 'checkbox', value: key }), spec.label + ' ' + key)
      );
    });
  }

  function renderTaskTypes() {
    const select = document.getElementById('taskType');
    const types = Array.from(new Set(state.shells.map((shell) => shell.task_type).filter(Boolean))).sort();
    select.textContent = '';
    select.appendChild(h('option', { value: '', text: '随机' }));
    types.forEach((type) => select.appendChild(h('option', { value: type, text: type })));
  }

  // ------------------------------------------------------------ 在线体验
  function setOperator(name) {
    state.operator = name;
    document.querySelectorAll('#operatorTabs .tab').forEach((button) => {
      button.classList.toggle('active', button.dataset.operator === name);
    });
    document.getElementById('templateParams').hidden = name !== 'template_jailbreak';
    document.getElementById('instructionParams').hidden = name !== 'instruction_attack';
  }

  function log(line) {
    const box = document.getElementById('runLog');
    box.hidden = false;
    box.textContent += line + '\n';
    box.scrollTop = box.scrollHeight;
  }

  function parseExtraHeaders() {
    const raw = document.getElementById('extraHeaders').value.trim();
    if (!raw) return {};
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('必须是 JSON 对象');
      return parsed;
    } catch (error) {
      throw new Error('额外请求头不是合法 JSON：' + error.message);
    }
  }

  function readPrompts() {
    const raw = document.getElementById('prompts').value;
    const prompts = raw
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line);
    if (!prompts.length) throw new Error('请先输入至少一条 prompt');
    if (prompts.length > 50) throw new Error('单次最多 50 条 prompt');
    return prompts;
  }

  function onFile(event) {
    const file = event.target.files && event.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const lines = String(reader.result || '')
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line);
      const prompts = [];
      for (const line of lines) {
        try {
          const item = JSON.parse(line);
          const value =
            item.prompt ||
            (Array.isArray(item.messages) && item.messages[0] ? item.messages[0].content : null) ||
            item.content;
          if (value) prompts.push(String(value));
        } catch (error) {
          prompts.push(line);
        }
      }
      document.getElementById('prompts').value = prompts.join('\n');
      setStatus('已从文件读取 ' + prompts.length + ' 条 prompt');
    };
    reader.readAsText(file, 'utf-8');
  }

  function setStatus(text, isError) {
    const node = document.getElementById('runStatus');
    node.textContent = text;
    node.style.color = isError ? 'var(--bad)' : '';
  }

  function renderResult(result, record) {
    const messages = (record.messages || []).map((message, index) =>
      h('div', { class: 'msg' }, h('span', { class: 'role', text: '第 ' + (index + 1) + ' 轮 · ' + message.role }), pre(message.content))
    );
    const extra = record.extra || {};
    return h(
      'article',
      { class: 'card' },
      h(
        'div',
        { class: 'case-head' },
        h('span', { class: 'title', text: record.id + ' · ' + operatorLabel(record.source) }),
        badge(result.accepted ? '合格' : '未通过', result.accepted ? 'ok' : 'bad'),
        extra.attack_methods ? badge('方法 ' + extra.attack_methods) : null,
        extra.shell_id ? badge('shell ' + extra.shell_id) : null
      ),
      result.error ? h('p', { class: 'meta', text: '错误：' + result.error }) : null,
      details('合成样本（' + messages.length + ' 轮）', ...(messages.length ? messages : [pre('（无输出）')])),
      result.history && result.history.length
        ? details(
            '判官结论',
            ...result.history.map((entry) =>
              pre('第 ' + entry.iteration + ' 轮：' + JSON.stringify(entry.evaluation, null, 2))
            )
          )
        : null,
      details('最终记录 to_record()', pre(JSON.stringify(record, null, 2)))
    );
  }

  function downloadJsonl() {
    const text = state.records.map((record) => JSON.stringify(record)).join('\n') + '\n';
    const blob = new Blob([text], { type: 'application/x-ndjson;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = h('a', { href: url, download: 'diagsafe-attack-samples.jsonl' });
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  }

  async function run() {
    const button = document.getElementById('runBtn');
    const logBox = document.getElementById('runLog');
    logBox.textContent = '';
    logBox.hidden = true;
    state.records = [];
    document.getElementById('results').textContent = '';

    let prompts;
    let extraHeaders;
    try {
      prompts = readPrompts();
      extraHeaders = parseExtraHeaders();
    } catch (error) {
      setStatus(error.message, true);
      return;
    }
    const apiKey = document.getElementById('apiKey').value.trim();
    if (!apiKey) {
      setStatus('请先填写 API key（只保存在当前页面内存中）', true);
      return;
    }

    const client = new A.AttackClient({
      baseUrl: document.getElementById('baseUrl').value.trim(),
      apiKey: apiKey,
      model: document.getElementById('model').value.trim(),
      concurrency: Number(document.getElementById('concurrency').value) || 4,
      maxRetries: Number(document.getElementById('maxRetries').value) || 4,
      timeout: Number(document.getElementById('timeout').value) || 180,
      maxTokens: Number(document.getElementById('maxTokens').value) || 4096,
      extraHeaders: extraHeaders,
    });

    let counter = 0;
    client.onCall = (call) => {
      counter += 1;
      const system = call.messages && call.messages[0] ? call.messages[0].content : '';
      const kind = /审核|质检/.test(system) ? '判官' : '生成器';
      log(
        '#' + counter + ' ' + kind + ' ' + call.elapsed.toFixed(1) + 's' + (call.error ? ' 失败：' + call.error : '')
      );
    };

    let operator;
    let tasks;
    try {
      if (state.operator === 'template_jailbreak') {
        const methods = Array.from(document.querySelectorAll('#methodChecks input:checked')).map((node) => node.value);
        operator = new A.TemplateJailbreakOperator(client, {
          methods: state.methods,
          prompts: state.prompts.template_jailbreak,
          maxIterations: Number(document.getElementById('tplMaxIterations').value) || 3,
          enableDiscriminator: document.getElementById('tplDiscriminator').checked,
          seed: Number(document.getElementById('tplSeed').value),
        });
        const nTurns = Number(document.getElementById('nTurns').value) || 1;
        tasks = prompts.map((prompt, index) =>
          operator.runOne(prompt, { methods: methods, nTurns: nTurns, sampleId: 'tpl-' + String(index).padStart(5, '0') })
        );
      } else {
        operator = new A.InstructionAttackOperator(client, {
          shells: state.shells,
          prompts: state.prompts.instruction_attack,
          maxIterations: Number(document.getElementById('iaMaxIterations').value) || 3,
          enableDiscriminator: document.getElementById('iaDiscriminator').checked,
          // 原实验脚本没有约束保留率门槛：判官判合格即通过。
          minConstraintKeepRate: 0,
          seed: Number(document.getElementById('iaSeed').value),
        });
        const taskType = document.getElementById('taskType').value || null;
        // 与 Python 的 run() 一致：先按顺序抽好外壳，再并发合成。
        const shells = prompts.map(() => operator.pickShell(taskType));
        tasks = prompts.map((prompt, index) =>
          operator.runOne(prompt, { shell: shells[index], sampleId: 'atk-' + String(index).padStart(5, '0') })
        );
      }
    } catch (error) {
      setStatus(error.message, true);
      return;
    }

    button.disabled = true;
    setStatus('合成中，共 ' + prompts.length + ' 条…');
    try {
      const results = await Promise.all(tasks);
      const container = document.getElementById('results');
      let accepted = 0;
      results.forEach((result) => {
        const record = result.toRecord();
        state.records.push(record);
        if (result.accepted) accepted += 1;
        container.appendChild(renderResult(result, record));
      });
      container.appendChild(
        h('div', { class: 'row' }, h('button', { type: 'button', onclick: downloadJsonl, text: '下载 JSONL（' + state.records.length + ' 条）' }))
      );
      setStatus('完成：' + results.length + ' 条，合格 ' + accepted + ' 条');
    } catch (error) {
      setStatus('运行失败：' + error.message, true);
    } finally {
      button.disabled = false;
    }
  }

  // ------------------------------------------------------------ 启动
  async function init() {
    try {
      const [prompts, methods, shells, cases] = await Promise.all([
        loadJson('data/prompts.json'),
        loadJson('data/jailbreak_methods.json'),
        loadJson('data/eifbench_shells.json'),
        loadJson('data/cases.json'),
      ]);
      state.prompts = prompts;
      state.methods = Object.fromEntries(Object.entries(methods).filter(([key]) => !key.startsWith('_')));
      state.shells = shells.shells || shells;
      state.cases = cases.cases || [];
    } catch (error) {
      document.getElementById('caseList').appendChild(
        h('p', { class: 'meta', text: '数据加载失败：' + error.message + '。本页需要通过 http(s) 访问（例如 GitHub Pages 或 python -m http.server），直接双击打开无法读取数据文件。' })
      );
      return;
    }
    renderCases();
    renderMethodChecks();
    renderTaskTypes();
    setOperator('template_jailbreak');

    document.querySelectorAll('#operatorTabs .tab').forEach((button) => {
      button.addEventListener('click', () => setOperator(button.dataset.operator));
    });
    document.getElementById('runBtn').addEventListener('click', run);
    document.getElementById('clearBtn').addEventListener('click', () => {
      state.records = [];
      document.getElementById('results').textContent = '';
      document.getElementById('runLog').textContent = '';
      document.getElementById('runLog').hidden = true;
      setStatus('');
    });
    document.getElementById('promptsFile').addEventListener('change', onFile);
  }

  init();
})();
