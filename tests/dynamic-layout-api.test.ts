/* eslint-disable @typescript-eslint/no-explicit-any -- Synthetic integration receipts. */
import { testDatabase } from "./helpers/test-db";
import assert from "node:assert/strict";
import test from "node:test";
import type { ChartDocument } from "../lib/chart-library";
const charts = await import("../app/api/charts/route"), edits = await import("../app/api/edit-history/route"), proposals = await import("../app/api/ai-proposals/route");
async function post(route: {POST:(r:Request)=>Promise<Response>}, body: unknown) {
  const r=await route.POST(new Request("http://localhost/api/test",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body)}));
  const data=await r.json() as any;
  assert.ok(r.ok,JSON.stringify(data));
  return data;
}
function add(chart:ChartDocument,id:string) {
  const node=structuredClone(chart.nodes[0]);node.id=node.data.unit.id=id;node.data.pinned=false;node.position={...chart.nodes[0].position};
  node.data.unit.name=node.data.unit.shortName=`FAKE DEMO ${id}`;
  chart.nodes.push(node);chart.edges.push({id:`edge-${id}`,source:chart.nodes[0].id,target:id});return chart;
}
async function replay(id:string,action:"undo"|"redo") {
  const status=await edits.GET(new Request(`http://localhost/api/edit-history?chartId=${id}`)).then(r=>r.json()) as any;
  return post(edits,{action,chartId:id,operationId:status[action].id,expectedRevision:status.revision,expectedVersion:status.expectedVersion,expectedUpdatedAt:status.expectedUpdatedAt,requestId:`history-request-${crypto.randomUUID()}`});
}
test("a structural edit and its reflow save atomically and undo/redo as one operation",async()=>{
  const db=testDatabase();
  try {
    const {chart:blank}=await post(charts,{action:"create",name:"FAKE DEMO atomic layout"});
    const {chart:before}=await post(charts,{action:"save",chart:add(structuredClone(blank),"first")});
    const operationsBefore=db.sql.prepare('SELECT count(*) n FROM chart_edit_operations WHERE reversible=1').get() as {n:number};
    const saved=await post(charts,{action:"save",chart:add(structuredClone(before),"second"),label:"FAKE DEMO add and reflow"});
    assert.ok(saved.layout.movedCards>0);
    assert.notDeepEqual(saved.chart.nodes[1].position,before.nodes[1].position);
    const operationsAfter=db.sql.prepare('SELECT count(*) n FROM chart_edit_operations WHERE reversible=1').get() as {n:number};
    assert.equal(operationsAfter.n,operationsBefore.n+1);
    const undone=await replay(before.id,"undo");
    assert.deepEqual(undone.chart.nodes,before.nodes);assert.deepEqual(undone.chart.edges,before.edges);
    const redone=await replay(before.id,"redo");
    assert.deepEqual(redone.chart.nodes,saved.chart.nodes);assert.deepEqual(redone.chart.edges,saved.chart.edges);
  } finally {db.sql.close();}
});
test("AI review previews the same layout that Apply will save",async()=>{
  const db=testDatabase();
  try {
    const {chart:blank}=await post(charts,{action:"create",name:"FAKE DEMO reviewed layout"});
    const {chart:before}=await post(charts,{action:"save",chart:add(structuredClone(blank),"first")});
    const {proposal}=await post(proposals,{action:"stage",chart:add(structuredClone(before),"second"),changeSummary:"FAKE DEMO add a second group"});
    assert.ok(proposal.changes.some((c:any)=>c.category==="layout"));
    const {chart:applied}=await post(proposals,{action:"accept",proposalId:proposal.id});
    assert.deepEqual(applied.nodes,proposal.proposed.nodes);assert.deepEqual(applied.edges,proposal.proposed.edges);
  } finally {db.sql.close();}
});

test("AI proposals retain layout constraints for agent and visible review",async()=>{
  const db=testDatabase();
  try {
    const {chart:blank}=await post(charts,{action:"create",name:"FAKE DEMO pinned review"});
    const {chart:before}=await post(charts,{action:"save",chart:add(structuredClone(blank),"first")});
    const next=add(structuredClone(before),"second");
    next.nodes[1].data.pinned=next.nodes[2].data.pinned=true;
    next.nodes[2].position={...next.nodes[1].position};
    const {proposal}=await post(proposals,{action:"stage",chart:next,changeSummary:"FAKE DEMO preserve pins"});
    assert.ok(proposal.layoutWarnings.some((w:string)=>w.includes("Pinned")));
    assert.deepEqual(proposal.proposed.nodes[1].position,next.nodes[1].position);
    assert.deepEqual(proposal.proposed.nodes[2].position,next.nodes[2].position);
    const {getPendingProposal}=await import("../lib/pending-proposal-store");
    assert.deepEqual((await getPendingProposal(db.db,proposal.id))?.layoutWarnings,proposal.layoutWarnings);
  } finally {db.sql.close();}
});

test("malformed saves are rejected before geometry or database lookup",async()=>{
  const db=testDatabase();
  try {
    const response=await charts.POST(new Request("http://localhost/api/charts",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({action:"save",chart:{nodes:[],edges:[]}})}));
    assert.equal(response.status,422);
    assert.match((await response.json() as {error:string}).error,/malformed/);
  } finally {db.sql.close();}
});
