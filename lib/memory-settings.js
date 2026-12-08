const crypto=require('node:crypto'),fs=require('node:fs'),path=require('node:path');
const {connectReverie}=require('./reverie-connection');
const KEY='reverieConnection';
// The password that used to sit in plain text in the setup file (REVERIE_CONFIG_PATH), once moved
// into the keyring: { target: targetKey, encryptedPassword }. Survives reset, so the setup file
// keeps working without its password.
const LEGACY_KEY='reverieLegacyPassword';
const UNRESTRICTED="The memory password is in a plain file on this computer, and Nodie has not set that file's permissions, so other accounts on this computer may be able to read it. Set up a keyring so Nodie can keep it safely.";
const NO_KEYRING="This computer has no keyring Nodie can use, so the password can't be saved here.";
/**
 * The setup file (an MCP config, e.g. ~/.config/nodie/memory/reverie.json) named by
 * REVERIE_CONFIG_PATH/REVERIE_CONFIG_SERVER. Only its four NEO4J_* values are ever read.
 * Unmute's prepare-memory.cjs reads the same file.
 */
class LegacySetupFile{
 constructor({file=()=>null,server=()=>null,platform=process.platform}={}){Object.assign(this,{file,server,platform});}
 read(){
  const file=this.file(),server=this.server();if(!file||!server)return null;
  let json;try{json=JSON.parse(fs.readFileSync(file,'utf8'));}catch{return null;}
  const env=json?.mcpServers?.[server]?.env;if(!env||typeof env!=='object')return null;
  return {file,server,json,env};
 }
 /** Where the file points, normalised like a saved connection; null if incomplete. */
 target(entry=this.read()){
  if(!entry)return null;const env=entry.env;
  try{const {password,...target}=validateConnection({uri:env.NEO4J_URI,database:env.NEO4J_DATABASE||'neo4j',username:env.NEO4J_USERNAME,password:''});return target;}catch{return null;}
 }
 plaintext(entry=this.read()){return typeof entry?.env?.NEO4J_PASSWORD==='string'&&entry.env.NEO4J_PASSWORD.length>0;}
 /**
  * Can this computer make the file owner-only? chmod does it on Linux and macOS; on Windows it
  * only toggles read-only, so nothing restricts the file there (Settings says so).
  */
 restricts(){return this.platform!=='win32';}
 /** Owner-only access. True when the mode had to be tightened. */
 protect(entry=this.read()){
  if(!entry||!this.restricts())return false;
  try{const mode=fs.statSync(entry.file).mode&0o777;if(!(mode&0o077))return false;fs.chmodSync(entry.file,0o600);return true;}catch{return false;}
 }
 /** The file name to show when asking (never the full path). */
 name(entry=this.read()){return entry?path.basename(entry.file):'';}
 /**
  * Rewrite the file without NEO4J_PASSWORD: 0600, flushed to disk, then renamed over the real
  * file. A symlinked setup file is resolved first, so the password really leaves the file the
  * link points to (renaming onto the link would only replace the link).
  */
 stripPassword(entry=this.read()){
  if(!this.plaintext(entry))return false;
  const real=fs.realpathSync(entry.file);
  const json=structuredClone(entry.json);delete json.mcpServers[entry.server].env.NEO4J_PASSWORD;
  const temp=path.join(path.dirname(real),`.${path.basename(real)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
  let fd;
  try{
   fd=fs.openSync(temp,'wx',0o600);fs.writeFileSync(fd,JSON.stringify(json,null,2)+'\n');fs.fsyncSync(fd);fs.closeSync(fd);fd=undefined;
   fs.renameSync(temp,real);
   try{const dir=fs.openSync(path.dirname(real),'r');try{fs.fsyncSync(dir);}finally{fs.closeSync(dir);}}catch{/* best effort */}
  }catch(error){if(fd!==undefined)try{fs.closeSync(fd);}catch{}try{fs.unlinkSync(temp);}catch{}throw error;}
  return true;
 }
}
function validateConnection(input){
 if(!input||Object.getPrototypeOf(input)!==Object.prototype||Object.keys(input).some(k=>!['uri','database','username','password'].includes(k)))throw Error('Invalid memory connection');
 const {uri,database,username,password=''}=input;
 if(typeof uri!=='string'||uri.length>512)throw Error('Enter a valid Neo4j address');
 let url;try{url=new URL(uri);}catch{throw Error('Enter a valid Neo4j address');}
 if(!['bolt:','bolt+s:','neo4j:','neo4j+s:'].includes(url.protocol)||!url.hostname||url.username||url.password||url.search||url.hash||!['','/'].includes(url.pathname))throw Error('Use a Neo4j or Bolt URI without credentials or a path');
 if(typeof database!=='string'||!database.trim()||database.length>128||/[\p{Cc}\p{Cf}]/u.test(database))throw Error('Enter a database name');
 if(typeof username!=='string'||!username.trim()||username.length>128||/[\p{Cc}\p{Cf}]/u.test(username))throw Error('Enter a username');
 if(typeof password!=='string'||password.length>4096||password.includes('\0'))throw Error('Invalid password');
 return {uri:url.href.replace(/\/$/,''),database:database.trim(),username:username.trim(),password};
}
function targetKey(value){return value?crypto.createHash('sha256').update(JSON.stringify([value.uri,value.database,value.username])).digest('hex'):'legacy';}
class MemorySettings{
 constructor({store,safeStorage,connect=connectReverie,legacy=new LegacySetupFile()}){Object.assign(this,{store,safeStorage,connect,legacy});}
 secure(){return this.safeStorage.isEncryptionAvailable()&&this.safeStorage.getSelectedStorageBackend?.()!=='basic_text';}
 status(){
  const saved=this.store.get(KEY),secure=this.secure(),entry=this.legacy.read(),legacyTarget=this.legacy.target(entry);
  let warning=null;
  if(this.legacy.plaintext(entry)){
   // No keyring: the password can't move, so at least keep the file to its owner.
   const tightened=!secure&&this.legacy.protect(entry);
   warning=secure?`The memory password is also in a plain file on this computer (${this.legacy.name(entry)}). Save here with the same address, database and username to keep it in the keyring, and Nodie will ask before taking it out of the file.`
    :!this.legacy.restricts()?UNRESTRICTED
    :`The memory password is in a plain file on this computer${tightened?'; only you can read it now':', readable only by you'}. Set up a keyring so Nodie can keep it safely.`;
  }
  // Shown when nothing is saved here yet: the setup file's target, so Save can import it.
  const shown=saved||legacyTarget;
  return {mode:saved?'configured':'legacy',uri:shown?.uri||'',database:shown?.database||'neo4j',username:shown?.username||'',hasPassword:Boolean(saved?.encryptedPassword),
   legacyImport:Boolean(!saved&&legacyTarget&&this.legacy.plaintext(entry)),secureStorage:secure,warning};
 }
 unlock(encrypted){
  if(!this.secure())throw Error(NO_KEYRING);
  try{return this.safeStorage.decryptString(Buffer.from(encrypted,'base64'));}catch{throw Error("The saved password can't be unlocked. Enter it again.");}
 }
 prepare(input){
  const value=validateConnection(input),saved=this.store.get(KEY);
  if(!value.password){
   const entry=this.legacy.read(),legacyTarget=this.legacy.target(entry);
   if(saved&&targetKey(saved)===targetKey(value))value.password=this.unlock(saved.encryptedPassword);
   // Import: the same connection as the setup file, whose password is still there in plain text.
   else if(legacyTarget&&targetKey(legacyTarget)===targetKey(value)&&this.legacy.plaintext(entry))value.password=entry.env.NEO4J_PASSWORD;
   else throw Error('Enter the password for this connection.');
  }
  if(!value.password)throw Error('Enter the password for this connection.');
  return value;
 }
 /**
  * removeFromFile: the owner confirmed taking the password out of the setup file. That file may
  * belong to another program, so without this the file is never touched: the keyring gets a copy
  * and the result says the file still has it (keptInFile).
  */
 save(input,{removeFromFile=false}={}){
  if(!this.secure())throw Error(NO_KEYRING);
  const value=this.prepare(input);let encryptedPassword;
  try{encryptedPassword=this.safeStorage.encryptString(value.password).toString('base64');}catch{throw Error("The password couldn't be stored safely.");}
  const {password,...publicFields}=value;this.store.set(KEY,{...publicFields,encryptedPassword});
  // The same password as the setup file's: keep a keyring copy for that file's target, so
  // "Go back to the setup file" still works if the password later leaves the file.
  let removedFromFile=false,keptInFile=false;const entry=this.legacy.read(),legacyTarget=this.legacy.target(entry);
  if(legacyTarget&&targetKey(legacyTarget)===targetKey(value)&&this.legacy.plaintext(entry)&&entry.env.NEO4J_PASSWORD===password){
   this.store.set(LEGACY_KEY,{target:targetKey(legacyTarget),encryptedPassword});
   if(removeFromFile===true){try{removedFromFile=this.legacy.stripPassword(entry);}catch{removedFromFile=false;}}
   keptInFile=!removedFromFile;
  }
  return {...this.status(),removedFromFile,keptInFile};
 }
 /** Would saving this connection offer to take the password out of the setup file? */
 offersRemoval(input){
  let value;try{value=validateConnection({...input,password:''});}catch{return null;}
  const entry=this.legacy.read(),legacyTarget=this.legacy.target(entry);
  if(!legacyTarget||targetKey(legacyTarget)!==targetKey(value)||!this.legacy.plaintext(entry))return null;
  if(typeof input?.password==='string'&&input.password&&input.password!==entry.env.NEO4J_PASSWORD)return null;
  return {file:this.legacy.name(entry)};
 }
 /** The setup file's password, from the keyring, once it has been moved out of the file. */
 legacyPassword(credentials){
  const kept=this.store.get(LEGACY_KEY);if(!kept||!credentials?.NEO4J_URI)return null;
  let target;try{const {password,...t}=validateConnection({uri:credentials.NEO4J_URI,database:credentials.NEO4J_DATABASE||'neo4j',username:credentials.NEO4J_USERNAME,password:''});target=t;}catch{return null;}
  return targetKey(target)===kept.target?this.unlock(kept.encryptedPassword):null;
 }
 reset(){this.store.delete(KEY);return this.status();}
 credentials(){
  if(!this.store.get(KEY))return null;
  const fields=this.statusFields(),value=validateConnection({...fields,password:''});
  value.password=this.unlock(this.store.get(KEY).encryptedPassword);
  return {NEO4J_URI:value.uri,NEO4J_DATABASE:value.database,NEO4J_USERNAME:value.username,NEO4J_PASSWORD:value.password};
 }
 statusFields(){const {uri,database,username}=this.store.get(KEY);return {uri,database,username};}
 async test(input){
  if(this.testing)throw Error('A connection test is already running');
  const value=this.prepare(input);let client;this.testing=true;
  try{
   client=await this.connect({NEO4J_URI:value.uri,NEO4J_DATABASE:value.database,NEO4J_USERNAME:value.username,NEO4J_PASSWORD:value.password});
   const result=await client.callTool({name:'search_memories',arguments:{query:'Nodie connection test',limit:1,depth:0,search_mode:'keyword'}},undefined,{timeout:5000});
   if(result?.isError)throw Error('Unavailable');
   return {state:'connected',message:'Connected. Nodie could read her memories; nothing was changed.'};
  }catch{throw Error("Couldn't connect. Check the address, database, username, password and network.");}
  finally{try{await client?.close().catch(()=>{});}finally{this.testing=false;}}
 }
}
module.exports={MemorySettings,LegacySetupFile,validateConnection,targetKey};
