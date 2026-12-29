'use strict'
const { Schema } = require('koishi')
const { plain, done, waiting, exclude, question, decide, classify } = require('./policy')

exports.name = 'foxy-continuation'
exports.inject = ['chatluna', 'chatluna_character', 'chatluna_character_trigger']
const num = (value, max, title) => Schema.number().min(1).max(max).step(1).default(value).description(title)
exports.Config = Schema.object({
  groups: Schema.array(Schema.string()).default([]).description('群聊白名单，逐条填写群号。留空完全停用。'),
  observe: Schema.boolean().default(true).description('观察模式，只记录判断，不触发回复。配置判断模型后仍会调用该模型。'),
  model: Schema.string().default('').description('可选的 ChatLuna 判断模型（平台/模型名）。留空仅使用本地规则。'),
  window: num(45, 300, '一般接话时限（秒）'),
  questionWindow: num(120, 600, '机器人提问后等待时间（秒）'),
  merge: num(2, 8, '合并连续消息的等待时间（秒），最长等 8 秒'),
  interruptions: num(3, 10, '其他人累计插话多少条后结束'),
  turns: num(2, 5, '每次主动唤醒后最多补触发次数'),
  minute: num(2, 5, '每群一分钟内最多补触发次数'),
  fiveMinutes: num(5, 15, '每群五分钟内最多补触发次数'),
  debug: Schema.boolean().default(false).description('实际运行时也记录判定。日志不含消息正文。')
})

