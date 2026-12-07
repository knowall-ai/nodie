const fs=require('node:fs/promises');
/** passwordFor(credentials): the setup file's password from the keyring once Settings moved it out of the file. */
async function legacyCredentials(config,{passwordFor}={}){
 const file=config('REVERIE_CONFIG_PATH'),name=config('REVERIE_CONFIG_SERVER');
 if(!file||!name)return null;
 const entry=JSON.parse(await fs.readFile(file,'utf8')).mcpServers?.[name];
 if(!entry?.env)throw Error('Reverie credentials are not configured');
 const credentials=Object.fromEntries(['NEO4J_URI','NEO4J_USERNAME','NEO4J_PASSWORD','NEO4J_DATABASE'].filter(k=>typeof entry.env[k]==='string').map(k=>[k,entry.env[k]]));
 if(!credentials.NEO4J_PASSWORD&&passwordFor){const password=passwordFor(credentials);if(password)credentials.NEO4J_PASSWORD=password;}
 return credentials;
}
// NOTE (#87): this starts Reverie by re-running Electron as Node (ELECTRON_RUN_AS_NODE). #87 moves
// Reverie into a utility process and turns the runAsNode fuse off in packaged builds; whichever
// merges second must route connectReverie (Settings' Test and local voice) through #87's client.
// Reverie servers this process started and has not closed: stopped on quit (closeReverieHelpers), and killed at the
// latest when the process exits or is told to stop. lib/reverie-helper.cjs also ends each one when Nodie dies abruptly.
const helpers=new Set();
let hooked=false;
/** Kill every helper still running, synchronously (safe in an 'exit' handler). */
function killReverieHelpers(){for(const transport of helpers){const pid=transport.pid;if(pid){try{process.kill(pid,'SIGKILL');}catch{/* already gone */}}}helpers.clear();}
/** Close every helper (the SDK's stdin end, SIGTERM, then SIGKILL), then kill any left. For app quit. */
async function closeReverieHelpers(){await Promise.all([...helpers].map(t=>t.close().catch(()=>{})));killReverieHelpers();}
function hookExit(){
 if(hooked)return;hooked=true;
 process.once('exit',killReverieHelpers);
 // A stop signal: kill the helpers, then let the signal do what it would have done without this handler.
 for(const signal of ['SIGTERM','SIGINT','SIGHUP'])process.once(signal,()=>{killReverieHelpers();if(process.listenerCount(signal)===0)process.kill(process.pid,signal);});
}
async function connectReverie(credentials,{target=require.resolve('@knowall-ai/reverie/build/index.js')}={}){
 const {Client}=require('@modelcontextprotocol/sdk/client/index.js');
 const {StdioClientTransport}=require('@modelcontextprotocol/sdk/client/stdio.js');
 const transport=new StdioClientTransport({command:process.execPath,args:[require.resolve('./reverie-helper.cjs'),target],env:{...credentials,ELECTRON_RUN_AS_NODE:'1',REVERIE_EMBEDDINGS:'none',NODIE_PARENT_PID:String(process.pid)},stderr:'pipe'});
 helpers.add(transport);hookExit();
 transport.onclose=()=>helpers.delete(transport);
 const client=new Client({name:'nodie',version:'1.0.0'});
 transport.stderr?.on('data',()=>{});
 try{await client.connect(transport,{timeout:10000});await client.listTools({}, {timeout:10000});return client;}
 catch{await transport.close().catch(()=>{});helpers.delete(transport);throw Error('Reverie is unavailable');}
}
module.exports={legacyCredentials,connectReverie,closeReverieHelpers,killReverieHelpers,helperCount:()=>helpers.size};
