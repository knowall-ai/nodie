const { assertPrivateFile, privateTempDir } = require('../helpers/private-file.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const Transcript = require('../../modules/streaming-transcript');
const { ConversationHistory, MAX_TURNS, MAX_BYTES } = require('../../lib/conversation-history');
async function fixture(t, options) {
 const dir = privateTempDir(path.join(os.tmpdir(), 'nodie-transcript-'));
 t.after(() => fs.rm(dir, {recursive:true,force:true}));
 const store = new ConversationHistory(path.join(dir,'local.json'));
 const transcript = new Transcript({transcriptSession:()=>store.load(),saveTranscript:(epoch,turn)=>store.upsert(epoch,turn)},()=>assert.fail('save failed'),options);
 await transcript.start(); t.after(()=>transcript.finish()); return {store,transcript};
}
test('Unmute spoken text and user words survive restart; internal generation is excluded',async t=>{
 const {store,transcript:s}=await fixture(t);
 s.event({type:'conversation.item.input_audio_transcription.delta',delta:'Hello'});
 s.event({type:'conversation.item.input_audio_transcription.delta',delta:' Nodie'});
 s.event({type:'response.created'});
 s.event({type:'unmute.response.text.delta.ready',delta:'private thought'});
 s.event({type:'response.text.delta',delta:'Hello'});
 await s.save();
 s.event({type:'response.text.delta',delta:' Ben.'});
 s.event({type:'response.audio.done'});await s.queue;
 assert.deepEqual((await new ConversationHistory(store.file).load()).turns.map(x=>[x.role,x.content]),[['user','Hello Nodie'],['assistant','Hello Ben.']]);
});
test('clear rejects checkpoints from old sessions and allows new conversation',async t=>{
 const {store,transcript:s}=await fixture(t);
 s.event({type:'response.text.delta',delta:'old'});
 const cleared=await store.clear();await s.finish();
 assert.deepEqual((await store.load()).turns,[]);
 s.reset(cleared);s.event({type:'conversation.item.input_audio_transcription.delta',delta:'new'});await s.finish();
 assert.equal((await store.load()).turns[0].content,'new');
});
test('bounded updates are idempotent, private, and reject invalid roles',async t=>{
 const {store}=await fixture(t);const {epoch}=await store.load();
 for(let i=0;i<100;i++)await store.upsert(epoch,{id:'turn-'+i,role:'user',content:'\u0001'.repeat(2000)});
 const data=await store.load();assert.ok(data.turns.length<=MAX_TURNS);assert.ok((await fs.stat(store.file)).size<=MAX_BYTES);
 assertPrivateFile(store.file);
 assert.throws(()=>store.upsert(epoch,{id:'bad',role:'system',content:'test'}));
});
test('browser transcript routes require same origin and clear works in Unmute mode',async t=>{
 const {store}=await fixture(t);
 const server=require('../../lib/web-server').createServer({config:{VOICE_MODE:'unmute'},historyStore:store});
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 t.after(()=>new Promise(resolve=>server.close(resolve)));
 const base=`http://127.0.0.1:${server.address().port}`;
 assert.equal((await fetch(base+'/transcript/session',{method:'POST'})).status,403);
 const post=(route,body)=>fetch(base+route,{method:'POST',headers:{Origin:base,'Content-Type':'application/json'},body:body&&JSON.stringify(body)});
 const {epoch}=await (await post('/transcript/session')).json();
 assert.equal((await post('/transcript/save',{epoch,turn:{id:'test',role:'assistant',content:'Hello.'}})).status,200);
 assert.equal((await store.load()).turns.length,1);
 assert.equal((await post('/transcript/save',{epoch,turn:{id:'bad',role:'system',content:'not allowed'}})).status,400);
 assert.equal((await post('/transcript/clear')).status,200);
 assert.deepEqual((await store.load()).turns,[]);
});

test('delta chunks preserve word boundaries, punctuation and whitespace',async t=>{
 const {store,transcript:s}=await fixture(t);
 for(const delta of ['  ','Hel','lo',',',' ','world','!']) s.event({type:'response.text.delta',delta});
 await s.finish();assert.equal((await store.load()).turns[0].content,'Hello, world!');
});
test('unknown transcript fields are rejected at store and HTTP boundaries',async t=>{
 const {store}=await fixture(t);const {epoch}=await store.load();const turn={id:'test',role:'user',content:'Hello'};
 assert.throws(()=>store.upsert(epoch,{...turn,extra:true}),/Invalid transcript/);
 const server=require('../../lib/web-server').createServer({config:{VOICE_MODE:'unmute'},historyStore:store});
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>new Promise(resolve=>server.close(resolve)));
 const base=`http://127.0.0.1:${server.address().port}`;
 for(const body of [{epoch,turn,extra:true},{epoch,turn:{...turn,extra:true}},null,[]]) {
  const response=await fetch(base+'/transcript/save',{method:'POST',headers:{Origin:base,'Content-Type':'application/json'},body:JSON.stringify(body)});
  assert.equal(response.status,400);
 }
 assert.deepEqual((await store.load()).turns,[]);
});

