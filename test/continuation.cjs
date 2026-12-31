'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { h } = require('koishi')
const plugin = require('..')
const { prompt } = require('../lib/policy')
const tick = () => new Promise(resolve=>setImmediate(resolve))

function simulate({opts={}, answer='END', reply='你现在用的是什么显卡？', native=false, ask='我想换显卡'}={}) {
  const hooks={}, timers=[], history=[], calls=[], requests=[], cleared=[]
  let seq=0
  const info={ pendingNextReplies:native?[{groups:[{predicates:[{userId:'a'}]}]}]:[] }
  const ctx={
    on(k,fn){hooks[k]=fn},
    setTimeout(fn,ms){const job={fn,ms}; timers.push(job);return ()=>job.stop=true},
    logger:()=>({info(){},warn(){}}),
    chatluna_character_trigger:{get:()=>info,clearNextReplies(key){cleared.push(key);info.pendingNextReplies=[]}},
    chatluna_character:{getMessages:()=>history,isForceMute:()=>false,isMute:()=>false,isResponseLocked:()=>false,
      async triggerCollect(s,why,m){calls.push(m.content);return true}},
    chatluna:{async createChatModel(){return {value:{async invoke(input){requests.push(input);return {content:await (typeof answer==='function'?answer():answer)}}}}}}
  }
  plugin.apply(ctx,plugin.Config({groups:['g'],observe:false,model:'mock/model',...opts}))
  function session(userId,text) {
    return {userId,selfId:'bot',guildId:'g',platform:'onebot',messageId:String(++seq),elements:[h.text(text)]}
  }
  const s=session('a',ask),focus={id:'a',content:ask,messageId:s.messageId}
  history.push(focus,{id:'bot',content:reply})
  const event={session:s,sessionKey:'group:g',focusMessage:focus,triggerReason:'Mention or quote trigger',messages:history,lastResponseMessage:{}}
  hooks['chatluna_character/after-chat'](event)
  return {calls,requests,cleared,info,ctx,hooks,event,
    say(user,text,extra={}) {
      const msg={...session(user,text),...extra}
      history.push({id:user,content:text,messageId:msg.messageId})
      hooks.message(msg)
    },
    async flush(){for(const job of timers.splice(0))if(!job.stop&&job.ms<=2000)job.fn();await tick()}
  }
}
for(const [label,others,text,want,reply] of [
  ['直接回答',[],'4070Ti',1],
  ['无关插话后回答',['晚上吃啥'],'4070Ti',1],
  ['相关插话后追问',['换显卡吧'],'那你觉得换5090怎么样',1],
  ['第三人插话不接管',['我也是4070Ti'],null,0],
  ['无关插话不接管',['今天很冷'],null,0],
  ['仍是原话题',[],'显存不够用了，换哪张合适？',1],
  ['群友随口聊天后回答预算',['今天好冷啊','确实'],'五千左右',1,'你的预算是多少？'],
  ['另一人也在问金额',['你上个月工资发了多少？'],'五千左右',0,'你的预算是多少？'],
  ['类似接话的点名',[],'所以小王你今晚来不来',0],
  ['转述他人',[],'刚刚老李说他下班了',0],
  ['转向全群',[],'大家今晚打游戏吗',0],
  ['累计插话上限',['第一条','第二条','第三条'],'4070Ti',0],
  ['其他领域错误码',[],'MEMORY_MANAGEMENT',1,'蓝屏错误代码是什么？'],
  ['短追问',[],'为什么？',1],
  ['结束',[],'谢谢',0]
]) test(label,async()=>{
  const f=simulate({reply,answer:'REPLY'})
  for(const other of others)f.say('b',other)
  if(text)f.say('a',text)
  await f.flush()
  assert.equal(f.calls.length,want)
  assert.equal(f.requests.length,0)
})
test('明确回复或提及第三方时不调用模型',async()=>{
  for(const extra of [{quote:{user:{id:'b'}}},{elements:[h.at('b'),h.text('为什么')]}]){
    const f=simulate();f.say('a','为什么',extra);await f.flush()
    assert.equal(f.requests.length+f.calls.length,0)
  }
})
test('短时间连发只调用一次；判断失败或不确定不接话',async()=>{
  for(const answer of ['END','REPLY','WAIT','多余解释',()=>{throw Error()}]){
    const f=simulate({answer})
    f.say('a','嗯我看看');f.say('a','那款挺贵')
    await f.flush()
    assert.equal(f.requests.length,1)
    assert.equal(f.calls.length,answer==='REPLY'?1:0)
  }
})
test('模型判断途中插话取消旧结果',async()=>{
  let resolve
  const f=simulate({answer:()=>new Promise(r=>resolve=r)})
  f.say('a','那款挺贵');await f.flush();f.say('b','等一下');resolve('REPLY')
  await tick();assert.equal(f.calls.length,0)
})
test('两秒内插话取消未触发消息',async()=>{
  const f=simulate();f.say('a','4070Ti');f.say('b','明天有空吗');await f.flush()
  assert.equal(f.calls.length,0)
})
test('白名单接管有边界；观察模式不改原生条件',async()=>{
  for(const observe of [false,true]){
    const f=simulate({native:true,opts:{manageNextReply:true,observe}})
    f.hooks['chatluna_character/after-chat']({...f.event,sessionKey:'group:else'})
    f.hooks['chatluna_character/after-chat']({...f.event,sessionKey:'private:a',session:{...f.event.session,isDirect:true}})
    f.say('a','4070Ti');await f.flush()
    assert.deepEqual(f.cleared,observe?[]:['group:g'])
    assert.equal(f.calls.length,observe?0:1)
  }
})
test('不开接管时保留原生触发',async()=>{
  const f=simulate({native:true});f.say('a','4070Ti');await f.flush()
  assert.deepEqual(f.cleared,[]);assert.equal(f.calls.length,0)
})
test('每群限流跨唤醒生效，超限不再调用判断模型',async()=>{
  const f=simulate({opts:{minute:1},answer:'REPLY'})
  f.say('a','4070Ti');await f.flush()
  f.event.messages.push({id:'bot',content:'你觉得如何？'})
  f.hooks['chatluna_character/after-chat'](f.event)
  f.say('a','还可以吧');await f.flush()
  assert.equal(f.calls.length,1)
  assert.equal(f.requests.length,0)
})
test('截取正文与去标识',()=>{
  const input=prompt({ask:'https://example.org/path?k=1 '+ 'A'.repeat(500),reply:'B'.repeat(2000),others:[{text:'不应传输'},{text:'C'.repeat(300)},{text:'123456789 token=abc'}],text:'D'.repeat(500)},400)
  const parts=JSON.parse(input.split('\n').at(-1)).flat()
  assert.ok(parts.join('').length<=400)
  assert.doesNotMatch(input,/example.org|不应传输|123456789|abc/)
})
