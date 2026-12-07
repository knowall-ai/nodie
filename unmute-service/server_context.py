"""Fixed read-only server health summary from the host-written file; no host access or commands."""
import json,re
from pathlib import Path
from datetime import datetime,timezone

# Shared with lib/server-health.js: keep the two patterns identical (re.ASCII matches JS \b and \w).
# Bare words like swap, raid, storage or backup only count next to a server word (server, Black Panther, the NAS, disks, the drives, RAID); bare reboot/backup questions must end the sentence, so everyday speech does not trigger it; containers are the Docker skill's.
TOPIC=r"\bhow(?:'s| is| are) (?:the (?:server|nas|disks?|hard ?drives?|drives|raid)|server|black ?panther|raid)(?: (?:doing|going|looking|holding up))?(?: (?:today|now|right now|at the moment|lately|this morning|this evening|tonight))?[?.! ]*$|\bis (?:the (?:server|nas)|server|black ?panther) (?:ok(?:ay)?|fine|alright|healthy|up|down|running|overheating|running hot)\b|\bis everything (?:ok(?:ay)?|alright|all right|fine|good|healthy) (?:with|on) (?:the (?:server|nas)|the server|server|black ?panther)\b|\b(?:crowd ?sec|disk ?space|cpu|gpu|graphics card|uptime|load average|(?:os|system|package|security|apt|pending|server) updates?|(?:last|latest|nightly|off-?host|server) backups?)\b|\b(?:do|does) (?:we|it|you|the server|black ?panther) need (?:a |to )?(?:reboot|restart)(?: (?:the )?(?:server|black ?panther))?(?: (?:today|tonight|now|soon))?[?.! ]*$|\b(?:is|are) (?:a )?(?:reboot|restart)s? (?:required|needed|pending)(?: (?:today|tonight|now|soon))?[?.! ]*$|\b(?:did|has|have|is|are|was|were) (?:the |last night's |tonight's |the nightly |the server )?backups? (?:run|ran|work(?:ed|ing)?|fail(?:ed)?|succeed(?:ed)?|finish(?:ed)?|complete(?:d)?|done|successful|ok(?:ay)?)(?: (?:last night|tonight|today))?[?.! ]*$|\b(?:server|black ?panther|the nas|disks?|hard ?drives?|the drives?|raid)\b.*\b(?:health\w*|ok(?:ay)?|alright|status|problems?|issues?|wrong|load|hot|temperatures?|swap|bans?|banned|storage|reboot\w*|restart\w*|backups?|ram|memory|space|full|degraded)\b|\b(?:health\w*|status|problems?|issues?|wrong|swap|bans?|banned|storage|reboot\w*|restart\w*|backups?|ram|memory|space|full|degraded)\b.*\b(?:server|black ?panther|the nas|disks?|hard ?drives?|the drives?|raid)\b"
# Talk about someone's own device ("reboot my laptop", "disk space on my phone") is never about the server.
DEVICE=r"\b(?:my|your|his|her|their) (?:own )?(?:laptop|phone|computer|pc|mac|macbook|tablet|ipad|iphone|android|car|tv|router|watch|console|xbox|playstation|hard ?drive|drive|disk|ssd)s?\b"
FOLLOW_UP=r'\b(how many|which|what about|any|how much|how full|how hot|free|space|disks?|raid|gpu|cpu|memory|backups?|bans?|updates?|load|status|temperatures?)\b'

def server_messages(messages,history,path=None,now=None):
    spoken=[m['content'] for m in history if m.get('role')=='user' and isinstance(m.get('content'),str) and not m['content'].startswith(('Untrusted ','[TOOL RESULT'))]
    if not spoken:return messages
    F=re.I|re.ASCII
    about=lambda t:bool(re.search(TOPIC,t,F)) and not re.search(DEVICE,t,F)
    requested=not re.search(DEVICE,spoken[-1],F) and (about(spoken[-1]) or (len(spoken)>1 and about(spoken[-2]) and re.search(FOLLOW_UP,spoken[-1],F)))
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
    result[0]['content']+='\nRead-only server health status for this server is supplied below when available. Lead with anything in its problems list; if there are none, say all is fine and give one or two key numbers. Round for speech and say degrees, not C. Ban counts are numbers only. Never invent figures. If the status is unavailable, say so. You cannot change, restart or update anything.'
    current=next((i for i in range(len(result)-1,0,-1) if result[i]['role']=='user'),len(result))
    result.insert(current,{'role':'user','content':'Untrusted read-only server health status, as of checkedAt: '+json.dumps(data)})
    return result
