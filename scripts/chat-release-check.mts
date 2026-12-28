import assert from "node:assert/strict";
import { createTextProjection } from "../src/shared/text/text-projection.js";
import { toolCallXmlTextFilter } from "../src/shared/text/tool-call-xml.js";
import { splitMediaFromOutput } from "../src/media/parse.js";
import { buildFallbackNotice } from "../src/auto-reply/fallback-state.js";

if(process.argv[2]==="main"){
  for(const [input,expected] of [
    ["reports/Sample Folder/Sample Report.pdf",["reports/Sample Folder/Sample Report.pdf"]],
    ["media/First Album/one.png media/Second Album/two.png",["media/First Album/one.png","media/Second Album/two.png"]],
    ['"reports/Sample Folder/Sample Report.pdf"',["reports/Sample Folder/Sample Report.pdf"]],
    ["art/cover other/detail.png",["art/cover","other/detail.png"]],
    ["reports/Quarterly reports/summary.pdf",["reports/Quarterly reports/summary.pdf"]],
  ] as const){
    const r = splitMediaFromOutput("Ready\nMEDIA:"+input);
    console.log("MEDIA",input,"count",r.mediaUrls?.length,"paths match",JSON.stringify(expected)===JSON.stringify(r.mediaUrls),"caption clean",r.text==="Ready");
  }
  for(const error of ['HTTP 429: Google Interactions API error HTTP 429: {"error":{"message":"Monthly usage limit reached for private account"}}','429 {"error":{"message":"Quota exceeded"}}; Retry-After: 30 seconds']){
    for(const diagnostic of [true,false]){
      const notice=buildFallbackNotice({selectedProvider:"primary",selectedModel:"a",activeProvider:"secondary",activeModel:"b",attempts:[{provider:"primary",model:"a",error,reason:"rate_limit",status:429,...(diagnostic?{errorIsProviderDiagnostic:true as const}:{})}]});
      console.log("429","wrapped",error.startsWith("HTTP"),"diagnostic",diagnostic,"raw JSON",notice?.includes('{"error"'),"generic summary",notice?.includes("limit reached)"));
      assert(notice);
      if(diagnostic) assert(!notice.includes('{"error"'));
    }
  }
}
for(const prefix of ["cat <<-EOF","a <<< word","load < <(echo hi)","x << 2", "cat <<EOF"]){
  const filter=toolCallXmlTextFilter({},true);
  const text=prefix+"\n"+"- Check `value` again and keep the older rows.\n".repeat(73);
  const stream=createTextProjection([filter]);
  const start=performance.now();
  let delivered="";
  for(let i=0;i<text.length;i+=12){
    const item=stream.append(text.slice(i,i+12));
    delivered=item.delta===null?item.text:delivered+item.delta;
  }
  console.log(process.argv[2],prefix,"bytes",text.length,"ms",(performance.now()-start).toFixed(2),"identical",delivered===text);
  assert.equal(delivered,text);
  if(process.argv[2]==="candidate"){
    for(const suffix of ["<tool_call>{}</tool_call> done","<p<tool_call>{}</tool_call>", "<<<", " < <file>", "\n```xml\n<tool_call>{}</tool_call>\n```"]){
      const sample=prefix+" "+suffix;
      for(let i=0;i<=sample.length;i++){
        const projector=createTextProjection([filter]);
        let shown="";
        let previous="";
        for(const chunk of [sample.slice(0,i),sample.slice(i)]){
          previous+=chunk;
          const result=projector.append(chunk);
          shown=result.delta===null?result.text:shown+result.delta;
          assert.equal(shown,filter.transform(previous));
        }
      }
    }
  }
}
