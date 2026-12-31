'use strict'
const { Schema } = require('koishi')
const { plain, done, exclude, question, decide, classify } = require('./policy')

exports.name = 'foxy-continuation'
exports.inject = ['chatluna', 'chatluna_character', 'chatluna_character_trigger']
const num = (value, max, title) => Schema.number().min(1).max(max).step(1).default(value).description(title)
exports.Config = Schema.object({
  groups: Schema.array(Schema.string()).default([]).description('群聊白名单，逐条填写群号。留空完全停用。'),
  observe: Schema.boolean().default(true).description('观察模式，只记录判断，不触发回复。配置判断模型后仍会调用该模型。'),
  manageNextReply: Schema.boolean().default(false).description('冲突提示：Character 的 next_reply 可绕过接话判断和限流。开启后仅在白名单群清除其短期 next_reply，观察模式不清除。不会关闭固定间隔、活跃度或定时唤醒。'),
  model: Schema.string().default('').description('仅对不确定的消息调用 ChatLuna 判断模型（平台/模型名）。留空则放弃不确定的接话。观察模式也可能产生费用。'),
  contextChars: Schema.number().min(160).max(600).step(1).default(400).description('发给判断模型的聊天正文总字符上限，最多包含最近两条插话。不包含固定指令和格式。'),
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
  const managed = cfg.manageNextReply && !cfg.observe
  if (managed && typeof store.clearNextReplies !== 'function') {
    log.warn('Character 缺少 clearNextReplies，无法接管 next_reply，请检查版本')
  }
  function clearNative(sessionKey) {
    if (!managed || !sessionKey?.startsWith('group:') || !groups.has(sessionKey.slice(6))) return
    if (store.get(sessionKey)?.pendingNextReplies?.length) store.clearNextReplies?.(sessionKey)
  }
  for (const group of groups) clearNative('group:' + group)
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
    if (!s.isDirect) clearNative(sessionKey)
    if (!allowed(s) || sessionKey !== 'group:' + s.guildId || focus?.id !== s.userId ||
        !s.messageId || focus.messageId !== s.messageId) return
    const turns = explicit.has(triggerReason) ? 0 : triggerReason === reason ? inflight.get(s) : undefined
    if (turns == null || turns >= cfg.turns) return
    if (messages.at(-1)?.id !== s.selfId || !e.lastResponseMessage) return
    const replies = []
    for (let i=messages.length-1; i>=0 && messages[i].id===s.selfId; i--) {
      const line = plain(messages[i].content)
      if (line) replies.unshift(line)
    }
    const reply = replies.join(' ').slice(-500)
    const names = [...new Set(messages.slice(-16).filter(m=>m.id!==s.userId && m.id!==s.selfId)
      .map(m=>m.name?.trim()).filter(Boolean))]
    if (!reply || done(reply) || !/[\p{L}\p{N}]/u.test(reply)) return
    clear(sessionKey)
    const ttl = 1000 * (question(reply) ? cfg.questionWindow : cfg.window)
    const w = { id: key(s), user: s.userId, group: s.guildId, sessionKey, turns, reply, ask: plain(focus.content).slice(-400),
      rev: 0, names, others: [], parts: [], seen: new Set([s.messageId]), until: Date.now() + ttl }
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
    clearNative(w.sessionKey)
    const info = store.get(w.sessionKey)
    if (!info || info.messageWait || info.pendingNextReplies?.some(p => p.groups.some(g =>
      g.predicates.some(v => v.userId === s.userId || v.userId === 'all')))) return end(w, '原生触发优先')
    if (service.isResponseLocked(s)) return end(w, '已有回复进行中')
    if (service.isMute(s)) return schedule(w, s, 750)
    return last
  }
  function atLimit(group, now) {
    const recent = budgets.get(group) || []
    return recent.filter(t => now - t < 300000).length >= cfg.fiveMinutes ||
      recent.filter(t => now - t < 60000).length >= cfg.minute
  }
  async function run(w, s, rev) {
    if (!ready(w, s, rev)) return
    if (atLimit(w.group, Date.now())) return end(w, '群频率上限')
    const data = { ask: w.ask, reply: w.reply, text: w.parts.join('\n').slice(-600), others: w.others, names: w.names }
    let verdict = decide(data)
    const model = cfg.model.trim()
    const ambiguous = verdict === 'CHECK'
    if (ambiguous && !model) return end(w, '不确定且未配置模型')
    if (ambiguous) {
      w.controller = new AbortController()
      const signal = AbortSignal.any([w.controller.signal, AbortSignal.timeout(6000)])
      verdict = await Promise.race([classify(ctx, model, data, signal, cfg.contextChars),
        new Promise((_, reject) => signal.addEventListener('abort', () => reject(Error('cancel')), { once: true }))])
      if (w.rev !== rev) return
      w.controller = null
    }
    const msg = ready(w, s, rev)
    if (!msg) return
    const source = ambiguous ? '模型' : '规则'
    if (verdict === 'WAIT') {
      report(w, verdict, source)
      w.parts = []
      w.start = 0
      return
    }
    if (verdict !== 'REPLY') return end(w, source)
    const now = Date.now()
    const recent = (budgets.get(w.group) || []).filter(t => now - t < 300000)
    if (atLimit(w.group, now))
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
    clearNative('group:' + s.guildId)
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
        const name = s.author?.nick || s.author?.name
        if (name) w.names.push(name)
        const direct = s.quote?.user?.id === w.user || !!s.elements?.some(e=>e.type==='at' && e.attrs.id===w.user)
        w.others.push({text:text.slice(0, 160),direct})
        if (w.others.length >= cfg.interruptions) end(w, '插话过多')
        continue
      }
      if (s.quote || s.stripped?.appel || s.elements?.some(e => e.type === 'at' || e.type === 'quote') ||
          !/[\p{L}\p{N}]/u.test(text) || /^[/.!！#。]/.test(text) || exclude(text) || w.seen.size > 24) {
        end(w, '明确寻址、指令、非文字或结束语')
        continue
      }
      if (decide({ ask:w.ask, reply:w.reply, text, others:w.others, names:w.names }) === 'END') {
        end(w, '转向他人或切换话题')
        continue
      }
      w.parts.push(text.slice(0, 400))
      w.start ||= Date.now()
      schedule(w, s, Math.max(0, Math.min(cfg.merge * 1000, w.start + 8000 - Date.now())))
    }
  })
}
