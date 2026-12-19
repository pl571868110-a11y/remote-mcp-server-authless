const assert=require("node:assert/strict"),fs=require('fs');
// Run from the repository root with Node 24. Uses only synthetic secrets and in-memory responses.
const { stripTypeScriptTypes } = require("node:module");
const built = stripTypeScriptTypes(fs.readFileSync("src/shopify-pl.ts","utf8"), {mode:"transform"});
const block=built.slice(built.indexOf("let plRefresh"),built.indexOf("const shopifyMcpHandler"));
const env={SHOPIFY_PL_SHOP:'zu8cir-wk.myshopify.com',SHOPIFY_PL_ADMIN_TOKEN:"old",SHOPIFY_PL_CLIENT_ID:"test",SHOPIFY_PL_CLIENT_SECRET:"fixture"};
function mock(statuses=[],envOverride={},ttl=86400,tokenStatus=200) {
 const calls=[],tools=new Map();
 const stub=new Proxy(()=>{}, {get(){return stub},apply(){return stub}});
 const server=class {registerTool(n,c,fn){tools.set(n,fn)}};
 const fetch=async (url,options)=>{
   assert.equal(new URL(url).hostname,env.SHOPIFY_PL_SHOP);assert.equal(options.redirect,'manual');
   if(url.endsWith('access_token')){calls.push('oauth');assert.equal(options.body.get('grant_type'),'client_credentials');return Response.json({access_token:'token'+calls.length,expires_in:ttl,private:'do-not-print'},{status:tokenStatus})}
   const b=JSON.parse(options.body);calls.push({v:b.variables,token:options.headers['X-Shopify-Access-Token']});
   const status=statuses.shift()||200;return Response.json({private:'do-not-print',data:{shop:{name:'shop'},shopifyPaymentsAccount:{balanceTransactions:{nodes:[{id:1}]}},orders:{nodes:[]}}},{status});
 };
 const fn=new Function("fetch","currentEnv","McpServer","z","jsonText","normalizedShopDomain","let cachedAccessToken=null;"+block+";createShopifyServer(); return shopifyGraphql");
 const read=fn(fetch,{...env,...envOverride},server,stub,x=>x,x=>x);
 return {read,calls,tools,identity:()=>tools.get("shopify_pl_store_identity")()};
}
(async()=>{
let z=mock();assert.equal(z.tools.size,4);
assert.equal((await z.identity()).payments,"verified");assert.deepEqual(z.calls.map(c=>c.token||c),["oauth","token1","token1"]);
await z.tools.get("shopify_pl_payments_ledger")({payout_id:"163190309211"});assert.equal(z.calls.at(-1).v.filter,'payments_transfer_id:163190309211');
z=mock([401,200]);await z.read("query Read {shop{name}}");assert.deepEqual(z.calls.map(c=>c.token||c),["oauth","token1","oauth","token3"]);
z=mock([401,401]);assert.equal((await z.identity()).error,"Shopify PL Admin HTTP 401");assert.equal(z.calls.length,4);
z=mock([302]);assert.equal((await z.identity()).error,'Shopify PL Admin HTTP 302');assert.equal(z.calls.length,2);
z=mock([403]);assert.equal((await z.identity()).error,"Shopify PL Admin HTTP 403");assert.equal(z.calls.length,2);
z=mock([],{},10);await z.identity();assert.equal(z.calls.filter(c=>c==="oauth").length,2);
z=mock();await Promise.all(Array.from({length:10},()=>z.identity()));assert.equal(z.calls.filter(c=>c==="oauth").length,1);
z=mock([],{},600,401);assert.equal((await z.identity()).error,"Shopify PL token exchange HTTP 401");
z=mock([],{SHOPIFY_PL_SHOP:"other.myshopify.com"});assert.match((await z.identity()).error,/Unexpected/);assert.equal(z.calls.length,0);
z=mock([],{SHOPIFY_PL_CLIENT_ID:undefined});await z.identity();assert.equal(z.calls[0].token,"old");
z=mock();await assert.rejects(z.read("mutation Test{something}"),/Read-only/);assert.equal(z.calls.length,0);
console.log("PASS auth renewal, TTL, bounded 401, 403, concurrency, diagnostics, store pinning, read only, pagination filter and ledger");
})().catch(err=>{console.error(err);process.exitCode=1})
