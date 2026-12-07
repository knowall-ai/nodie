const test=require('node:test'),assert=require('node:assert/strict');
const {RecognitionSession}=require('../../modules/recognition-session');
const {repeatLimiter}=require('../../lib/repeat-limiter');
function fixture(t){
 t.mock.timers.enable({apis:['setTimeout']});
 const lines=[],session=Object.create(RecognitionSession.prototype);
 Object.assign(session,{words:[],turns:[],logged:new Set(),renderer:{debugStream:{add:(s,x)=>lines.push([s,x])}},schedule:()=>{}});
 return {session,lines};
}
const words=(profile,texts,from=0,name)=>({type:'nodie.attributed_words',words:texts.map((text,i)=>({text,start:from+i,profile,name}))});
test('consecutive words from one speaker become a single line, flushed after 1.5 s',t=>{
 const {session,lines}=fixture(t);
 session.event(words('p1',['one,','rather']));session.event(words('p1',['than'],2));
 assert.equal(lines.length,0);t.mock.timers.tick(1501);
 assert.deepEqual(lines,[['Speaker words','Unknown speaker: one, rather than']]);
});
test('a change of attribution flushes the previous run',t=>{
 const {session,lines}=fixture(t);
 session.event(words('p1',['hi']));session.event(words('p2',['hello'],5,'Ben'));session.event(words(null,['um'],9));
 assert.deepEqual(lines.map(l=>l[1]),['Unknown speaker: hi','Ben: hello']);
 t.mock.timers.tick(1501);assert.equal(lines.at(-1)[1],'Unattributed: um');
});
test('response.created and silent turns end the run; duplicate starts are ignored',t=>{
 const {session,lines}=fixture(t);
 session.event(words('p1',['a','b']));session.event(words('p1',['a','b']));session.event({type:'response.created'});
 assert.deepEqual(lines.map(l=>l[1]),['Unknown speaker: a b']);
 session.event(words('p1',['c'],10));session.event({type:'nodie.turn',outcome:'silent'});
 assert.equal(lines.length,2);t.mock.timers.tick(2000);assert.equal(lines.length,2);
});
test('repeatLimiter drops identical messages inside the interval but passes changes',()=>{
 let time=0;const out=[],log=repeatLimiter(x=>out.push(x),{interval:30000,now:()=>time});
 log('No usable face');time=5000;log('No usable face');log('Unknown person');time=6000;log('No usable face');time=40000;log('No usable face');
 assert.deepEqual(out,['No usable face','Unknown person','No usable face','No usable face']);
});
