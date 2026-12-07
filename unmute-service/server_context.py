"""Fixed read-only server health summary from the host-written file; no host access or commands."""
import json,re
from pathlib import Path
from datetime import datetime,timezone

# Shared with lib/server-health.js: keep the two patterns identical (re.ASCII matches JS \b and \w).
# Bare words like swap, raid, storage or backup only count next to a server word (server, Black Panther, NAS, disks, drives, RAID), so everyday speech does not trigger it; containers are the Docker skill's.
TOPIC=r"\bhow(?:'s| is| are)(?: the)? (?:server|black ?panther|nas|disks?|hard ?drives?|raid)(?: (?:doing|going|looking|holding up))?(?: (?:today|now|right now|at the moment|lately))?[?.! ]*$|\bis (?:the )?(?:server|black ?panther|nas) (?:ok(?:ay)?|fine|alright|healthy|up|running hot)\b|\bis everything (?:ok(?:ay)?|alright|all right|fine|good|healthy) (?:with|on) (?:the )?(?:server|black ?panther|nas)\b|\b(?:crowd ?sec|disk ?space|cpu|gpu|graphics card|uptime|load average|(?:os|system|package|security|apt|pending|server) updates?|(?:last|latest|nightly|night's|off-?host|server) backups?|backups? (?:run|ran|work\w*|fail\w*|succeed\w*|finish\w*|complete\w*)|need(?:s|ed)? (?:a |to )?reboot|reboot (?:is )?(?:required|needed))\b|\b(?:server|black ?panther|nas|disks?|hard ?drives?|raid)\b.*\b(?:health\w*|ok(?:ay)?|alright|status|problems?|issues?|wrong|load|hot|temperatures?|swap|bans?|banned|storage|reboot\w*|backups?|ram|memory|space|full|degraded)\b|\b(?:health\w*|status|problems?|issues?|wrong|swap|bans?|banned|storage|reboot\w*|backups?|ram|memory|space|full|degraded)\b.*\b(?:server|black ?panther|nas|disks?|hard ?drives?|raid)\b"
FOLLOW_UP=r'\b(how many|which|what about|any|how much|how full|how hot|free|space|disks?|raid|gpu|cpu|memory|backups?|bans?|updates?|load|status|temperatures?)\b'

def server_messages(messages,history,path=None,now=None):
    spoken=[m['content'] for m in history if m.get('role')=='user' and isinstance(m.get('content'),str) and not m['content'].startswith(('Untrusted ','[TOOL RESULT'))]
    if not spoken:return messages
    F=re.I|re.ASCII
    requested=re.search(TOPIC,spoken[-1],F) or (len(spoken)>1 and re.search(TOPIC,spoken[-2],F) and re.search(FOLLOW_UP,spoken[-1],F))
    if not requested:return messages
    try:
        p=Path(path or '/app/nodie-events/server-status.json')
        if p.stat().st_size>16000:raise ValueError('Oversized snapshot')
        data=json.loads(p.read_text())
        age=((now or datetime.now(timezone.utc))-datetime.fromisoformat(data['checkedAt'].replace('Z','+00:00'))).total_seconds()
        if not -5<=age<=90:raise ValueError('Stale snapshot')
        if data.get('state')!='checked':raise ValueError('Unchecked snapshot')
        # Stay small for the 8k context: keep the problems and headline numbers, trim long lists first.
        if len(json.dumps(data))>6000:
            if isinstance(data.get('disks'),list):data['disks']=data['disks'][:6]
            if isinstance(data.get('failedUnits'),dict) and isinstance(data['failedUnits'].get('names'),list):data['failedUnits']['names']=data['failedUnits']['names'][:5]
            data['trimmed']=True
        # Still too big (an unexpected field): keep only the verdict.
        if len(json.dumps(data))>8000:
            problems=data.get('problems') if isinstance(data.get('problems'),list) else []
            data={'checkedAt':data['checkedAt'],'state':'checked','problems':[str(p)[:200] for p in problems[:10]],'allOk':data.get('allOk') is True,'trimmed':True,'detailsOmitted':True}
    except Exception:data={'state':'unavailable','reason':'No fresh server health status is available.'}
    result=[dict(m) for m in messages]
    result[0]['content']+='\nRead-only server health status for this server is supplied below when available. Lead with anything in its problems list; if there are none, say all is fine and give one or two key numbers. Never invent figures. If the status is unavailable, say so. You cannot change, restart or update anything.'
    current=next((i for i in range(len(result)-1,0,-1) if result[i]['role']=='user'),len(result))
    result.insert(current,{'role':'user','content':'Untrusted read-only server health status, as of checkedAt: '+json.dumps(data)})
    return result
