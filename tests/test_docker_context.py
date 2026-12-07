import importlib.util,json,tempfile,unittest
from pathlib import Path
from datetime import datetime,timezone,timedelta
spec=importlib.util.spec_from_file_location('docker',Path(__file__).resolve().parents[1]/'unmute-service/docker_context.py');m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
def status(now,**extra):return {'checkedAt':now.isoformat(),'scope':'Docker containers on this server; read-only','state':'checked','total':3,'running':2,'stopped':1,'restarting':0,'unhealthy':1,'unhealthyNames':['lnd'],'notRunningNames':['ollama'],'containers':[{'name':'lnd','state':'running','health':'unhealthy','status':'Up 4 hours (unhealthy)'}],**extra}
def ask(*words):return [{'role':'system','content':'Policy'}]+[{'role':'user','content':w} for w in words]
class DockerTests(unittest.TestCase):
 def setUp(self):
  self.dir=tempfile.TemporaryDirectory();self.p=Path(self.dir.name)/'docker-status.json';self.now=datetime.now(timezone.utc)
 def tearDown(self):self.dir.cleanup()
 def test_fresh_status_is_injected_before_current_question(self):
  self.p.write_text(json.dumps(status(self.now)));messages=ask('Are any Docker containers unhealthy?')
  result=m.docker_messages(messages,messages,self.p,self.now)
  self.assertEqual(len(messages),2);self.assertEqual(result[-1],messages[-1])
  self.assertTrue(result[-2]['content'].startswith('Untrusted read-only Docker status'));self.assertIn('"unhealthyNames": ["lnd"]',result[-2]['content'])
  self.assertIn('cannot start, stop or restart',result[0]['content']);self.assertEqual(messages[0]['content'],'Policy')
 def test_stale_unchecked_oversized_or_missing_is_unavailable(self):
  self.p.write_text(json.dumps(status(self.now)))
  self.assertIn('unavailable',m.docker_messages(ask('docker status'),ask('docker status'),self.p,self.now+timedelta(seconds=91))[-2]['content'])
  self.assertIn('"running": 2',m.docker_messages(ask('docker status'),ask('docker status'),self.p,self.now+timedelta(seconds=89))[-2]['content'])
  self.p.write_text(json.dumps({'checkedAt':self.now.isoformat(),'state':'unavailable'}))
  self.assertIn('No fresh Docker status',m.docker_messages(ask('docker status'),ask('docker status'),self.p,self.now)[-2]['content'])
  self.p.write_text(json.dumps(status(self.now,pad='x'*16000)))
  self.assertIn('No fresh Docker status',m.docker_messages(ask('docker status'),ask('docker status'),self.p,self.now)[-2]['content'])
  self.assertIn('No fresh Docker status',m.docker_messages(ask('docker status'),ask('docker status'),Path(self.dir.name)/'missing',self.now)[-2]['content'])
 def test_large_container_list_is_dropped_but_counts_kept(self):
  many=[{'name':f'service-{i}','state':'running','health':None,'status':'Up 4 hours'} for i in range(100)]
  self.p.write_text(json.dumps(status(self.now,containers=many)))
  content=m.docker_messages(ask('which containers are running?'),ask('which containers are running?'),self.p,self.now)[-2]['content']
  self.assertNotIn('service-1',content);self.assertIn('"containersOmitted": true',content);self.assertIn('"total": 3',content)
 def test_topics_and_follow_ups(self):
  for q in ['Is Docker OK?','How many containers are running?',"What's running on the server?",'Are all the services up?','Did any service crash?']:
   self.assertIsNot(m.docker_messages(ask(q),ask(q),self.p,self.now),ask(q),q)
  for q in ['Hello','Is Lightning running?','What is the weather?','Tell me about customer services']:
   messages=ask(q);self.assertIs(m.docker_messages(messages,messages,'/missing'),messages,q)
  messages=ask('Any docker problems?','Which ones are stopped?');self.assertIsNot(m.docker_messages(messages,messages,'/missing'),messages)
  messages=ask('Hello','Which ones are stopped?');self.assertIs(m.docker_messages(messages,messages,'/missing'),messages)
if __name__=='__main__':unittest.main()
