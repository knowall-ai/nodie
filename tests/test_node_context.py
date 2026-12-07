import importlib.util,json,tempfile,unittest
from pathlib import Path
from datetime import datetime,timezone,timedelta
spec=importlib.util.spec_from_file_location('node',Path(__file__).resolve().parents[1]/'unmute-service/node_context.py');m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
class NodeTests(unittest.TestCase):
 def test_current_snapshot_and_stale_rejection(self):
  with tempfile.TemporaryDirectory() as d:
   p=Path(d)/'node.json';now=datetime.now(timezone.utc);p.write_text(json.dumps({'checkedAt':now.isoformat(),'lightning':{'state':'checked','openChannels':3}}));messages=[{'role':'system','content':'Policy'},{'role':'user','content':'How many Lightning channels?'}]
   result=m.node_messages(messages,messages,p,now);self.assertIn('"openChannels": 3',result[-2]['content']);self.assertIn('cannot send payments',result[0]['content']);self.assertEqual(len(messages),2)
   self.assertIn('unavailable',m.node_messages(messages,messages,p,now+timedelta(seconds=61))[-2]['content'])
 def test_amounts_never_reach_the_model(self):
  with tempfile.TemporaryDirectory() as d:
   p=Path(d)/'node.json';now=datetime.now(timezone.utc)
   # A file from an older publisher or another host service, with balances, channel details and identities.
   p.write_text(json.dumps({'checkedAt':now.isoformat(),'bitcoin':{'state':'checked','version':'/Satoshi:31.1.0/','balance':777001},'lightning':{'state':'checked','version':'0.21.3','openChannels':3,'activeChannels':2,'inactiveChannels':1,'pendingChannels':1,'syncedToChain':True,'totals':{'localBalanceSats':123456789},'activeTotals':{'capacitySats':987654321},'channels':[{'capacitySats':55555}],'alias':'private-alias','onChainSats':424242}}))
   messages=[{'role':'system','content':'Policy'},{'role':'user','content':'What is my lightning balance?'}]
   content=m.node_messages(messages,messages,p,now)[-2]['content']
   for amount in ('123456789','987654321','55555','777001','424242','private-alias','totals','channels"'):self.assertNotIn(amount,content)
   for kept in ('"openChannels": 3','"activeChannels": 2','"inactiveChannels": 1','"pendingChannels": 1','"syncedToChain": true','0.21.3','Satoshi'):self.assertIn(kept,content)
 def test_unrelated_question_does_not_read_node_status(self):
  messages=[{'role':'system','content':'Policy'},{'role':'user','content':'Hello'}];self.assertIs(m.node_messages(messages,messages,'/missing'),messages)
if __name__=='__main__':unittest.main()
