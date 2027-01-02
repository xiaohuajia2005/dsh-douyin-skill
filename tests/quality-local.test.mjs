import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {trackOutgoingReadback} from '../chat-browser.mjs';
import {canSampleDirect,rankPollContacts,ChatService} from '../chat-service.mjs';
import {limitReadsPerPoll} from '../service/poll-throttle.mjs';
import {topicContext,noteTopics,refreshLearning,wikiInjectionFor} from '../wiki-bridge.mjs';
test('回读只跟踪同一新消息，拒绝历史和歧义',()=>{
 const map=new Map(), prior=new Set(['old']);
 const item={id:'new',sender:'outgoing',direction:'outgoing',text:'收到',arrivalClassification:'new-tail',pending:true,serverConfirmed:false};
 const read=rows=>trackOutgoingReadback(rows,prior,'收到',map);
 assert.equal(read([{...item,id:'old'}]),null);
 assert.equal(read([item]).pending,true);
 const next={...item,arrivalClassification:'known',pending:false,serverConfirmed:true};
 assert.equal(read([next]).serverConfirmed,true);
 assert.equal(read([{...next,text:'收到啦'}]),null);
 assert.equal(read([next,{...item,id:'new2'}]),null);
});
test('热点会话的优先级可以轮转',()=>{
 const list=Array.from({length:6},(_,id)=>({id})),urgent=new Set(list.map(c=>c.id)),times=new Map();
 for(let i=1;i<=3;i++){
 const prioritized=rankPollContacts(list,urgent,new Set(),times);
 const {ids}=limitReadsPerPoll({prioritized,toRead:urgent,urgent});
 for(const id of ids)times.set(id,i);
 }
 assert.equal(times.size,6);
});
test('保留两次专用追问额度',()=>{
 const day=new Date(Date.now()+28800000).toISOString().slice(0,10);
 const limiter=n=>({state:()=>({allowed:false}),sharedUsage:()=>({days:{[day]:n}})});
 assert(canSampleDirect(limiter(2))); assert(!canSampleDirect(limiter(3)));
});
test('Wiki 公开来源限制、重跑去重、好友隔离和禁用',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'wiki-qa-'));
 t.after(()=>fs.rmSync(dir,{force:true,recursive:true}));
 const save=(f,obj)=>fs.writeFileSync(path.join(dir,f),JSON.stringify(obj));
 save('wiki-injection.json',{localLearning:true,wikiRoot:dir,modulePath:'unused',enabled:true});
 save('chat-meme-policy.json',{enabled:false});
 fs.mkdirSync(path.join(dir,'raw'));
 for(const [k,source] of [['watch','douyin-watch-report'],['comments','douyin-comment-read'],['session','private']])
 save('raw/'+k+'-123456.json',{source_id:k+'-123456',source,title:'篮球比赛',text:'篮球 PRIVATE_EXAMPLE'});
 assert.equal(await refreshLearning(dir),2);assert.equal(await refreshLearning(dir),2);
 assert.match(await wikiInjectionFor({stateDir:dir,query:'篮球'}),/篮球|运动/);
 const msgs=['1','2'].map(id=>({id,sender:'incoming',text:'篮球 PRIVATE_EXAMPLE'}));
 noteTopics(dir,'A',msgs);noteTopics(dir,'A',msgs);
 assert.match(topicContext(dir,'A',msgs),/运动/);assert.equal(topicContext(dir,'B',msgs),'');
 for(const f of fs.readdirSync(path.join(dir,'learning'),{recursive:true,withFileTypes:true}))if(f.isFile())assert(!fs.readFileSync(path.join(f.parentPath,f.name),'utf8').includes('PRIVATE_EXAMPLE'));
 save('wiki-injection.json',{enabled:false});assert.equal(topicContext(dir,'A',msgs),'');
});

test('全量补查在未读探针为空时仍遍历全部六个会话，每轮两个',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'scan-qa-'));
 t.after(()=>fs.rmSync(dir,{force:true,recursive:true}));
 const policy={version:1,enabled:true,allowlist:Array.from({length:6},(_,i)=>({id:'contact'+i}))};
 fs.writeFileSync(path.join(dir,'chat-policy.json'),JSON.stringify(policy));
 const ids=[];
 const mock={stateDir:dir,running:true,policy,abort:new AbortController(),assertOwned(){},incomingPriority:new Set(),
 safety:{clearExpired(){},pausedUntil(){return false}},maybeBuildDayDigest:async()=>{},autoDue:()=>false,
 browser:{unreadCounts:async()=>({available:true,counts:{}})},runPollHousekeeping:async()=>{},startGroupVideos(){},
 watermarks:{contacts:new Proxy({},{get:(_,k)=>({status:"inactive", get safetyPaused(){ids.push(k);return null}})})}};
 for(const n of [2,4,6,6]){await ChatService.prototype.poll.call(mock);assert.equal(ids.length,n)}
 assert.equal(new Set(ids).size,6);
});

