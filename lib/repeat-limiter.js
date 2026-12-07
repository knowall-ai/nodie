/**
 * Wraps an emitter so a repeated message is emitted at most once per interval; any change passes at once.
 * `key` says what counts as "the same" (default: the whole text), so a line whose numbers drift can be
 * limited by its kind while the emitted text still carries the latest numbers.
 */
function repeatLimiter(emit,{interval=30000,now=Date.now,key=text=>text}={}){let last,at=0;return text=>{const t=now(),k=key(text);if(k===last&&t-at<interval)return;last=k;at=t;emit(text);};}
module.exports={repeatLimiter};
