/** Wraps an emitter so an identical message repeats at most once per interval; any change passes at once. */
function repeatLimiter(emit,{interval=30000,now=Date.now}={}){let last,at=0;return text=>{const t=now();if(text===last&&t-at<interval)return;last=text;at=t;emit(text);};}
module.exports={repeatLimiter};
