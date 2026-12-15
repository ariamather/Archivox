import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Use isolated CLI state and attach a credential only for a hosted OAuth grant. */
export async function openCliClient(kind, base, token) {
  const url = base + "/mcp";
  const root = await mkdtemp(join(process.env.VOXEL_CLI_SCRATCH || tmpdir(),"voxel-studio-cli-"));
  const env = { ...process.env, HOME: root, CODEX_HOME: join(root, "codex"), CLAUDE_CONFIG_DIR: join(root, "claude") };
  delete env.VOXEL_TEST_MCP_TOKEN;
  if (token) env.VOXEL_TEST_MCP_TOKEN = token;
  // These isolated clients call a loopback fixture even on hosts with a system proxy.
  for (const key of ["NO_PROXY", "no_proxy"]) {
    env[key] = [env[key], "localhost", "127.0.0.1", "::1"].filter(Boolean).join(",");
  }
  await mkdir(env.CODEX_HOME); await mkdir(env.CLAUDE_CONFIG_DIR);
  const cleanup = () => rm(root,{recursive:true,force:true,maxRetries:12,retryDelay:200});
  function checkedToolOutput(result) {
    const output = JSON.stringify(result);
    if (token) assert.equal(output?.includes(token), false, "The client tool result must never echo the fixture bearer");
    return output;
  }
  if(kind==="codex") {
    await writeFile(join(env.CODEX_HOME,"config.toml"),`model_provider = "local_test"
model = "local"
[model_providers.local_test]
name = "Tool transport acceptance"
base_url = "${base}/v1"
wire_api = "responses"
[mcp_servers.voxel_studio]
url = "${url}"
${token ? 'bearer_token_env_var = "VOXEL_TEST_MCP_TOKEN"\n' : ""}`);
    const js = env.VOXEL_CODEX_JS;
    const child = spawn(js ? process.execPath : (env.VOXEL_CODEX_EXE || "codex"),[...(js?[js]:[]),"app-server","--stdio"],{env,cwd:root,stdio:["pipe","pipe","pipe"]});
    const closed = once(child,"close").catch(()=>{});
    async function closeProcess() {
      child.stdin.end();
      let timer;
      try {
        await Promise.race([closed,new Promise(resolve=>{timer=setTimeout(()=>{child.kill();resolve();},2500);})]);
        await closed;
      } finally {clearTimeout(timer);}
    }
    const lines = createInterface({input:child.stdout});
    const waiting = new Map(); let seq=0;
    lines.on("line",line=>{try{const data=JSON.parse(line);waiting.get(data.id)?.(data);}catch{}});
    child.stderr.resume();
    const stop = ()=>{for(const done of waiting.values()) done({error:{message:"Codex app-server closed"}});};
    child.on("exit",stop);child.on("error",stop);
    const rpc=(method,params)=>new Promise((resolve,reject)=>{
      const id=++seq; const timeout=setTimeout(()=>{waiting.delete(id);reject(new Error("Codex timed out at "+method));},30000);
      waiting.set(id, data => {
        clearTimeout(timeout);
        waiting.delete(id);
        if (data.error) {
          const message = String(data.error.message);
          reject(new Error(method + ": " + (token ? message.replaceAll(token, "[fixture bearer]") : message)));
        } else resolve(data.result);
      });
      child.stdin.write(JSON.stringify({id,method,params})+"\n");
    });
    try {
      await rpc("initialize",{clientInfo:{name:"voxel-validation",version:"1"},capabilities:{experimentalApi:true}});
      child.stdin.write('{"method":"initialized","params":{}}\n');
      const {thread}=await rpc("thread/start",{cwd:root,ephemeral:true,model:"local",modelProvider:"local_test"});
      return { async call(tool,args={},expectError=false){
        const result=await rpc("mcpServer/tool/call",{threadId:thread.id,server:"voxel_studio",tool,arguments:args});
        assert.equal(!!result.isError, expectError, checkedToolOutput(result.structuredContent ?? result.content));
        if (tool === "scene_render" && args.source === "direction" && !expectError) {
          const frame = result.content.find(entry => entry.type === "image");
          assert.equal(frame?.mimeType, "image/jpeg");
          assert.ok(frame.data.startsWith("/9j/"));
        }
        return result.structuredContent;
      },async close(){lines.close();await closeProcess();await cleanup();}};
    }catch(e){await closeProcess();await cleanup();throw e;}
  }
  assert.equal(kind,"claude");
  const config=join(root,"mcp.json");
  await writeFile(config, JSON.stringify({ mcpServers: { voxel_studio: { type: "http", url,
    ...(token && { headers: { Authorization: "Bearer " + token } }),
  } } }), { mode: 0o600 });
  return { async call(tool,args={},expectError=false) {
    const name="mcp__voxel_studio__"+tool;const useId="toolu_"+randomUUID();
    let observed;
    const server=createServer(async(req,res)=>{
      if(!req.url?.startsWith("/v1/messages")){res.writeHead(404).end();return;}
      if(req.url.includes("count_tokens")){res.writeHead(200,{"Content-Type":"application/json"}).end('{"input_tokens":20}');return;}
      try {
        const chunks=[];for await(const c of req)chunks.push(c);
        const body=JSON.parse(Buffer.concat(chunks));
        const result=body.messages.flatMap(m=>Array.isArray(m.content)?m.content:[]).find(x=>x.type==="tool_result"&&x.tool_use_id===useId);
        if(result) observed=result;
        const call=!result && body.tools?.some(t=>t.name===name);
        res.writeHead(200,{"Content-Type":"text/event-stream"});
        const event=(type,props={})=>res.write("event: "+type+"\ndata: "+JSON.stringify({type,...props})+"\n\n");
        event("message_start",{message:{id:"msg_"+randomUUID(),type:"message",role:"assistant",model:body.model,content:[],stop_reason:null,stop_sequence:null,usage:{input_tokens:10,output_tokens:1}}});
        event("content_block_start",{index:0,content_block:call?{type:"tool_use",id:useId,name,input:{}}:{type:"text",text:""}});
        event("content_block_delta",{index:0,delta:call?{type:"input_json_delta",partial_json:JSON.stringify(args)}:{type:"text_delta",text:"Completed."}});
        event("content_block_stop",{index:0});event("message_delta",{delta:{stop_reason:call?"tool_use":"end_turn",stop_sequence:null},usage:{output_tokens:1}});event("message_stop");res.end();
      }catch{res.writeHead(500).end();}
    }).listen(0,"127.0.0.1");
    await once(server,"listening");
    const localEnv={...env,ANTHROPIC_BASE_URL:"http://127.0.0.1:"+server.address().port,ANTHROPIC_API_KEY:"isolated-cli-acceptance",CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:"1",DISABLE_NON_ESSENTIAL_MODEL_CALLS:"1",ENABLE_TOOL_SEARCH:"false"};
    delete localEnv.CLAUDE_CODE_OAUTH_TOKEN;delete localEnv.ANTHROPIC_AUTH_TOKEN;
    const child=spawn(env.VOXEL_CLAUDE_EXE||"claude",["--bare","-p","--no-session-persistence","--model","claude-haiku-4-5","--strict-mcp-config","--mcp-config",config,"--tools","","--allowedTools",name,"--","Run the requested Studio tool."],{env:localEnv,cwd:root,stdio:["ignore","ignore","ignore"]});
    const timer=setTimeout(()=>child.kill(),45000);
    try{
      const [status]=await once(child,"exit");assert.equal(status,0);
      assert.ok(observed,"Claude did not return the tool result");
      assert.equal(!!observed.is_error,expectError,checkedToolOutput(observed.content));
      if (tool === "scene_render" && args.source === "direction" && !expectError) {
        const frame = Array.isArray(observed.content) && observed.content.find(entry => entry.type === "image");
        assert.equal(frame?.source?.media_type, "image/jpeg");
        assert.ok(frame.source.data.startsWith("/9j/"));
      }
      const texts = typeof observed.content === "string" ? [observed.content] :
        observed.content.filter(entry => entry.type === "text").map(entry => entry.text);
      // Claude adds image filenames and transport annotations as separate text or lines.
      for (const text of texts) {
        let payload = "";
        for (const line of text.trim().split("\n")) {
          if (!payload && !line.trimStart().startsWith("{")) continue;
          payload += (payload ? "\n" : "") + line;
          try { return JSON.parse(payload); } catch { /* Collect a multiline JSON result. */ }
        }
      }
      if (expectError) return { error: texts.join("\n") };
      throw new Error("Claude tool result did not contain a JSON object for " + tool);
    }finally{clearTimeout(timer);server.closeAllConnections();server.close();}
  },close:cleanup };
}
