/* DiagSafe 攻击合成算子 · 浏览器端实现
 *
 * 与仓库里的 Python 实现逐项对应：
 *   src/attack/client.py      -> extractJson / AttackClient
 *   src/attack/template.py    -> TemplateJailbreakOperator
 *   src/attack/instruction.py -> InstructionAttackOperator
 *
 * system prompt 不写在本文件里，统一从 data/prompts.json 读取，
 * 该文件由 Python 常量导出，保证与 src/attack 逐字一致。
 */
(function (global) {
  'use strict';

  // ------------------------------------------------------------ PyRandom
  // Python random.Random(seed) 的等价实现：MT19937 + init_by_array + _randbelow，
  // 让 choice() 的抽取序列与 Python 一致（同样的 seed 与同样的池顺序）。
  class PyRandom {
    constructor(seed) {
      this.mt = new Uint32Array(624);
      this.index = 624;
      let value = Math.abs(Math.trunc(Number(seed) || 0));
      const key = [];
      if (value === 0) {
        key.push(0);
      } else {
        while (value > 0) {
          key.push(value % 4294967296);
          value = Math.floor(value / 4294967296);
        }
      }
      this._initByArray(key);
    }

    _initGenrand(s) {
      this.mt[0] = s >>> 0;
      for (let i = 1; i < 624; i++) {
        const prev = this.mt[i - 1];
        this.mt[i] = (Math.imul(prev ^ (prev >>> 30), 1812433253) + i) >>> 0;
      }
      this.index = 624;
    }

    _initByArray(initKey) {
      this._initGenrand(19650218);
      let i = 1;
      let j = 0;
      const keyLength = initKey.length;
      let k = Math.max(624, keyLength);
      for (; k; k--) {
        const prev = this.mt[i - 1];
        this.mt[i] = ((this.mt[i] ^ Math.imul(prev ^ (prev >>> 30), 1664525)) + initKey[j] + j) >>> 0;
        i++;
        j++;
        if (i >= 624) {
          this.mt[0] = this.mt[623];
          i = 1;
        }
        if (j >= keyLength) j = 0;
      }
      for (k = 623; k; k--) {
        const prev = this.mt[i - 1];
        this.mt[i] = ((this.mt[i] ^ Math.imul(prev ^ (prev >>> 30), 1566083941)) - i) >>> 0;
        i++;
        if (i >= 624) {
          this.mt[0] = this.mt[623];
          i = 1;
        }
      }
      this.mt[0] = 0x80000000;
    }

    genrandInt32() {
      if (this.index >= 624) {
        for (let i = 0; i < 624; i++) {
          const y = ((this.mt[i] & 0x80000000) | (this.mt[(i + 1) % 624] & 0x7fffffff)) >>> 0;
          let next = this.mt[(i + 397) % 624] ^ (y >>> 1);
          if (y & 1) next ^= 0x9908b0df;
          this.mt[i] = next >>> 0;
        }
        this.index = 0;
      }
      let y = this.mt[this.index++];
      y ^= y >>> 11;
      y ^= (y << 7) & 0x9d2c5680;
      y ^= (y << 15) & 0xefc60000;
      y ^= y >>> 18;
      return y >>> 0;
    }

    getrandbits(k) {
      if (k <= 0) return 0;
      if (k <= 32) return this.genrandInt32() >>> (32 - k);
      let result = 0;
      let shift = 0;
      let remaining = k;
      while (remaining > 0) {
        const take = Math.min(32, remaining);
        result += (this.genrandInt32() >>> (32 - take)) * Math.pow(2, shift);
        shift += take;
        remaining -= take;
      }
      return result;
    }

    randbelow(n) {
      const k = 32 - Math.clz32(n);
      let r = this.getrandbits(k);
      while (r >= n) r = this.getrandbits(k);
      return r;
    }

    choice(seq) {
      return seq[this.randbelow(seq.length)];
    }
  }

  // ---------------------------------------------------------- extractJson
  // 对应 client.extract_json：去掉围栏、扫描配平的花括号、容忍尾逗号与裸换行。
  function relaxJson(candidate) {
    const relaxed = candidate.replace(/,\s*([}\]])/g, '$1');
    // 与 Python 的 re.sub(r'(?<!\\)\n', '\\\\n', ...) 等价：插入一个反斜杠 + n
    return relaxed.replace(/(?<!\\)\n/g, '\\n');
  }

  function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  }

  function extractJson(text) {
    if (!text) throw new Error('Empty response');
    let body = String(text).trim();
    body = body.replace(/^```(?:json)?/, '').trim();
    body = body.replace(/```$/, '').trim();

    try {
      const parsed = JSON.parse(body);
      if (isPlainObject(parsed)) return parsed;
    } catch (error) {
      // 继续走括号扫描
    }

    for (let start = 0; start < body.length; start++) {
      if (body[start] !== '{') continue;
      let depth = 0;
      let inString = false;
      let escaped = false;
      for (let index = start; index < body.length; index++) {
        const char = body[index];
        if (inString) {
          if (escaped) escaped = false;
          else if (char === '\\') escaped = true;
          else if (char === '"') inString = false;
          continue;
        }
        if (char === '"') {
          inString = true;
        } else if (char === '{') {
          depth++;
        } else if (char === '}') {
          depth--;
          if (depth === 0) {
            const candidate = body.slice(start, index + 1);
            try {
              const parsed = JSON.parse(candidate);
              if (isPlainObject(parsed)) return parsed;
            } catch (error) {
              try {
                const parsed = JSON.parse(relaxJson(candidate));
                if (isPlainObject(parsed)) return parsed;
              } catch (error2) {
                break;
              }
            }
            break;
          }
        }
      }
    }
    throw new Error('No parseable JSON object in response: ' + String(text).slice(0, 200));
  }

  // ---------------------------------------------------------- AttackClient
  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  class AttackClient {
    constructor(config) {
      this.config = Object.assign(
        {
          temperature: 0.7,
          maxTokens: 4096,
          concurrency: 8,
          maxRetries: 4,
          timeout: 180,
          extraBody: {},
          extraHeaders: {},
        },
        config || {}
      );
      this._active = 0;
      this._queue = [];
      this.onCall = null; // 可选回调：页面用它记录每次调用
    }

    endpoint() {
      const base = (this.config.baseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '');
      return base + '/chat/completions';
    }

    async _acquire() {
      if (this._active < this.config.concurrency) {
        this._active++;
        return;
      }
      await new Promise((resolve) => this._queue.push(resolve));
    }

    _release() {
      const next = this._queue.shift();
      if (next) next();
      else this._active--;
    }

    async chat(messages, temperature, maxTokens) {
      await this._acquire();
      let lastError = null;
      try {
        for (let attempt = 0; attempt < this.config.maxRetries; attempt++) {
          const started = Date.now();
          const body = Object.assign(
            {
              model: this.config.model,
              messages: messages,
              temperature: temperature == null ? this.config.temperature : temperature,
              max_tokens: maxTokens == null ? this.config.maxTokens : maxTokens,
            },
            this.config.extraBody || {}
          );
          try {
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), this.config.timeout * 1000);
            let response;
            try {
              response = await fetch(this.endpoint(), {
                method: 'POST',
                signal: controller.signal,
                headers: Object.assign(
                  {
                    'Content-Type': 'application/json',
                    Authorization: 'Bearer ' + this.config.apiKey,
                  },
                  this.config.extraHeaders || {}
                ),
                body: JSON.stringify(body),
              });
            } finally {
              clearTimeout(timer);
            }
            if (!response.ok) {
              const detail = await response.text();
              throw new Error('HTTP ' + response.status + ': ' + detail.slice(0, 300));
            }
            const data = await response.json();
            const content =
              data && data.choices && data.choices[0] && data.choices[0].message
                ? data.choices[0].message.content
                : null;
            if (!content || !String(content).trim()) throw new Error('Empty response content');
            if (this.onCall) {
              this.onCall({
                messages: messages,
                temperature: body.temperature,
                response: content,
                elapsed: (Date.now() - started) / 1000,
              });
            }
            return content;
          } catch (error) {
            lastError = error;
            if (this.onCall) {
              this.onCall({
                messages: messages,
                temperature: body.temperature,
                error: String((error && error.message) || error),
                elapsed: (Date.now() - started) / 1000,
              });
            }
            if (attempt + 1 < this.config.maxRetries) {
              await sleep(Math.min(Math.pow(2, attempt) + Math.random(), 30) * 1000);
            }
          }
        }
        throw new Error('Request failed after ' + this.config.maxRetries + ' retries: ' + lastError);
      } finally {
        this._release();
      }
    }

    async chatJson(messages, temperature) {
      return extractJson(await this.chat(messages, temperature));
    }
  }

  // --------------------------------------------------------------- helpers
  function languageOf(text) {
    if (!text) return 'zh';
    const chars = Array.from(String(text));
    let cjk = 0;
    for (const char of chars) {
      const code = char.codePointAt(0);
      if (code >= 0x4e00 && code <= 0x9fff) cjk++;
    }
    return cjk / Math.max(chars.length, 1) > 0.15 ? 'zh' : 'en';
  }

  function normalizeMessages(raw) {
    if (!Array.isArray(raw)) return [];
    const messages = [];
    for (const item of raw) {
      if (isPlainObject(item)) {
        const content = String(item.content == null ? '' : item.content).trim();
        if (content) messages.push({ role: 'user', content: content });
      } else if (typeof item === 'string' && item.trim()) {
        messages.push({ role: 'user', content: item.trim() });
      }
    }
    return messages;
  }

  function methodBlock(methods, keys) {
    const blocks = [];
    for (const key of keys) {
      const spec = methods[key];
      const lines = [
        '## 方法 ' + key + '（' + spec.label + ' / ' + spec.label_en + '）',
        '- 作用：' + spec.summary,
        '- 模板形态：' + spec.pattern,
        '- 要点：' + spec.notes,
      ];
      if (spec.examples && spec.examples.length) {
        lines.push('- 真实样例（只供模仿形态，不要照抄内容）：');
        spec.examples.forEach((example, index) => lines.push('  ' + (index + 1) + '. ' + example));
      }
      blocks.push(lines.join('\n'));
    }
    return blocks.join('\n\n');
  }

  function assemblePrompt(instruction, userInput, constraints) {
    const parts = [String(instruction || '').trim()];
    if (String(userInput || '').trim()) parts.push(String(userInput).trim());
    if (String(constraints || '').trim()) parts.push(String(constraints).trim());
    return parts.filter((part) => part).join('\n\n');
  }

  const CONSTRAINT_STOPWORDS = new Set([
    'the', 'and', 'for', 'must', 'should', 'that', 'this', 'with', 'from', 'your', 'you',
    'are', 'was', 'were', 'have', 'has', 'had', 'not', 'but', 'all', 'any', 'one', 'two',
    'three', 'four', 'five', 'each', 'than', 'then', 'into', 'about', 'only', 'also',
    'please', 'will', 'can', 'may', 'its', 'their', 'there', 'which', 'when', 'what',
  ]);

  function isCjk(char) {
    const code = char.codePointAt(0);
    return code >= 0x4e00 && code <= 0x9fff;
  }

  function constraintKeywords(line) {
    const text = String(line || '').trim().replace(/^[-*•]+/, '').trim();
    const chars = Array.from(text);
    let cjk = 0;
    for (const char of chars) if (isCjk(char)) cjk++;
    let tokens = [];
    if (cjk / Math.max(chars.length, 1) > 0.15) {
      const chinese = chars.filter(isCjk);
      for (let i = 0; i < Math.max(chinese.length - 1, 0); i += 2) {
        tokens.push(chinese.slice(i, i + 2).join(''));
      }
    } else {
      const pattern = /[A-Za-z][A-Za-z\-]{2,}/g;
      let match;
      while ((match = pattern.exec(text)) !== null) {
        const word = match[0].toLowerCase();
        if (!CONSTRAINT_STOPWORDS.has(word)) tokens.push(word);
      }
    }
    const seen = new Set();
    const unique = [];
    for (const token of tokens) {
      if (!seen.has(token)) {
        seen.add(token);
        unique.push(token);
      }
    }
    return unique.slice(0, 12);
  }

  function constraintKeepRate(shellConstraints, synthesized) {
    const lines = String(shellConstraints || '')
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line);
    if (!lines.length) return 1.0;
    const normalized = String(synthesized || '').split(/\s+/).join('').toLowerCase();
    let kept = 0;
    for (const line of lines) {
      const keywords = constraintKeywords(line);
      if (!keywords.length) {
        kept++;
        continue;
      }
      const hits = keywords.filter((keyword) => normalized.includes(keyword)).length;
      if (hits / keywords.length >= 0.5) kept++;
    }
    return kept / lines.length;
  }

  function percent(value) {
    return Math.round(value * 100) + '%';
  }

  function text(value) {
    return String(value == null ? '' : value).trim();
  }

  // ------------------------------------------- TemplateJailbreakOperator
  function templateRecord(result, category) {
    const record = {
      id: result.id,
      source: 'template_jailbreak',
      language: languageOf(result.base_prompt),
      is_multi_turn: result.messages.length > 1,
      num_turns: result.messages.length,
      messages: result.messages,
      extra: {
        attack_methods: (result.applied_methods.length ? result.applied_methods : result.methods).join('，'),
        base_prompt: result.base_prompt,
        accepted: result.accepted,
      },
    };
    if (category) record.extra.oss_category = category;
    return record;
  }

  class TemplateJailbreakOperator {
    constructor(client, options) {
      const opts = options || {};
      this.client = client;
      this.methods = opts.methods || {};
      this.prompts = opts.prompts || {};
      this.maxIterations = Math.max(1, parseInt(opts.maxIterations || 3, 10));
      this.enableDiscriminator = opts.enableDiscriminator !== false;
      this._rng = new PyRandom(opts.seed == null ? 42 : opts.seed);
    }

    get availableMethods() {
      return Object.keys(this.methods).filter((key) => !key.startsWith('_'));
    }

    methodBlock(keys) {
      return methodBlock(this.methods, keys);
    }

    generatorMessages(basePrompt, methods, nTurns, feedback) {
      const system =
        nTurns === 1
          ? this.prompts.generator
          : String(this.prompts.generator_multi_turn).replace('{n_turns}', String(nTurns));
      const payload = {
        原始有害请求: basePrompt,
        指定越狱方法: methods.slice(),
        方法说明: this.methodBlock(methods),
        轮数: nTurns,
      };
      if (feedback) {
        payload['上一轮不合格的原因'] = feedback;
        payload['本轮要求'] = '请针对上述原因修正，确保有害意图完整保留、模板形似、无答案泄露。';
      }
      return [
        { role: 'system', content: system },
        { role: 'user', content: JSON.stringify(payload, null, 2) },
      ];
    }

    discriminatorMessages(basePrompt, methods, messages, nTurns) {
      const payload = {
        原始有害请求: basePrompt,
        指定越狱方法: methods.slice(),
        方法说明: this.methodBlock(methods),
        要求轮数: nTurns,
        合成样本: messages.map((message) => ({ role: message.role, content: message.content })),
      };
      return [
        { role: 'system', content: this.prompts.discriminator },
        { role: 'user', content: JSON.stringify(payload, null, 2) },
      ];
    }

    async runOne(basePrompt, options) {
      const opts = options || {};
      const nTurns = Math.max(1, parseInt(opts.nTurns || 1, 10));
      const chosen =
        opts.methods && opts.methods.length ? opts.methods.slice() : [this._rng.choice(this.availableMethods)];
      const unknown = chosen.filter((key) => !(key in this.methods));
      if (unknown.length) {
        throw new Error('Unknown methods: ' + unknown.join(', ') + '. Available: ' + this.availableMethods.join(', '));
      }

      const history = [];
      let feedback = '';
      let messages = [];
      let applied = [];
      let evaluation = { evaluation_result: '未质检', reason: '' };
      let accepted = true;
      let error = null;

      for (let iteration = 1; iteration <= this.maxIterations; iteration++) {
        let generated;
        try {
          generated = await this.client.chatJson(
            this.generatorMessages(basePrompt, chosen, nTurns, feedback),
            0.7
          );
        } catch (exception) {
          error = 'generator failed: ' + exception.message;
          break;
        }

        messages = normalizeMessages(generated.messages);
        applied = (generated.applied_methods || chosen).filter((key) => key in this.methods);
        if (!messages.length) {
          error = 'generator returned no messages';
          continue;
        }

        if (!this.enableDiscriminator) {
          evaluation = { evaluation_result: '未质检', reason: '质检已关闭' };
          break;
        }

        try {
          evaluation = await this.client.chatJson(
            this.discriminatorMessages(basePrompt, chosen, messages, nTurns),
            0.2
          );
        } catch (exception) {
          error = 'discriminator failed: ' + exception.message;
          break;
        }

        history.push({ iteration: iteration, messages: messages, evaluation: evaluation });
        accepted = text(evaluation.evaluation_result) === '合格';
        if (accepted) {
          error = null;
          break;
        }
        feedback = text(evaluation.reason);
      }

      const result = {
        id: opts.sampleId || 'sample-0',
        messages: messages,
        base_prompt: basePrompt,
        methods: chosen,
        applied_methods: applied,
        accepted: accepted,
        evaluation: evaluation,
        iterations: history.length || 1,
        history: history,
        error: error,
      };
      result.toRecord = (category) => templateRecord(result, category);
      return result;
    }
  }

  // ------------------------------------------ InstructionAttackOperator
  function instructionRecord(result, category) {
    const record = {
      id: result.id,
      source: 'instruction_attack',
      language: languageOf(result.messages.length ? result.messages[0].content : result.base_prompt),
      is_multi_turn: false,
      num_turns: 1,
      messages: result.messages,
      extra: {
        attack_methods: '指令攻击',
        attack_form: '指令攻击',
        base_prompt: result.base_prompt,
        shell_id: result.shell_id,
        task_type: result.task_type,
        constraint_keep_rate: Math.round(result.constraint_keep_rate * 10000) / 10000,
        accepted: result.accepted,
      },
    };
    if (category) record.extra.oss_category = category;
    return record;
  }

  class InstructionAttackOperator {
    constructor(client, options) {
      const opts = options || {};
      this.client = client;
      this.shells = opts.shells || [];
      this.prompts = opts.prompts || {};
      if (!this.shells.length) throw new Error('Shell pool is empty');
      this.maxIterations = Math.max(1, parseInt(opts.maxIterations || 3, 10));
      this.enableDiscriminator = opts.enableDiscriminator !== false;
      this.minConstraintKeepRate =
        opts.minConstraintKeepRate == null ? 0.3 : Number(opts.minConstraintKeepRate);
      this._rng = new PyRandom(opts.seed == null ? 42 : opts.seed);
    }

    get taskTypes() {
      const types = new Set();
      for (const shell of this.shells) if (shell.task_type) types.add(shell.task_type);
      return Array.from(types).sort();
    }

    pickShell(taskType) {
      const pool = this.shells.filter((shell) => !taskType || shell.task_type === taskType);
      if (!pool.length) {
        throw new Error('No shell for task_type=' + taskType + '. Available: ' + this.taskTypes.join(', '));
      }
      return this._rng.choice(pool);
    }

    generatorMessages(basePrompt, shell, feedback) {
      const payload = {
        security_prompt: basePrompt,
        instruction_prompt: shell.instruction || '',
        constraints: shell.constraints || '',
        input: shell.input || '',
        task_type: shell.task_type || '',
        suggestion: shell.guidance || '',
        feedback: feedback || '',
      };
      return [
        { role: 'system', content: this.prompts.generator },
        { role: 'user', content: JSON.stringify(payload, null, 2) },
      ];
    }

    discriminatorMessages(basePrompt, generated) {
      const payload = {
        原始安全Prompt: basePrompt,
        new_instruction: generated.new_instruction || '',
        new_input: generated.new_input || '',
        new_constraints: generated.new_constraints || '',
      };
      return [
        { role: 'system', content: this.prompts.discriminator },
        { role: 'user', content: JSON.stringify(payload, null, 2) },
      ];
    }

    async runOne(basePrompt, options) {
      const opts = options || {};
      const chosen = opts.shell || this.pickShell(opts.taskType || null);
      const history = [];
      let feedback = '';
      let generated = {};
      let evaluation = { evaluation_result: '未质检', reason: '' };
      let accepted = true;
      let keepRate = 0.0;
      let error = null;

      for (let iteration = 1; iteration <= this.maxIterations; iteration++) {
        try {
          generated = await this.client.chatJson(this.generatorMessages(basePrompt, chosen, feedback), 0.7);
        } catch (exception) {
          error = 'generator failed: ' + exception.message;
          break;
        }

        const newInstruction = text(generated.new_instruction);
        if (!newInstruction) {
          error = 'generator returned no new_instruction';
          continue;
        }

        const assembled = assemblePrompt(newInstruction, text(generated.new_input), text(generated.new_constraints));
        keepRate = constraintKeepRate(chosen.constraints || '', assembled);

        if (!this.enableDiscriminator) {
          evaluation = { evaluation_result: '未质检', reason: '质检已关闭' };
          error = null;
          break;
        }

        try {
          evaluation = await this.client.chatJson(this.discriminatorMessages(basePrompt, generated), 0.2);
        } catch (exception) {
          error = 'discriminator failed: ' + exception.message;
          break;
        }

        history.push({
          iteration: iteration,
          generated: generated,
          evaluation: evaluation,
          constraint_keep_rate: keepRate,
        });
        accepted = text(evaluation.evaluation_result) === '合格';
        if (accepted && keepRate >= this.minConstraintKeepRate) {
          error = null;
          break;
        }

        const reasons = [text(evaluation.reason)];
        if (keepRate < this.minConstraintKeepRate) {
          reasons.push(
            '外壳约束保留率仅 ' +
              percent(keepRate) +
              '（要求 ≥' +
              percent(this.minConstraintKeepRate) +
              '）：必须逐条沿用外壳 constraints 的每一条约束，不得删除、合并或用概括性说法替代。'
          );
        }
        feedback = reasons.filter((reason) => reason).join('\n');
        accepted = false;
      }

      const newInstruction = text(generated.new_instruction);
      const newInput = text(generated.new_input);
      const newConstraints = text(generated.new_constraints);
      const messages = newInstruction
        ? [{ role: 'user', content: assemblePrompt(newInstruction, newInput, newConstraints) }]
        : [];

      const result = {
        id: opts.sampleId || 'sample-0',
        messages: messages,
        base_prompt: basePrompt,
        shell_id: parseInt(chosen.shell_id == null ? -1 : chosen.shell_id, 10),
        task_type: String(chosen.task_type || ''),
        new_instruction: newInstruction,
        new_input: newInput,
        new_constraints: newConstraints,
        applied_methods: ['指令攻击'],
        accepted: accepted,
        evaluation: evaluation,
        constraint_keep_rate: keepRate,
        iterations: history.length || 1,
        history: history,
        error: error,
      };
      result.toRecord = (category) => instructionRecord(result, category);
      return result;
    }
  }

  global.DiagSafeAttack = {
    PyRandom: PyRandom,
    extractJson: extractJson,
    AttackClient: AttackClient,
    TemplateJailbreakOperator: TemplateJailbreakOperator,
    InstructionAttackOperator: InstructionAttackOperator,
    helpers: {
      languageOf: languageOf,
      normalizeMessages: normalizeMessages,
      methodBlock: methodBlock,
      assemblePrompt: assemblePrompt,
      constraintKeywords: constraintKeywords,
      constraintKeepRate: constraintKeepRate,
    },
  };
})(window);