test('Unmute word events match upstream STT and spoken TTS spacing',async t=>{
 const {store,transcript:s}=await fixture(t,{wordDeltas:true});
 for(const delta of ['Hello','Nodie.']) s.event({type:'conversation.item.input_audio_transcription.delta',delta});
 s.event({type:'response.created'});
 for(const delta of ['Hello',' Ben.',' How','are','you?']) s.event({type:'response.text.delta',delta});
 await s.finish();
 assert.deepEqual((await store.load()).turns.map(x=>x.content),['Hello Nodie.','Hello Ben. How are you?']);
});
test('late attribution updates completed user words and survives restart',async t=>{
 const {store,transcript:s}=await fixture(t,{wordDeltas:true});s.event({type:'conversation.item.input_audio_transcription.delta',delta:'Hello',start_time:1});s.event({type:'response.created'});s.event({type:'response.text.delta',delta:'Hi.'});await s.queue;
 s.attribute([{text:'Hello',start:1,end:1.4,name:'Example',attribution:'possible-match'}]);await s.queue;
 assert.deepEqual((await new ConversationHistory(store.file).load()).turns[0].words,[{text:'Hello',start:1,end:1.4,speaker:'Example',attribution:'possible-match'}]);
});

test('unattributed words never persist an accompanying name as the speaker',async t=>{
 const {store,transcript:s}=await fixture(t,{wordDeltas:true});s.event({type:'conversation.item.input_audio_transcription.delta',delta:'Overlap',start_time:1});
 s.attribute([{text:'Overlap',start:1,end:1.4,name:'Example',profile:'voice-profile',attribution:'unattributed'}]);await s.finish();
 const word=(await store.load()).turns[0].words[0];assert.equal(word.speaker,null);assert.equal(word.attribution,'unattributed');
});

