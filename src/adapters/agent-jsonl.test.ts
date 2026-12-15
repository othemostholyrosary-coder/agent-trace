import test from 'node:test';
import assert from 'node:assert/strict';
import { parseAgentJsonl, calculateCost, sanitizeValue } from './agent-jsonl.ts';
const record=(x)=>JSON.stringify(x);

test('renders parallel tool calls as siblings beneath assistant turn',()=>{
 const input=[
  {type:'assistant',timestamp:'2026-01-01T00:00:00.000Z',message:{id:'turn-a',usage:{input_tokens:100,output_tokens:20},content:[{type:'tool_use',id:'r',name:'Read',input:{file_path:'/tmp/a'}},{type:'tool_use',id:'b',name:'Bash',input:{command:'npm test'}}]}},
  {type:'user',timestamp:'2026-01-01T00:00:00.050Z',message:{content:[{type:'tool_result',tool_use_id:'r',content:'file'},{type:'tool_result',tool_use_id:'b',content:'ok'}]}}
 ].map(record).join('\n');
 const spans=parseAgentJsonl(input);
 const parent=spans.find(s=>s.name==='Assistant turn');
 const tools=spans.filter(s=>['Read','Bash'].includes(s.name));
 assert.equal(tools.length,2); assert.ok(tools.every(s=>s.parentSpanId===parent.spanId));
 assert.equal(tools[0].startAbs,tools[1].startAbs);
});

test('computes input and output token costs',()=>{
 assert.equal(calculateCost(1_000_000,1_000_000),18);
 const span=parseAgentJsonl(record({type:'assistant',message:{id:'turn',usage:{input_tokens:1000,output_tokens:200},content:[]}}))[0];
 assert.equal(span.attributes.cost_usd,0.006);
});

test('redacts secrets, sensitive fields and local paths',()=>{
 const safe=sanitizeValue({api_key:'sk-12345678901234567890',file:'/home/alice/private.txt',body:'token=abcdefghijk'});
 assert.equal(safe.api_key,'[REDACTED]');
 assert.equal(safe.file,'[LOCAL_PATH]');
 assert.match(safe.body,/REDACTED/);
 assert.equal(sanitizeValue({input_tokens:123,output_tokens:45}).input_tokens,123);
});

test('adapts Codex response items and aggregate token-count events',()=>{
 const input=[
  {type:'response_item',item:{type:'message',role:'assistant',content:[{type:'output_text',text:'Searching'}]}},
  {type:'response_item',item:{type:'function_call',call_id:'c1',name:'Grep',arguments:'{"pattern":"TODO"}'}},
  {type:'response_item',item:{type:'function_call_output',call_id:'c1',output:'found'}},
  {type:'event_msg',payload:{type:'token_count',info:{total_token_usage:{input_tokens:10,output_tokens:5}}}}
 ].map(record).join('\n');
 const spans=parseAgentJsonl(input);
 assert.ok(spans.some(s=>s.name==='Grep'&&s.parentSpanId));
 const turn=spans.find(s=>s.name==='Assistant turn');
 assert.equal(turn.attributes.input_tokens,10);
 assert.equal(turn.attributes.output_tokens,5);
});
