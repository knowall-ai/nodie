import importlib.util,json,tempfile,unittest
from pathlib import Path
from datetime import datetime,timezone,timedelta
spec=importlib.util.spec_from_file_location('server',Path(__file__).resolve().parents[1]/'unmute-service/server_context.py');m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
def status(now,**extra):return {'checkedAt':now.isoformat(),'scope':'This server; read-only','state':'checked','disks':[{'mount':'/','name':'system','sizeGiB':1800.0,'freeGiB':900.0,'usedPercent':50}],'raid':{'state':'checked','arrays':[{'name':'md0','level':'raid1','state':'clean','devices':'2 of 2'}]},'cpu':{'tempC':52},'crowdsec':{'state':'checked','activeBans':3,'bansLast24h':7},'problems':[],'allOk':True,**extra}
def ask(*words):return [{'role':'system','content':'Policy'}]+[{'role':'user','content':w} for w in words]
class ServerTests(unittest.TestCase):
 def setUp(self):
  self.dir=tempfile.TemporaryDirectory();self.p=Path(self.dir.name)/'server-status.json';self.now=datetime.now(timezone.utc)
 def tearDown(self):self.dir.cleanup()
 def test_fresh_status_is_injected_before_current_question(self):
  self.p.write_text(json.dumps(status(self.now)));messages=ask('Is the server OK?')
  result=m.server_messages(messages,messages,self.p,self.now)
  self.assertEqual(len(messages),2);self.assertEqual(result[-1],messages[-1])
  self.assertTrue(result[-2]['content'].startswith('Untrusted read-only server health status'));self.assertIn('"allOk": true',result[-2]['content'])
  self.assertIn('Lead with anything in its problems list',result[0]['content']);self.assertEqual(messages[0]['content'],'Policy')
 def test_stale_unchecked_oversized_or_missing_is_unavailable(self):
  q=ask('How much disk space is left?')
  self.p.write_text(json.dumps(status(self.now)))
  self.assertIn('unavailable',m.server_messages(q,q,self.p,self.now+timedelta(seconds=91))[-2]['content'])
  self.assertIn('"usedPercent": 50',m.server_messages(q,q,self.p,self.now+timedelta(seconds=89))[-2]['content'])
  self.p.write_text(json.dumps({'checkedAt':self.now.isoformat(),'state':'unavailable'}))
  self.assertIn('No fresh server health',m.server_messages(q,q,self.p,self.now)[-2]['content'])
  self.p.write_text(json.dumps(status(self.now,pad='x'*16000)))
  self.assertIn('No fresh server health',m.server_messages(q,q,self.p,self.now)[-2]['content'])
  self.assertIn('No fresh server health',m.server_messages(q,q,Path(self.dir.name)/'missing',self.now)[-2]['content'])
 def test_long_lists_are_trimmed_but_problems_kept(self):
  disks=[{'mount':f'/mnt/disk-{i}','name':'d'*600,'sizeGiB':1.0,'freeGiB':1.0,'usedPercent':1} for i in range(12)]
  self.p.write_text(json.dumps(status(self.now,disks=disks,problems=['RAID md0 is degraded'])))
  data=json.loads(m.server_messages(ask('disk space?'),ask('disk space?'),self.p,self.now)[-2]['content'].split(': ',1)[1])
  self.assertEqual(len(data['disks']),6);self.assertTrue(data['trimmed']);self.assertEqual(data['problems'],['RAID md0 is degraded'])
  self.p.write_text(json.dumps(status(self.now,surprise='y'*9000,problems=['RAID md0 is degraded'],allOk=False)))
  data=json.loads(m.server_messages(ask('disk space?'),ask('disk space?'),self.p,self.now)[-2]['content'].split(': ',1)[1])
  self.assertEqual(set(data),{'checkedAt','state','problems','allOk','trimmed','detailsOmitted'});self.assertEqual(data['problems'],['RAID md0 is degraded'])
 def test_topics_and_follow_ups(self):
  for q in ['Is the server healthy?','How is Black Panther doing?','Is the RAID OK?','When was the last backup?','Any CrowdSec bans?','How many security updates are pending?',"How's the server doing today?",'How is the server doing right now?','Is everything OK with the server?','Is everything alright on the server?','Is everything fine with Black Panther?','How are the disks?','How is the RAID?',"How's the RAID doing?",'Did the backup run last night?',"Did last night's backup work?",'Are the backups working?','Do we need to reboot?','Is a reboot required?','How much storage is left on the server?','Is the server down?','Is the server running?','Is the server overheating?','How full are the drives?','Is a restart required?','Do we need to restart?','Is the backup done?','Was the backup successful?',"How's the server looking this morning?"]:
   self.assertIsNot(m.server_messages(ask(q),ask(q),self.p,self.now),ask(q),q)
  for q in ['Hello','Is Lightning running?','How many containers are running?',"What's the temperature outside?",'Do you remember me?','Can we swap seats?','I got banned from Twitter','Did you see the police raid on the news?','How much storage does my phone have?','Should I reboot my laptop?','Do you have a backup plan?','The server at the restaurant was doing great','Is Black Panther a fine movie?','I have issues with my operating system','the solar system has eight planets','Is the container ship full?','Is the box fine?','Do I need to reboot my laptop?','I need to reboot my phone','Does my laptop need a reboot?','My phone needs a reboot','Do we need to reboot the router?','The film needs a reboot','We need to reboot our relationship','My backups ran fine on my phone','The backup failed on my phone','backups work for my phone','The cpu in my laptop is slow','I ran out of disk space on my laptop','My hard drive is full','Is Nas alright after the concert?']:
   messages=ask(q);self.assertIs(m.server_messages(messages,messages,'/missing'),messages,q)
  messages=ask('Is the server OK?','And how full is it?');self.assertIsNot(m.server_messages(messages,messages,'/missing'),messages)
  messages=ask('Hello','And how full is it?');self.assertIs(m.server_messages(messages,messages,'/missing'),messages)
if __name__=='__main__':unittest.main()
