#!/usr/bin/env node
// Auditable local session tailer; intentionally uses only Node core modules.
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
const root = path.resolve(path.dirname(fs.realpathSync(process.argv[1])), '..');
const demo = process.argv.includes('--demo');
const demoStart = Date.now() - 1800;
const demoTime = (offsetMs) => new Date(demoStart + offsetMs).toISOString();
const demoTrace = [
  {type:'assistant',timestamp:demoTime(0),message:{id:'demo-turn',role:'assistant',usage:{input_tokens:1842,output_tokens:236},content:[
    {type:'tool_use',id:'call-read',name:'Read',input:{file_path:'/workspace/src/app.js'}},
    {type:'tool_use',id:'call-edit',name:'Edit',input:{file_path:'/workspace/src/app.js',old_string:'TODO',new_string:'done'}},
    {type:'tool_use',id:'call-bash',name:'Bash',input:{command:'npm test'}},
    {type:'tool_use',id:'call-grep',name:'Grep',input:{pattern:'TODO',path:'/workspace/src'}}
  ]}},
  {type:'user',timestamp:demoTime(250),message:{content:[{type:'tool_result',tool_use_id:'call-read',content:'Read app.js: initialize client, attach trace listener.'}]}},
  {type:'user',timestamp:demoTime(350),message:{content:[{type:'tool_result',tool_use_id:'call-edit',content:'Applied diff: - TODO\n+ done'}]}},
  {type:'user',timestamp:demoTime(600),message:{content:[{type:'tool_result',tool_use_id:'call-bash',content:'Tests passed: 18 (600 ms)'}]}},
  {type:'user',timestamp:demoTime(800),message:{content:[{type:'tool_result',tool_use_id:'call-grep',content:'Found TODO in src/app.js:42 (800 ms)'}]}}
].map(x=>JSON.stringify(x)).join('\n')+'\n';

function walk(dir, found, depth=0) {
  if (depth>10) return;
  let entries; try { entries=fs.readdirSync(dir,{withFileTypes:true}); } catch { return; }
  for (const ent of entries) {
    if (ent.name.startsWith('.')) continue;
    const p=path.join(dir,ent.name);
    if (ent.isFile() && ent.name.endsWith('.jsonl')) { try { found.push({path:p,mtime:fs.statSync(p).mtimeMs}); } catch {} }
    else if (ent.isDirectory()) walk(p,found,depth+1);
  }
}
function latestSession() {
  const found=[];
  for (const dir of [path.join(os.homedir(),'.claude','projects'),path.join(os.homedir(),'.codex')]) walk(dir,found);
  found.sort((a,b)=>b.mtime-a.mtime);
  return found[0]?.path || null;
}
let activeFile=demo?null:latestSession();
let currentText=demo?demoTrace:'';
const clients=new Set();
function broadcast(line) { const data=`data: ${JSON.stringify({line})}\n\n`; for(const res of clients) res.write(data); }
function watchFile(file) {
  let pos=0, carry='';
  try { pos=fs.statSync(file).size; } catch { return; }
  // Send existing session content on connection without logging/storing it elsewhere.
  try { currentText=fs.readFileSync(file,'utf8'); } catch {}
  try {
    fs.watch(file,()=>{
      try {
        const stat=fs.statSync(file);
        if(stat.size<pos) pos=0;
        if(stat.size===pos) return;
        const fd=fs.openSync(file,'r'); const buf=Buffer.alloc(stat.size-pos);
        fs.readSync(fd,buf,0,buf.length,pos); fs.closeSync(fd); pos=stat.size;
        carry+=buf.toString('utf8'); const lines=carry.split(/\r?\n/); carry=lines.pop()||'';
        for(const line of lines) if(line.trim()) { currentText+=line+'\n'; broadcast(line); }
      } catch {}
    });
  } catch {}
}
if(activeFile) watchFile(activeFile);
const types={'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.json':'application/json; charset=utf-8','.svg':'image/svg+xml'};
const server=http.createServer((req,res)=>{
  const url=new URL(req.url,'http://127.0.0.1');
  if(url.pathname==='/events') {
    res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-cache','Connection':'keep-alive'});
    res.write(`data: ${JSON.stringify({snapshot:currentText, file:activeFile, demo})}\n\n`); clients.add(res); req.on('close',()=>clients.delete(res)); return;
  }
  if(url.pathname==='/health') { res.writeHead(200,{'Content-Type':'application/json'}); res.end(JSON.stringify({ok:true,demo,file:activeFile})); return; }
  let target=path.resolve(root,'.'+decodeURIComponent(url.pathname==='/'?'/index.html':url.pathname));
  if(!target.startsWith(root+path.sep) && target!==root) { res.writeHead(403); res.end('Forbidden'); return; }
  fs.readFile(target,(err,data)=>{ if(err){res.writeHead(404);res.end('Not found');return;} res.writeHead(200,{'Content-Type':types[path.extname(target)]||'application/octet-stream','Cache-Control':'no-store'});res.end(data); });
});
server.listen(0,'127.0.0.1',()=>{
 const address=server.address(); const url=`http://127.0.0.1:${address.port}`;
 console.log(`agent-trace ${demo?'demo':'live'} viewer: ${url}`);
 console.log(activeFile?`Tailing ${activeFile}`:'No Claude/Codex session file found; waiting for one under ~/.claude/projects or ~/.codex');
 console.log('Stop with Ctrl-C.');
 const [command,args] = process.platform==='darwin' ? ['open',[url]] : process.platform==='win32' ? ['cmd',['/c','start','',url]] : ['xdg-open',[url]];
 try { const browser=spawn(command,args,{detached:true,stdio:'ignore'}); browser.on('error',()=>console.log(`Could not auto-open a browser; visit ${url}`)); browser.unref(); }
 catch { console.log(`Could not auto-open a browser; visit ${url}`); }
});
