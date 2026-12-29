import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {MemoryStar,groundedMemory} from '../memory-star.mjs';
import {ChatAgent} from '../chat-agent.mjs';
function setup(t){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'mem-qa-'));
 t.after(()=>fs.rmSync(dir,{force:true,recursive:true}));
 const file=path.join(dir,'memory.json'),db=new MemoryStar({file});
 const put=(id,text,statement,own=false,at=Number(id))=>{
 const row={id:String(id),text,sender:own?'outgoing':'incoming',timestamp:new Date(at*1000).toISOString()};
 const fact=groundedMemory({text:statement,ref:1,importance:4,kind:'preference'},[row],{id:'a'},own);
 assert.ok(fact,text);return own?db.addSelf([fact]):db.addFacts('a','甲',[fact]);
 };
 return {db,put,file};
}
test('同义合并、明确更正、过期回放和持久化',t=>{
 const {db,put,file}=setup(t);
 put(1,'我喜欢喝奶茶','对方喜欢奶茶');
 put(2,'我爱喝奶茶','对方喜欢喝奶茶');
 assert.equal(db.contact('a').facts[0].hits,2);
 put(3,'我现在不喜欢奶茶了','对方不喜欢奶茶');
 put(4,'我喜欢奶茶','对方喜欢奶茶',false,1);
 const updated=new MemoryStar({file});
 assert.equal(updated.contact('a').facts.length,1);
 assert.match(updated.contextFor('a','奶茶'),/不喜欢奶茶/);
 assert.doesNotMatch(updated.contact('a').summary,/对方喜欢奶茶/);
 assert.equal(updated.contact('a').revisions.length,1);
});
test('未证实矛盾暂缓，对话重放不增加置信度',t=>{
 const {db,put}=setup(t);
 put(1,'我支持远程办公','对方支持远程办公');
 put(2,'我反对远程办公','对方反对远程办公');
 put(2,'我反对远程办公','对方反对远程办公');
 assert.equal(db.contact('a').facts.length,0);
 assert.match(db.contextFor('a','远程办公'),/澄清/);
 assert.equal(db.contextFor('b','远程办公'),'');
 put(3,'我不支持远程办公','对方反对远程办公');
 assert.match(db.contact('a').summary,/反对/);
});
test('自我观点需要两条不同依据，修订历史不进入快照',t=>{
 const {db,put}=setup(t);
 put(1,'我喜欢动画','我喜欢动画',true);
 put(1,'我喜欢动画','我喜欢动画',true);
 assert.equal(db.snapshot().self.preferences.length,0);
 put(2,'我喜欢动画','我喜欢动画',true);
 put(3,'我现在不喜欢动画','我不喜欢动画',true);
 assert.equal(db.snapshot().self.preferences[0].text,'我喜欢动画');
 put(4,'我讨厌动画','我讨厌动画',true);
 assert.equal(db.snapshot().self.preferences[0].text,'我讨厌动画');
 assert.doesNotMatch(JSON.stringify(db.snapshot()),/我喜欢动画/);
});
test('拒绝说话人错置、隐私、错极性、疑问、无依据及群聊',()=>{
 const f={text:'对方喜欢音乐',kind:'preference',ref:1};
 for(const text of ['我不喜欢音乐','我喜欢音乐吗？','我喜欢音乐，手机号','朋友喜欢音乐','我喜欢电影','我以前喜欢音乐','我不再喜欢音乐'])
 assert.equal(groundedMemory(f,[{sender:'incoming',text}],{}),null);
 assert.equal(groundedMemory(f,[{sender:'outgoing',text:'我喜欢音乐'}],{}),null);
 assert.equal(groundedMemory(f,[{sender:'incoming',text:'我喜欢音乐'}],{isGroup:true}),null);
 assert.equal(groundedMemory({...f,ref:2},[{sender:'incoming',text:'我喜欢音乐'}],{}),null);
});
test('复用一次提炼调用并核对模型提供的来源',async()=>{
 let calls=0;
 const result=await ChatAgent.prototype.extractMemories.call({config:{},timeoutMs:5000,replyProvider:async({system,messages})=>{
 calls++;assert.match(system,/ref/);assert.match(messages[0].content,/"ref":1/);
 return {text:JSON.stringify({facts:[{ref:1,text:'对方喜欢摄影',kind:'preference'},{ref:2,text:'对方喜欢电影',kind:'preference'}],self:[]})};
 }},{contact:{id:'a'},messages:[{id:'1',sender:'incoming',text:'我喜欢摄影'},{id:'2',sender:'outgoing',text:'我喜欢电影'}]});
 assert.equal(calls,1);assert.deepEqual(result.facts.map(f=>f.text),['对方喜欢摄影']);
});
test('保留旧数据，更正后历史不再参与召回',t=>{
 const {db,put}=setup(t);
 db.addFacts('a','甲',[{text:'对方喜欢奶茶',kind:'preference',importance:4}]);
 put(1,'我以前喜欢奶茶，但现在不喜欢奶茶了','对方不喜欢奶茶');
 assert.equal(db.contact('a').facts.length,1);
 assert.match(db.contact('a').summary,/不喜欢/);
});
function fact(text,raw,kind='event'){
  return groundedMemory({text,kind,ref:1},[{sender:'incoming',text:raw}],{id:'a'});
}
test('相同时间不能证明不同的目的地或承诺',()=>{
  assert.equal(fact('对方周末要去巴黎','我计划周末去公园'),null);
  assert.equal(fact('对方周末去公园','我不确定周末去公园'),null);
  assert.equal(fact('对方周末去公园','我计划周末去公园'),null);
  assert.ok(fact('对方计划周末去公园','我计划周末去公园。'));
});
function follow(previous,raw='我现在不喜欢了',topic='奶茶'){
  return groundedMemory({ref:2,text:'对方不喜欢'+topic,kind:'preference',importance:4},
    [previous,{id:'new',timestamp:new Date(2000).toISOString(),sender:'incoming',text:raw}],{id:'a'});
}
test('省略对象时只修订紧邻且唯一的话题',t=>{
  const {db,put}=setup(t);
  put(1,'我喜欢奶茶','对方喜欢奶茶');
  const update=follow({sender:'incoming',text:'我喜欢奶茶'});
  assert.ok(update?.correction);
  db.addFacts('a','甲',[update]);
  assert.doesNotMatch(db.contact('a').summary,/对方喜欢奶茶/);
  assert.match(db.contact('a').summary,/对方不喜欢奶茶/);
});
test('代词允许单话题追问，拒绝猜测或跨说话人套用',()=>{
  assert.ok(follow({sender:'outgoing',text:'你还喜欢奶茶吗？'},'我现在不喜欢它了'));
  for(const text of ['我喜欢音乐','我喜欢奶茶和咖啡','我喜欢奶茶，也喜欢咖啡','我今天去跑步']){
    assert.equal(follow({sender:'incoming',text}),null);
  }
  assert.equal(follow({sender:'outgoing',text:'我喜欢奶茶'}),null);
  assert.equal(follow({sender:'incoming',text:'我喜欢奶茶'},'我现在不喜欢了吗？'),null);
});
test('跨过附件的短回答不能自动改写之前的话题',()=>{
 const rows=[{sender:'incoming',text:'我喜欢奶茶',position:0},{sender:'incoming',text:'现在不喜欢了',position:2}];
 assert.equal(groundedMemory({ref:2,text:'对方不喜欢奶茶',kind:'preference'},rows,{id:'a'}),null);
});
