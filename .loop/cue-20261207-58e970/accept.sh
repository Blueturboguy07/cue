#!/bin/bash
# accept.sh <build-dir>: 0 = problem absent, 1 = present, 2 = cannot run
D="$1"; [ -d "$D/src" ] || { echo "EVIDENCE: no build dir"; exit 2; }
command -v node >/dev/null || { echo "EVIDENCE: node missing"; exit 2; }
export HOME=$(mktemp -d); T=$(mktemp -d)
cat > "$T/p.js" <<'JS'
const http=require('http');const dir=require('path').resolve(process.argv[2]);
const {createLLM}=require(dir+'/src/llm');
const msgs=['Multimodal data provided, but model does not support multimodal requests','this model is missing data required for image input'];
(async()=>{let bad=0;
for(const m of msgs){let n=0;
 const srv=http.createServer((q,r)=>{let b='';q.on('data',c=>b+=c);q.on('end',()=>{n++;
  if(b.includes('"images"')){r.writeHead(400,{'content-type':'application/json'});return r.end(JSON.stringify({error:m}));}
  r.writeHead(200);r.end(JSON.stringify({message:{content:'ok'},done:false})+'\n'+JSON.stringify({done:true,done_reason:'stop'})+'\n');});});
 await new Promise(r=>srv.listen(0,'127.0.0.1',r));
 const llm=createLLM({provider:'ollama',apiKeys:{ollama:'http://127.0.0.1:'+srv.address().port},models:{ollama:{fast:'qwen3:0.6b',smart:'qwen3:0.6b'}}});
 let out='',res;
 try{await llm.stream({system:'s',turns:[{role:'user',text:'hello'}],imageDataUrl:'data:image/png;base64,AAAA',onToken:t=>out+=t});res='answer='+out}catch(e){res='error='+e.message;bad++}
 console.log('EVIDENCE: fake-ollama 400 "'+m.slice(0,40)+'..." requests='+n+' '+res);srv.close();}
process.exit(bad?1:0)})().catch(e=>{console.log('EVIDENCE: harness failure '+e.message);process.exit(2)});
JS
timeout 120 node "$T/p.js" "$D"; rc=$?
echo "EVIDENCE: probe exit=$rc"
[ $rc -eq 0 ] && exit 0; [ $rc -eq 1 ] && exit 1; exit 2