const explicit = new Set(['Mention or quote trigger', 'Nickname trigger'])
const reason = 'Foxy continuation: same user continuing a direct conversation'
exports.apply = (ctx, cfg) => {
  const service = ctx.chatluna_character
  const store = ctx.chatluna_character_trigger
  const log = ctx.logger(exports.name)
  const groups = new Set(cfg.groups.map(x => x.trim()).filter(Boolean))
  if (!groups.size) return
  const pending = new Map()
  const windows = new Map(), budgets = new Map(), inflight = new WeakMap()
  let disposed = false
  const allowed = s => !disposed && !s.isDirect && groups.has(s.guildId) && s.userId && s.userId !== s.selfId
  const key = s => [s.platform, s.selfId, s.guildId, s.userId].join(':')
  const report = (w, verdict, why) => {
    if (cfg.observe || cfg.debug) log.info('群 %s | %s | %s | %s', w.group, cfg.observe ? '观察' : '执行', verdict, why)
  }
  function cancel(w) {
    w.rev++
    w.stop?.()
    w.stop = null
    w.controller?.abort()
    w.controller = null
  }
  function end(w, why) {
    if (!w || windows.get(w.id) !== w) return
    windows.delete(w.id)
    cancel(w)
    w.expire?.()
    if (why) report(w, 'END', why)
  }
  function clear(sessionKey) {
    for (const w of windows.values()) if (w.sessionKey === sessionKey) end(w)
  }
  ctx.on('dispose', () => {
    disposed = true
    for (const w of windows.values()) end(w)
    for (const p of pending.values()) p.abort()
    pending.clear()
    budgets.clear()
  })
  ctx.on('chatluna_character/clear-chat-history', e => clear(e.sessionKey))
  ctx.on('chatluna_character/before-chat', e => {
    if (e.triggerReason === reason) pending.delete(e.sessionKey)
    else pending.get(e.sessionKey)?.abort()
    clear(e.sessionKey)
  })
  ctx.on('chatluna_character/after-chat', e => {
    const { session: s, focusMessage: focus, messages, triggerReason, sessionKey } = e
    if (!allowed(s) || sessionKey !== 'group:' + s.guildId || focus?.id !== s.userId ||
        !s.messageId || focus.messageId !== s.messageId) return
    const turns = explicit.has(triggerReason) ? 0 : triggerReason === reason ? inflight.get(s) : undefined
    if (turns == null || turns >= cfg.turns) return
    const last = messages.at(-1)
    if (last?.id !== s.selfId || !e.lastResponseMessage) return
    const reply = plain(last.content).slice(-500)
    if (!reply || done(reply) || !/[\p{L}\p{N}]/u.test(reply)) return
    clear(sessionKey)
    const ttl = 1000 * (question(reply) ? cfg.questionWindow : cfg.window)
    const w = { id: key(s), group: s.guildId, sessionKey, turns, reply, ask: plain(focus.content).slice(-400),
      rev: 0, others: [], parts: [], seen: new Set([s.messageId]), until: Date.now() + ttl }
    windows.set(w.id, w)
    w.expire = ctx.setTimeout(() => end(w, '超时'), ttl)
  })

  function schedule(w, s, delay) {
    const rev = w.rev
    w.stop = ctx.setTimeout(() => {
      run(w, s, rev).catch(() => {
        if (rev === w.rev) end(w, '调用异常，放弃接话')
      })
    }, delay)
  }
  function ready(w, s, rev) {
    if (disposed || rev !== w.rev || windows.get(w.id) !== w) return
    if (Date.now() >= w.until || service.isForceMute(s)) return end(w, '过期或强制静默')
    const last = service.getMessages(w.sessionKey)?.at(-1)
    if (s.quote || s.stripped?.appel || last?.messageId !== s.messageId || last.id !== s.userId) return end(w, '焦点已改变或消息未被收录')
    const info = store.get(w.sessionKey)
    if (!info || info.messageWait || info.pendingNextReplies?.some(p => p.groups.some(g =>
      g.predicates.some(v => v.userId === s.userId || v.userId === 'all')))) return end(w, '原生触发优先')
    if (service.isResponseLocked(s)) return end(w, '已有回复进行中')
    if (service.isMute(s)) return schedule(w, s, 750)
    return last
  }
  async function run(w, s, rev) {
    if (!ready(w, s, rev)) return
    const data = { ask: w.ask, reply: w.reply, text: w.parts.join('\n').slice(-600), others: w.others }
    let verdict = decide(data)
    const model = cfg.model.trim()
    if (model && !waiting(data.text) && !done(data.text)) {
      w.controller = new AbortController()
      const signal = AbortSignal.any([w.controller.signal, AbortSignal.timeout(6000)])
      verdict = await Promise.race([classify(ctx, model, data, signal),
        new Promise((_, reject) => signal.addEventListener('abort', () => reject(Error('cancel')), { once: true }))])
      if (w.rev !== rev) return
      w.controller = null
    }
    const msg = ready(w, s, rev)
    if (!msg) return
    const source = model && !waiting(data.text) ? '模型' : '规则'
    if (verdict === 'WAIT') {
      report(w, verdict, source)
      w.parts = []
      w.start = 0
      return
    }
    if (verdict !== 'REPLY') return end(w, source)
    const now = Date.now()
    const recent = (budgets.get(w.group) || []).filter(t => now - t < 300000)
    if (recent.length >= cfg.fiveMinutes || recent.filter(t => now - t < 60000).length >= cfg.minute)
      return end(w, '群频率上限')
    budgets.set(w.group, [...recent, now])
    end(w)
    if (cfg.observe) return report(w, verdict, source)
    inflight.set(s, w.turns + 1)
    try {
      const controller = new AbortController()
      pending.set(w.sessionKey, controller)
      const ok = await service.triggerCollect(s, reason, msg, controller.signal, false)
      report(w, ok ? 'REPLY' : 'END', ok ? source : 'Character 未执行')
    } catch {
      log.warn('触发失败，已停止本轮接话')
    } finally {
      pending.delete(w.sessionKey)
      inflight.delete(s)
    }
  }

  ctx.on('message', s => {
    if (!allowed(s) || !s.messageId) return
    pending.get('group:' + s.guildId)?.abort()
    for (const w of windows.values()) {
      if (w.sessionKey !== 'group:' + s.guildId || !w.id.startsWith(s.platform + ':' + s.selfId + ':')) continue
      if (w.seen.has(s.messageId)) continue
      w.seen.add(s.messageId)
      cancel(w)
      const text = (s.elements || []).filter(e => e.type === 'text').map(e => e.attrs.content).join('').trim()
      if (w.id !== key(s)) {
        w.parts = []
        w.start = 0
        w.others.push(text.slice(0, 160))
        if (w.others.length >= cfg.interruptions) end(w, '插话过多')
        continue
      }
      if (s.quote || s.stripped?.appel || s.elements?.some(e => e.type === 'at' || e.type === 'quote') ||
          !/[\p{L}\p{N}]/u.test(text) || /^[/.!！#。]/.test(text) || exclude(text) || w.seen.size > 24) {
        end(w, '明确寻址、指令、非文字或结束语')
        continue
      }
      w.parts.push(text.slice(0, 400))
      w.start ||= Date.now()
      schedule(w, s, Math.max(0, Math.min(cfg.merge * 1000, w.start + 8000 - Date.now())))
    }
  })
}
