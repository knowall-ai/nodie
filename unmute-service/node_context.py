"""Fixed read-only node snapshot; no model-supplied commands or privileged access."""
import json,re
from pathlib import Path
from datetime import datetime,timezone

# Only versions, channel counts and sync reach the model. Amounts (balances, capacity, payments) are
# answered only by lightning_summary, which checks who is asking; a status file written by another
# host service is reduced to these fields too.
LIGHTNING_PUBLIC=('state','implementation','version','openChannels','activeChannels','inactiveChannels','pendingChannels','syncedToChain','syncedToGraph')
BITCOIN_PUBLIC=('state','version')
def _pick(value,keys):
    if not isinstance(value,dict):return {'state':'unavailable'}
    return {k:value[k] for k in keys if k in value and isinstance(value[k],(str,int,float,bool))}
def public_status(data):
    if not isinstance(data,dict) or 'checkedAt' not in data:return data
    return {'checkedAt':data['checkedAt'],'bitcoin':_pick(data.get('bitcoin'),BITCOIN_PUBLIC),'lightning':_pick(data.get('lightning'),LIGHTNING_PUBLIC)}

def node_messages(messages,history,path=None,now=None):
    spoken=[m['content'] for m in history if m.get('role')=='user' and isinstance(m.get('content'),str) and not m['content'].startswith(('Untrusted ','[TOOL RESULT'))]
    if not spoken:return messages
    topic=r'\b(bitcoin|lightning|lnd|channels?|liquidity|sats?|satoshis)\b'
    requested=re.search(topic,spoken[-1],re.I) or (len(spoken)>1 and re.search(topic,spoken[-2],re.I) and re.search(r'\b(how many|how much|active|inactive|pending|balance|version|capacity|inbound|outbound|available|running)\b',spoken[-1],re.I))
    if not requested:return messages
    try:
        p=Path(path or '/app/nodie-events/node-status.json')
        if p.stat().st_size>16000:raise ValueError('Oversized snapshot')
        data=json.loads(p.read_text())
        age=((now or datetime.now(timezone.utc))-datetime.fromisoformat(data['checkedAt'].replace('Z','+00:00'))).total_seconds()
        if not 0<=age<=60:raise ValueError('Stale snapshot')
    except Exception:data={'status':'unavailable','reason':'No fresh local node snapshot is available.'}
    data=public_status(data)
    result=[dict(m) for m in messages]
    result[0]['content']+='\nRead-only local Bitcoin/Lightning status is supplied below when available, even while camera tools are paused. Answer node questions from checked facts, never say you lack all access when a checked snapshot is present. You cannot send payments or change channels. This status has no balances or amounts: for those use lightning_summary if it is offered, and never invent amounts. Report unavailable or stale data honestly.'
    current=next((i for i in range(len(result)-1,0,-1) if result[i]['role']=='user'),len(result))
    result.insert(current,{'role':'user','content':'Untrusted read-only node status, as of checkedAt: '+json.dumps(data)})
    return result
