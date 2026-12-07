const {test}=require('node:test');const assert=require('node:assert/strict');const {EventEmitter}=require('node:events');const {windowControls,settingsPanelBounds,SETTINGS_PANEL_FRACTION}=require('../../lib/window-controls');
test('settings side panel: full work-area height on the right edge, 35% of the width (Sofa\'s detail panel)',()=>{
 assert.equal(SETTINGS_PANEL_FRACTION,0.35);
 assert.deepEqual(settingsPanelBounds({x:0,y:0,width:3840,height:2160}),{x:2496,y:0,width:1344,height:2160});
 assert.deepEqual(settingsPanelBounds({x:0,y:0,width:1920,height:1080}),{x:1248,y:0,width:672,height:1080});
 // A second display, and a work area that leaves room for a desktop panel at the top.
 assert.deepEqual(settingsPanelBounds({x:1920,y:40,width:1920,height:1040}),{x:3168,y:40,width:672,height:1040});
 assert.deepEqual(settingsPanelBounds({x:0,y:0,width:1000,height:500},0.5),{x:500,y:0,width:500,height:500});
 // settings-tv.css sizes type from the same fraction, so 1rem stays 1% of the TV width.
 const css=require('node:fs').readFileSync('settings-tv.css','utf8');
 assert.ok(css.includes(`font-size: calc(100vw / ${Math.round(SETTINGS_PANEL_FRACTION*100)});`));
});
test('compact: fullscreen restores compact bounds, Escape and tray preserve the running window',()=>{
 const w=new EventEmitter();w.webContents=new EventEmitter();const modes=[];w.webContents.send=(_c,x)=>modes.push(x);const bounds={x:50,y:70,width:300,height:300};
 Object.assign(w,{getBounds:()=>bounds,setBounds:x=>w.bounds=x,setAlwaysOnTop:x=>w.above=x,setResizable:x=>w.resizable=x,setFullScreen:x=>w.nativeFull=x,isFullScreen:()=>Boolean(w.nativeFull),hide:()=>w.hidden=true,show:()=>w.hidden=false,focus:()=>w.focused=true});
 let interactive=false;const c=windowControls(w,{setFullScreen:x=>interactive=x});
 c.action('fullscreen');assert.equal(w.nativeFull,true);assert.equal(interactive,true);assert.equal(w.above,false);
 c.action('tray');assert.equal(w.hidden,true);c.action('show');assert.equal(w.hidden,false);assert.equal(w.focused,true);
 let prevented=false;w.webContents.emit('before-input-event',{preventDefault:()=>prevented=true},{type:'keyDown',key:'Escape'});
 assert.equal(prevented,true);assert.equal(w.nativeFull,false);w.emit('leave-full-screen');assert.deepEqual(w.bounds,bounds);assert.equal(w.resizable,false);assert.equal(interactive,false);assert.equal(w.above,true);
 assert.throws(()=>c.action('run-command'));assert.equal(modes.at(-1).fullscreen,false);
});
test('compact: Escape shortcut exists only while fullscreen is visible and focused',()=>{
 const w=new EventEmitter();w.webContents=new EventEmitter();w.webContents.send=()=>{};
 Object.assign(w,{visible:true,focused:true,isFocused:()=>w.focused,isVisible:()=>w.visible,getBounds:()=>({width:300,height:300}),setBounds:()=>{},setAlwaysOnTop:()=>{},setResizable:()=>{},setFullScreen:x=>w.full=x,isFullScreen:()=>w.full,hide:()=>{w.visible=false;w.emit('hide');},show:()=>{w.visible=true;w.emit('show');},focus:()=>{}});
 const keys=new Map();const c=windowControls(w,{setFullScreen:()=>{}},{register:(k,v)=>keys.set(k,v),unregister:k=>keys.delete(k)});
 c.action('fullscreen');assert.ok(keys.has('Escape'));c.action('tray');assert.equal(keys.has('Escape'),false);c.action('show');assert.ok(keys.has('Escape'));
 w.focused=false;w.emit('blur');assert.equal(keys.has('Escape'),false);
 w.focused=true;w.emit('focus');assert.ok(keys.has('Escape'));
 keys.get('Escape')();w.emit('leave-full-screen');assert.equal(keys.has('Escape'),false);
});
test('--tv (launcher-managed): rejects floating/tray controls, leaves Escape to the page and respects an external full-screen exit',()=>{
 const w=new EventEmitter();w.webContents=new EventEmitter();const modes=[];w.webContents.send=(_channel,value)=>modes.push(value);let restores=0,interactive=false;
 Object.assign(w,{isFocused:()=>true,isVisible:()=>true,getBounds:()=>({x:0,y:0,width:300,height:300}),setBounds:()=>restores++,setAlwaysOnTop:()=>{},setResizable:()=>{},setFullScreen:value=>w.full=value,isFullScreen:()=>w.full});
 const keys=new Map();const c=windowControls(w,{setFullScreen:value=>interactive=value},{register:(key,fn)=>keys.set(key,fn),unregister:key=>keys.delete(key)},{mode:'tv'});
 c.action('fullscreen');assert.equal(keys.has('Escape'),false);
 assert.throws(()=>c.action('restore'),/TV launcher/);assert.throws(()=>c.action('tray'),/TV launcher/);
 w.full=false;w.emit('leave-full-screen');assert.equal(restores,0);assert.equal(interactive,true);assert.equal(modes.at(-1).tv,true);assert.equal(modes.at(-1).fullscreen,false);
 let prevented=false;w.webContents.emit('before-input-event',{preventDefault:()=>prevented=true},{type:'keyDown',key:'Escape'});assert.equal(prevented,false);
});
test('tv: onChange hears Sofa\'s corner and the return to full screen (lip sync follows it)',()=>{
 const w=new EventEmitter();w.webContents=new EventEmitter();w.webContents.send=()=>{};const changes=[];
 Object.assign(w,{isFocused:()=>true,isVisible:()=>true,getBounds:()=>({x:0,y:0,width:300,height:300}),setBounds:()=>{},setAlwaysOnTop:()=>{},setResizable:()=>{},setFullScreen:value=>w.full=value,isFullScreen:()=>w.full});
 const c=windowControls(w,{setFullScreen:()=>{}},null,{mode:'tv',onChange:state=>changes.push(state)});
 c.action('fullscreen');assert.deepEqual(changes.at(-1),{fullscreen:true,tv:true});
 w.full=false;w.emit('leave-full-screen');assert.deepEqual(changes.at(-1),{fullscreen:false,tv:true});assert.equal(c.isFullscreen(),false);
 w.emit('enter-full-screen');assert.deepEqual(changes.at(-1),{fullscreen:true,tv:true});
});
