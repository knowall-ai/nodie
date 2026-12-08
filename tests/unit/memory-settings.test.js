const test=require('node:test'),assert=require('node:assert/strict');
const {assertPrivateFile,privateTempDir}=require('../helpers/private-file.cjs');
const {MemorySettings,validateConnection,targetKey}=require('../../lib/memory-settings');
const input={uri:'neo4j+s://brain.example:7687',database:'memories',username:'reader',password:'fixture-secret'};
function fixture(options={}){
 const data={};
 const store={get:key=>data[key],set:(key,value)=>{data[key]=value;},delete:key=>{delete data[key];}};
 const safeStorage={isEncryptionAvailable:()=>true,getSelectedStorageBackend:()=> 'gnome_libsecret',encryptString:s=>Buffer.from('protected:'+s),decryptString:b=>b.toString().replace(/^protected:/,'')};
 const settings=new MemorySettings({store,safeStorage,...options});return {settings,store,safeStorage,data,read:()=>data.reverieConnection};
}
test('only explicit credential-free Neo4j targets are accepted',()=>{
 for(const uri of ['bolt://localhost:7687','neo4j://192.0.2.10:7687','bolt+s://brain.example','neo4j+s://brain.example'])assert.equal(validateConnection({...input,uri}).uri,uri);
 for(const uri of ['https://brain.example','bolt+ssc://brain.example','neo4j://user:secret@brain.example','neo4j://brain.example/path','neo4j://brain.example?secret=x','neo4j://brain.example#x','bad'])assert.throws(()=>validateConnection({...input,uri}));
 for(const patch of [{username:''},{database:'\n'},{password:1},{password:'\0'},{unknown:'value'},{uri:123}])assert.throws(()=>validateConnection({...input,...patch}));
});
test('password is encrypted, excluded from status and reusable only for unchanged target',()=>{
 const {settings,read}=fixture();assert.equal(settings.status().mode,'legacy');
 const status=settings.save(input);assert.equal(status.mode,'configured');assert.equal(status.hasPassword,true);assert.ok(!('password' in read()));assert.ok(!JSON.stringify(status).includes('fixture-secret'));assert.ok(!JSON.stringify(status).includes('encryptedPassword'));
 assert.equal(settings.credentials().NEO4J_PASSWORD,input.password);
 settings.save({...input,password:''});
 for(const patch of [{uri:'neo4j+s://other.example'},{database:'other'},{username:'other'}])assert.throws(()=>settings.prepare({...input,...patch,password:''}),/Enter the password/);
 settings.reset();assert.equal(settings.credentials(),null);assert.equal(settings.status().mode,'legacy');
});
test('unavailable or plaintext-fallback OS storage cannot persist or unlock passwords',()=>{
 const {settings,safeStorage,read}=fixture();safeStorage.isEncryptionAvailable=()=>false;
 assert.throws(()=>settings.save(input),/no keyring/);assert.equal(read(),undefined);
 safeStorage.isEncryptionAvailable=()=>true;safeStorage.getSelectedStorageBackend=()=> 'basic_text';assert.throws(()=>settings.save(input));
 safeStorage.getSelectedStorageBackend=()=> 'kwallet6';settings.save(input);safeStorage.getSelectedStorageBackend=()=> 'basic_text';assert.throws(()=>settings.credentials());
});
test('read-only test verifies DB query, closes client, never persists or returns memory contents',async()=>{
 const calls=[];let closed=0,credentials;
 const {settings,read}=fixture({connect:async value=>{credentials=value;return {callTool:async(...args)=>{calls.push(args);return {content:[{type:'text',text:'private memory'}]};},close:async()=>{closed++;}};}});
 const result=await settings.test(input);assert.equal(result.state,'connected');assert.ok(!JSON.stringify(result).includes('private memory'));assert.equal(read(),undefined);assert.equal(closed,1);
 assert.equal(credentials.NEO4J_URI,input.uri);assert.equal(credentials.NEO4J_PASSWORD,input.password);assert.equal(calls.length,1);assert.equal(calls[0][0].name,'search_memories');assert.equal(calls[0][0].arguments.limit,1);assert.equal(calls[0][2].timeout,5000);
});
test('failure hides upstream credentials and closes connected client',async()=>{
 let closed=0;
 const {settings}=fixture({connect:async()=>({callTool:async()=>{throw Error(input.password);},close:async()=>{closed++;}})});
 await assert.rejects(settings.test(input),e=>!e.message.includes(input.password)&&/Couldn.t connect/.test(e.message));assert.equal(closed,1);
 const errorResult=fixture({connect:async()=>({callTool:async()=>({isError:true}),close:async()=>{closed++;}})});
 await assert.rejects(errorResult.settings.test(input));assert.equal(closed,2);
});
test('database identity key excludes passwords and differs for distinct targets',()=>{
 assert.equal(targetKey(input),targetKey({...input,password:'changed'}));
 for(const patch of [{uri:'bolt://other:7687'},{database:'other'},{username:'other'}])assert.notEqual(targetKey(input),targetKey({...input,...patch}));
 assert.equal(targetKey(null),'legacy');
});
test('parallel test requests are bounded to one client and failures release the slot',async()=>{
 let release,calls=0;
 const {settings}=fixture({connect:async()=>{calls++;await new Promise(r=>release=r);return {callTool:async()=>({isError:true}),close:async()=>{}};}});
 const first=settings.test(input);await assert.rejects(settings.test(input),/already running/);assert.equal(calls,1);
 release();await assert.rejects(first);assert.equal(settings.testing,false);
});
test('legacy credentials import only fixed Neo4j variables without executing configured commands',async()=>{
 const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'nodie-memory-config-')),file=path.join(dir,'config.json');
 try{
  await fs.writeFile(file,JSON.stringify({mcpServers:{reverie:{command:'never-execute-this',env:{NEO4J_URI:input.uri,NEO4J_PASSWORD:input.password,UNTRUSTED:'ignored'}}}}),{mode:0o600});
  const {legacyCredentials}=require('../../lib/reverie-connection');
  assert.deepEqual(await legacyCredentials(key=>({REVERIE_CONFIG_PATH:file,REVERIE_CONFIG_SERVER:'reverie'}[key])),{NEO4J_URI:input.uri,NEO4J_PASSWORD:input.password});
  assert.equal(await legacyCredentials(()=>null),null);
 }finally{await fs.rm(dir,{recursive:true,force:true});}
});

