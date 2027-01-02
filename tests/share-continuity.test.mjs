import test from 'node:test';
import assert from 'node:assert/strict';
import { restoreShareContext, recentShareNote, pickReplyFrames } from '../chat-service.mjs';
const card=(id,delta=0,extra={})=>({id,sender:'incoming',sentAt:new Date(1800000000000+delta).toISOString(),media:{type:'shared-work',author:'作者',resources:[{resourceRef:'ref-original'}],...extra}});
const old=card('a',0,{summary:'镜头里出现了一辆蓝色小车'});
const next=card('b',35000);
const q={id:'q',sender:'incoming',text:'刚才的视频呢？'};
test('更换消息编号后复用同一会话的唯一视频摘要，不改浏览器原始消息',()=>{
 const out=restoreShareContext([next,q],[old,next]);
 assert.equal(out[0].media.summary,old.media.summary);
 assert.equal(next.media.summary,undefined);
 assert.match(recentShareNote(out),/蓝色小车/);
 assert.equal(restoreShareContext([next],[])[0].media.summary,undefined);
});
test('封面不同、时间漂移过大、证据冲突、两条同封面及方向变化时不串片',()=>{
 for(const c of [card('b',35000,{resources:[]}),card('b',200000),card('b',0,{identityConflict:true}),card('b',0,{videoId:'1234567'}),{...next,sender:'outgoing'}])
 assert.equal(restoreShareContext([c],[old])[0].media.summary,undefined);
 assert.equal(restoreShareContext([next],[old,{...old,id:'x',media:{...old.media,summary:'其他内容'}}])[0].media.summary,undefined);
 assert.equal(restoreShareContext([next,card('c')],[old])[0].media.summary,undefined);
 assert.equal(recentShareNote([old,card('unknown'),q]),'');
});
test('视频采样优先覆盖首中尾，保持四帧总预算',()=>{
 const frames=[{},...Array.from({length:10},(_,time)=>({time,videoId:'1234567'}))];
 const picked=pickReplyFrames({frames,sharedWork:{videoId:'1234567'},understandingScope:'card-cover-and-timed-video-sampling'},4);
 assert.equal(picked.length,4);assert.equal(picked.at(-1).time,9);assert.ok(picked.some(f=>f.time===0));
});
import {hasSharedVideoFrames} from '../chat-agent.mjs';
test('仅真实同作品采样可将无配文视频当作话题',()=>{
 const x={sharedWork:{videoId:'123456'},understandingScope:'card-cover-and-timed-video-sampling'};
 assert.equal(hasSharedVideoFrames([{...x,frames:[{videoId:'123456'}]}]),true);
 assert.equal(hasSharedVideoFrames([{...x,frames:[{}, {videoId:'other'}]}]),false);
 assert.equal(hasSharedVideoFrames([{...x,understandingScope:'card-metadata-only',frames:[{}]}]),false);
});
