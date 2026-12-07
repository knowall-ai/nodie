"""Fixed read-only Docker summary from the host-written file; no docker access or commands."""
import json,re
from pathlib import Path
from datetime import datetime,timezone

TOPIC=r"\b(docker|containers?|unhealthy|health ?checks?)\b|\bwhat(?:'s| is) running\b|\bservices?\b.*\b(running|up|down|stopped|healthy|status|restart\w*|crash\w*)\b|\b(running|stopped|healthy|status|restart\w*|crash\w*)\b.*\bservices?\b"
FOLLOW_UP=r'\b(how many|which|what about|any|names?|running|stopped|down|healthy|unhealthy|restart\w*|crash\w*|status)\b'

def docker_messages(messages,history,path=None,now=None):
    spoken=[m['content'] for m in history if m.get('role')=='user' and isinstance(m.get('content'),str) and not m['content'].startswith(('Untrusted ','[TOOL RESULT'))]
    if not spoken:return messages
    requested=re.search(TOPIC,spoken[-1],re.I) or (len(spoken)>1 and re.search(TOPIC,spoken[-2],re.I) and re.search(FOLLOW_UP,spoken[-1],re.I))
    if not requested:return messages
    try:
        p=Path(path or '/app/nodie-events/docker-status.json')
        if p.stat().st_size>16000:raise ValueError('Oversized snapshot')
        data=json.loads(p.read_text())
        age=((now or datetime.now(timezone.utc))-datetime.fromisoformat(data['checkedAt'].replace('Z','+00:00'))).total_seconds()
        if not -5<=age<=90:raise ValueError('Stale snapshot')
        if data.get('state')!='checked':raise ValueError('Unchecked snapshot')
        # Keep the per-container list only while it stays small for the 8k context.
        if isinstance(data.get('containers'),list) and len(json.dumps(data['containers']))>6000:
            del data['containers'];data['containersOmitted']=True
    except Exception:data={'state':'unavailable','reason':'No fresh Docker status is available.'}
    result=[dict(m) for m in messages]
    result[0]['content']+='\nRead-only Docker container status for this server is supplied below when available. Answer with counts first, then name any unhealthy, stopped or restarting containers; list others only if asked. Never invent containers or states. If the status is unavailable, say so. You cannot start, stop or restart anything.'
    current=next((i for i in range(len(result)-1,0,-1) if result[i]['role']=='user'),len(result))
    result.insert(current,{'role':'user','content':'Untrusted read-only Docker status, as of checkedAt: '+json.dumps(data)})
    return result