// The setup file (REVERIE_CONFIG_PATH): its plain-text password moves into the keyring on Save.
async function setupFile(t,env,mode=0o644,options={}){
 const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
 const dir=privateTempDir(path.join(os.tmpdir(),'nodie-legacy-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const file=path.join(dir,'reverie.json');
 fs.writeFileSync(file,JSON.stringify({mcpServers:{reverie:{command:'npx',env:{NEO4J_URI:input.uri,NEO4J_DATABASE:input.database,NEO4J_USERNAME:input.username,NEO4J_PASSWORD:input.password,...env}},other:{command:'x'}}}));fs.chmodSync(file,mode);
 const {LegacySetupFile}=require('../../lib/memory-settings');
 return {file,legacy:new LegacySetupFile({file:()=>file,server:()=>'reverie',...options}),read:()=>JSON.parse(fs.readFileSync(file,'utf8')),mode:()=>fs.statSync(file).mode&0o777};
}
test('without the owner confirming, Save keeps a keyring copy and leaves the setup file untouched',async t=>{
 const f=await setupFile(t);const {settings,data}=fixture({legacy:f.legacy});
 const before=settings.status();
 assert.equal(before.uri,input.uri);assert.equal(before.legacyImport,true);assert.match(before.warning,/plain file on this computer \(reverie\.json\)/);assert.ok(!JSON.stringify(before).includes(input.password));
 assert.deepEqual(settings.offersRemoval({...input,password:''}),{file:'reverie.json'},'Settings asks, naming the file only');
 const original=JSON.stringify(f.read()),mode=f.mode();
 const result=settings.save({...input,password:''});
 assert.equal(result.removedFromFile,false);assert.equal(result.keptInFile,true,'the result says the file still has it');
 assert.equal(JSON.stringify(f.read()),original,'file untouched');assert.equal(f.mode(),mode);
 assert.equal(settings.credentials().NEO4J_PASSWORD,input.password,'imported into the keyring');assert.ok(data.reverieLegacyPassword);
 assert.equal(settings.save({...input,password:''},{removeFromFile:'yes'}).keptInFile,true,'only an explicit true removes');
});
test('confirmed: Save removes the password from the setup file and the keyring copy keeps the file usable',async t=>{
 const f=await setupFile(t);const {settings,data}=fixture({legacy:f.legacy});
 const result=settings.save({...input,password:''},{removeFromFile:true});
 assert.equal(result.removedFromFile,true);assert.equal(result.keptInFile,false);assert.equal(result.warning,null);
 const json=f.read();assert.equal(json.mcpServers.reverie.env.NEO4J_PASSWORD,undefined,'gone from the file');
 assert.equal(json.mcpServers.reverie.env.NEO4J_URI,input.uri);assert.equal(json.mcpServers.reverie.command,'npx');assert.ok(json.mcpServers.other,'the rest of the file is kept');
 assertPrivateFile(f.file);assert.equal(settings.offersRemoval({...input,password:''}),null,'nothing left to offer');
 settings.reset();assert.ok(data.reverieLegacyPassword);
 const {legacyCredentials}=require('../../lib/reverie-connection');
 const creds=await legacyCredentials(key=>({REVERIE_CONFIG_PATH:f.file,REVERIE_CONFIG_SERVER:'reverie'}[key]),{passwordFor:c=>settings.legacyPassword(c)});
 assert.equal(creds.NEO4J_PASSWORD,input.password);
 assert.equal(settings.legacyPassword({...creds,NEO4J_USERNAME:'someone-else'}),null,'only for the same target');
});
test('a symlinked setup file really loses the password: the real file is rewritten, the link kept',async t=>{
 const fs=require('node:fs'),path=require('node:path');
 const f=await setupFile(t);const link=path.join(path.dirname(f.file),'link-to-reverie.json');fs.symlinkSync(f.file,link);
 const {LegacySetupFile}=require('../../lib/memory-settings');
 const {settings}=fixture({legacy:new LegacySetupFile({file:()=>link,server:()=>'reverie'})});
 assert.deepEqual(settings.offersRemoval({...input,password:''}),{file:'link-to-reverie.json'});
 assert.equal(settings.save({...input,password:''},{removeFromFile:true}).removedFromFile,true);
 assert.ok(fs.lstatSync(link).isSymbolicLink(),'the link is still a link');
 assert.equal(f.read().mcpServers.reverie.env.NEO4J_PASSWORD,undefined,'the real file lost the password');
 assert.ok(!fs.readFileSync(f.file,'utf8').includes(input.password));
 assert.equal(fs.readdirSync(path.dirname(f.file)).filter(n=>n.endsWith('.tmp')).length,0,'no temp file left');
});
test('a different connection, or a different typed password, never touches the setup file',async t=>{
 const f=await setupFile(t);const {settings,data}=fixture({legacy:f.legacy});
 const other={...input,uri:'neo4j+s://elsewhere.example:7687'};
 assert.throws(()=>settings.save({...other,password:''}),/Enter the password/);
 assert.equal(settings.offersRemoval(other),null);
 const result=settings.save({...other,password:'other-secret'},{removeFromFile:true});
 assert.equal(result.removedFromFile,false);assert.equal(result.keptInFile,false);assert.equal(f.read().mcpServers.reverie.env.NEO4J_PASSWORD,input.password);assert.equal(data.reverieLegacyPassword,undefined);
 assert.equal(settings.offersRemoval({...input,password:'new-secret'}),null);
 assert.equal(settings.save({...input,password:'new-secret'},{removeFromFile:true}).removedFromFile,false);assert.equal(f.read().mcpServers.reverie.env.NEO4J_PASSWORD,input.password);
});
test('main refuses the memory connection IPC in the TV layouts; Settings asks before removing',()=>{
 const fs=require('node:fs');const main=fs.readFileSync('main.js','utf8');
 assert.match(main,/const desktopOnly=work=>\(\.\.\.args\)=>\{if\(launchMode!=='compact'\)throw/);
 for(const channel of ['memory-settings','memory-test','memory-removal-offer','memory-save','memory-reset'])assert.match(main,new RegExp(`handle\\('${channel}',desktopOnly\\(`),channel);
 assert.match(main,/memorySettings\.save\(input,\{removeFromFile:options\?\.removeFromFile===true\}\)/);
 const settingsJs=fs.readFileSync('settings.js','utf8');
 assert.match(settingsJs,/ui\.confirm\(`Remove the password from \$\{offer\.file\}\? Other programs using that file will need it set another way\.`/);
 assert.match(settingsJs,/saveMemoryConnection\(input, \{ removeFromFile \}\)/);
});
// chmod makes the file owner-only on Linux and macOS; Windows has its own honest warning (next test).
test('no keyring: nothing can be saved, the setup file becomes owner-only and Settings warns',{skip:process.platform==='win32'?'chmod cannot restrict a file on Windows; the Windows warning is tested below':false},async t=>{
 const f=await setupFile(t,{},0o644);const {settings,safeStorage}=fixture({legacy:f.legacy});
 safeStorage.getSelectedStorageBackend=()=> 'basic_text';
 const status=settings.status();
 assert.equal(status.secureStorage,false);assertPrivateFile(f.file); // tightened to 0600 (on Windows, the private folder's ACL)
 assert.match(status.warning,/only you can read it now.*keyring/);
 assert.throws(()=>settings.save({...input,password:''}),/no keyring/);assert.equal(f.read().mcpServers.reverie.env.NEO4J_PASSWORD,input.password);
 assert.match(settings.status().warning,/readable only by you/);
});
test('no keyring on Windows: Settings never claims the setup file is owner-only, and nothing pretends to restrict it',async t=>{
 const f=await setupFile(t,{},0o644,{platform:'win32'});const {settings,safeStorage}=fixture({legacy:f.legacy});
 safeStorage.getSelectedStorageBackend=()=> 'basic_text';
 const before=f.mode();
 for(const status of [settings.status(),settings.status()]){
  assert.equal(status.secureStorage,false);
  assert.match(status.warning,/plain file on this computer, and Nodie has not set that file's permissions, so other accounts on this computer may be able to read it\. Set up a keyring/);
  assert.doesNotMatch(status.warning,/only you|only by you/);
 }
 assert.equal(f.legacy.protect(),false,'no chmod claimed on Windows');assert.equal(f.mode(),before,'the file is left as it was');
 assert.throws(()=>settings.save({...input,password:''}),/no keyring/);assert.equal(f.read().mcpServers.reverie.env.NEO4J_PASSWORD,input.password);
});
test('Unmute prepare-memory takes NEO4J_PASSWORD when the setup file no longer has one',async t=>{
 const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),{execFileSync}=require('node:child_process');
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'nodie-prep-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const work=path.join(dir,'unmute-service'),home=path.join(dir,'home');fs.mkdirSync(work);fs.mkdirSync(home);
 for(const f of fs.readdirSync(path.join(__dirname,'../../unmute-service')).filter(f=>f.endsWith('.cjs')))fs.copyFileSync(path.join(__dirname,'../../unmute-service',f),path.join(work,f));
 for(const dir of ['kit','connections'])fs.cpSync(path.join(__dirname,'../../unmute-service',dir),path.join(work,dir),{recursive:true});
 const reverie=path.join(dir,'reverie.json');fs.writeFileSync(reverie,JSON.stringify({mcpServers:{r:{env:{NEO4J_URI:'bolt://neo4j:7687',NEO4J_USERNAME:'neo4j'}}}}));
 const configJs=path.join(dir,'config.js');fs.writeFileSync(configJs,`module.exports={getConfig:k=>({REVERIE_CONFIG_PATH:${JSON.stringify(reverie)},REVERIE_CONFIG_SERVER:'r'})[k]};`);
 const run=extra=>execFileSync(process.execPath,[path.join(work,'prepare-memory.cjs'),configJs],{env:{PATH:process.env.PATH,HOME:home,...extra},encoding:'utf8',stdio:'pipe'});
 assert.throws(()=>run({}),/no longer in the setup file/);
 run({NEO4J_PASSWORD:'from-env'});
 assert.equal(JSON.parse(fs.readFileSync(path.join(work,'generated/mcp.json'),'utf8')).mcpServers.reverie.env.NEO4J_PASSWORD,'from-env');
});
test('Memory connection fits the settings structure: inside Connections, desktop only, plain words, no id clash with the Memory overview',()=>{
 const html=require('node:fs').readFileSync('settings.html','utf8');
 const row=html.match(/<li class="connection" data-connection="memory">[^]*?\n        <\/li>\n/)[0];
 const fields=row.match(/<div class="connection-fields" id="sec-brain" data-tv-hide>[^]*?\n            <\/div>\n/)[0];
 assert.match(fields,/id="brain-uri"/);assert.match(fields,/id="brain-password" type="password"/);
 assert.doesNotMatch(row.replace(/<!--[^]*?-->/g,'').replace(/<[^>]+>/g,' '),/Reverie|brain|MCP|safeStorage|credential/i);
 assert.doesNotMatch(row,/id="memory-/,'ids are brain-*, so they never clash with the Memory overview (#100)');
});
