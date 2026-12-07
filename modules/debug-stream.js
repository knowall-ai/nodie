/**
 * Opt-in in-memory text diagnostics; never render data as markup (textContent only).
 * Each entry is a row: [source chip] [ERROR/WARNING tag] ........ [HH:MM:SS], then the text, with
 * any JSON payload set apart in monospace.
 */
class DebugStream {
 /** Sources that carry speech: their words are never read as a problem report. */
 static SPEECH=new Set(['Heard','Said','Speaker words']);
 static KIND={Heard:'heard',Microphone:'heard','Speaker words':'heard','Voice recognition':'heard',Said:'said'};
 static ERROR=/\b(errors?|fail(ed|ure|s)?|exception|refused|timed out|timeout|unavailable|crash(ed)?)\b/i;
 static WARN=/\b(warn(ing)?|retry(ing)?|reconnect(ing)?|slow|degraded)\b/i;
 /** 'error' | 'warn' | '' — an explicit level wins, otherwise the source and text are read. */
 static level(source,text,level){if(level==='error'||level==='warn')return level;if(DebugStream.SPEECH.has(source))return '';const all=source+' '+text;return DebugStream.ERROR.test(all)?'error':DebugStream.WARN.test(all)?'warn':'';}
 /** Fixed-width 24-hour clock, whatever the locale, so the time column lines up. */
 static time(at){const d=new Date(at),two=n=>String(n).padStart(2,'0');return two(d.getHours())+':'+two(d.getMinutes())+':'+two(d.getSeconds());}
 /** Split "words {json}" into [words, json]; the JSON is re-spaced so it wraps between values. */
 static split(text){let i=text.search(/[{[]/);for(let tries=0;i>=0&&tries<8;tries++){try{const value=JSON.parse(text.slice(i));if(value&&typeof value==='object')return [text.slice(0,i).trimEnd(),JSON.stringify(value,null,1).replace(/([{[])\n\s*/g,'$1').replace(/\n\s*([}\]])/g,'$1').replace(/\n\s*/g,' ')];}catch{}const next=text.slice(i+1).search(/[{[]/);if(next<0)break;i+=next+1;}return [text,''];}
 constructor({limit=200}={}){this.limit=limit;this.enabled=false;this.rows=[];this.panel=document.getElementById('debug-stream');this.list=document.getElementById('debug-lines');this.count=document.getElementById('debug-count');this.button=document.getElementById('control-debug');this.button?.addEventListener('click',()=>{this.enabled=!this.enabled;this.button.setAttribute('aria-pressed',String(this.enabled));const label=this.enabled?'Debug on':'Debug off';this.button.setAttribute('aria-label',label);this.button.title=label;this.panel.hidden=!this.enabled;this.follow();});document.getElementById('debug-clear')?.addEventListener('click',()=>{this.list.replaceChildren();this.rows=[];this.last=null;this.counted();this.edges();});window.nodie?.onDebugEvent?.(event=>this.add(event.source,event.text,false,event.level));window.addEventListener?.('resize',()=>this.follow());this.panel.addEventListener?.('scroll',()=>this.edges());}
 /** Keep the newest entry in view unless the log itself has focus (it is being read). */
 follow(){if(this.enabled&&!this.panel.matches?.(':focus'))this.panel.scrollTop=this.panel.scrollHeight;this.edges();}
 /** Mark whether there is more above/below, for the scroll hint's arrows. */
 edges(){const p=this.panel;if(!p.dataset)return;p.dataset.above=String(p.scrollTop>1);p.dataset.below=String(p.scrollHeight-p.clientHeight-p.scrollTop>1);}
 counted(){if(this.count)this.count.textContent=this.rows.length+(this.rows.length===1?' event':' events');}
 /** Fill one row from its entry; called again when streamed text is appended to it. */
 render(entry){const [words,json]=DebugStream.split(entry.text);entry.body.textContent=words;if(json){const code=document.createElement('code');code.className='debug-json';code.textContent=json;entry.body.append(code);}const level=DebugStream.level(entry.source,entry.text,entry.level);if(level)entry.node.dataset.level=level;else delete entry.node.dataset.level;entry.tag.hidden=!level||entry.source.toLowerCase().startsWith(level);entry.tag.textContent=level==='warn'?'Warning':level==='error'?'Error':'';}
 add(source,text,append=false,level=''){if(!this.enabled || typeof source!=='string'||typeof text!=='string'||!text.trim())return;source=source.slice(0,40);text=text.slice(0,2000);const now=Date.now();if(append&&this.last?.source===source&&now-this.last.at<3000&&this.last.text.length+text.length<2000){this.last.text+=' '+text;this.last.at=now;this.render(this.last);}else{const make=(tag,name,content)=>{const el=document.createElement(tag);el.className=name;if(content)el.textContent=content;return el;};const node=document.createElement('li');const kind=DebugStream.KIND[source];if(kind)node.dataset.kind=kind;const meta=make('div','debug-meta'),tag=make('span','debug-level'),body=make('div','debug-text');meta.append(make('span','debug-source',source),tag,make('time','debug-time',DebugStream.time(now)));node.append(meta,body);this.last={node,body,tag,text,source,level,at:now};this.render(this.last);this.list.append(node);this.rows.push(node);if(this.rows.length>this.limit)this.rows.shift().remove();this.counted();}this.follow();}
 event(data){if(data.type==='conversation.item.input_audio_transcription.delta')this.add('Heard',data.delta,true);if(data.type==='response.text.delta')this.add('Said',data.delta,true);if(data.type==='input_audio_buffer.speech_started')this.add('Microphone','Speech detected');if(data.type==='response.created')this.last=null;}
}
if(typeof window!=='undefined'){window.DebugStream=DebugStream;window.addEventListener('DOMContentLoaded',()=>{if(window.NodieRenderer)window.NodieRenderer.debugStream ||= new DebugStream();});}
if(typeof module!=='undefined')module.exports={DebugStream};