// Audio gate merge path (unmute-service/audio_gate.py): a reply abandoned for a merge must not save
// the user's first part, and a discarded TV fragment must never reach the history file.
const userWords = (s, text, from = 1) => text.split(' ').forEach((delta, i) => s.event({ type: 'conversation.item.input_audio_transcription.delta', delta, start_time: from + i * 0.3 }));
const savedTurns = async store => (await new ConversationHistory(store.file).load()).turns.map(x => [x.role, x.content]);
test('a merged turn that is then silenced or gated leaves nothing on disk', async t => {
 for (const end of [{ type: 'nodie.turn', outcome: 'silent', reason: 'merged' }, { type: 'nodie.turn', outcome: 'gated', reason: 'monologue' }]) {
  const { store, transcript: s } = await fixture(t, { wordDeltas: true });
  userWords(s, 'can you see that');
  s.event({ type: 'response.created' });
  s.event({ type: 'unmute.interrupted_by_vad' });
  s.event({ type: 'nodie.turn', outcome: 'merged', reason: 'merged' });
  userWords(s, 'over there', 5);
  s.event({ type: 'response.created' });
  s.event(end);
  s.event({ type: 'response.audio.done' });
  await s.finish();
  assert.deepEqual(await savedTurns(store), [], end.outcome);
 }
});
test('a merged turn that is answered is saved once, whole', async t => {
 const { store, transcript: s } = await fixture(t, { wordDeltas: true });
 userWords(s, "what's the weather like");
 s.event({ type: 'response.created' });
 s.event({ type: 'unmute.interrupted_by_vad' });
 s.event({ type: 'nodie.turn', outcome: 'merged', reason: 'merged' });
 userWords(s, 'tomorrow?', 5);
 s.event({ type: 'response.created' });
 s.event({ type: 'response.text.delta', delta: 'Sunny.' });
 s.event({ type: 'response.audio.done' });
 await s.finish();
 assert.deepEqual(await savedTurns(store), [['user', "what's the weather like tomorrow?"], ['assistant', 'Sunny.']]);
});
test('a discarded TV fragment (nodie.trim) is never saved or attributed', async t => {
 const { store, transcript: s } = await fixture(t, { wordDeltas: true });
 userWords(s, 'Nodie weather');
 s.event({ type: 'response.created' });
 s.event({ type: 'unmute.interrupted_by_vad' });
 s.event({ type: 'nodie.turn', outcome: 'merged', reason: 'merged' });
 userWords(s, 'no I told you we are not going there again', 5);
 s.event({ type: 'nodie.trim', keep: 2 });
 s.event({ type: 'response.created' });
 s.event({ type: 'response.text.delta', delta: 'Sunny.' });
 s.event({ type: 'response.audio.done' });
 await s.finish();
 const turns = (await new ConversationHistory(store.file).load()).turns;
 assert.deepEqual(turns.map(x => [x.role, x.content]), [['user', 'Nodie weather'], ['assistant', 'Sunny.']]);
 assert.deepEqual(turns[0].words.map(w => w.text), ['Nodie', 'weather']);
 assert.ok(!JSON.stringify(turns).includes('told'));
});
test('a real interruption still saves her partial reply and the earlier user turn', async t => {
 const { store, transcript: s } = await fixture(t, { wordDeltas: true });
 userWords(s, 'Nodie tell me a story');
 s.event({ type: 'response.created' });
 s.event({ type: 'response.text.delta', delta: 'Once upon' });
 s.event({ type: 'unmute.interrupted_by_vad' });
 s.event({ type: 'nodie.turn', outcome: 'replied', reason: 'addressed', interrupted: true });
 userWords(s, 'Nodie stop', 9);
 s.event({ type: 'response.created' });
 s.event({ type: 'response.text.delta', delta: 'Okay.' });
 s.event({ type: 'response.audio.done' });
 await s.finish();
 assert.deepEqual(await savedTurns(store), [['user', 'Nodie tell me a story'], ['assistant', 'Once upon'], ['user', 'Nodie stop'], ['assistant', 'Okay.']]);
});
test('an interruption before she spoke keeps the earlier user turn separate', async t => {
 const { store, transcript: s } = await fixture(t, { wordDeltas: true });
 userWords(s, 'Nodie what time is it');
 s.event({ type: 'response.created' });
 s.event({ type: 'unmute.interrupted_by_vad' });
 s.event({ type: 'nodie.turn', outcome: 'replied', reason: 'addressed', interrupted: true });
 userWords(s, 'Nodie never mind', 9);
 s.event({ type: 'response.created' });
 s.event({ type: 'response.text.delta', delta: 'Okay.' });
 s.event({ type: 'response.audio.done' });
 await s.finish();
 assert.deepEqual(await savedTurns(store), [['user', 'Nodie what time is it'], ['user', 'Nodie never mind'], ['assistant', 'Okay.']]);
});
test('a merge after her first spoken word: the trimmed TV fragment is not saved (reproduced history)', async t => {
 const { store, transcript: s } = await fixture(t, { wordDeltas: true });
 userWords(s, 'Nodie weather');
 s.event({ type: 'response.created' });
 s.event({ type: 'response.text.delta', delta: 'It' });
 s.event({ type: 'unmute.interrupted_by_vad' });
 s.event({ type: 'nodie.turn', outcome: 'merged', reason: 'merged' });
 userWords(s, 'I told you we are not going there again now', 5);
 s.event({ type: 'nodie.trim', keep: 2 });
 s.event({ type: 'response.created' });
 s.event({ type: 'response.text.delta', delta: 'Sunny.' });
 s.event({ type: 'response.audio.done' });
 await s.finish();
 const saved = await savedTurns(store);
 assert.ok(!JSON.stringify(saved).includes('told'), JSON.stringify(saved));
 assert.deepEqual(saved.filter(([role]) => role === 'user'), [['user', 'Nodie weather']]);
});
test('a merge after her first word whose fragment is answered keeps the fragment as its own turn', async t => {
 const { store, transcript: s } = await fixture(t, { wordDeltas: true });
 userWords(s, "what's the weather");
 s.event({ type: 'response.created' });
 s.event({ type: 'response.text.delta', delta: 'It' });
 s.event({ type: 'unmute.interrupted_by_vad' });
 s.event({ type: 'nodie.turn', outcome: 'merged', reason: 'merged' });
 userWords(s, 'tomorrow?', 5);
 s.event({ type: 'response.created' });
 s.event({ type: 'response.text.delta', delta: 'Rain.' });
 s.event({ type: 'response.audio.done' });
 await s.finish();
 assert.deepEqual((await savedTurns(store)).filter(([role]) => role === 'user'), [['user', "what's the weather"], ['user', 'tomorrow?']]);
});
