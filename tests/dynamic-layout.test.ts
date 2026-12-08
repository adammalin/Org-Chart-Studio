import test from "node:test";
import assert from "node:assert/strict";
import { strFromU8, unzipSync } from "fflate";
import { createBlankChart } from "../lib/chart-library";
import { buildChartExportScene } from "../lib/chart-export";
import { buildChartPptx } from "../lib/chart-export-pptx";
import { runElkLayout } from "../lib/org-chart";
import { reflowChartEdit } from "../lib/chart-reflow";
import { buildOrthogonalEdgeRoutes } from "../lib/edge-routing";
import { normalizeSupplements } from "../lib/chart-supplements";
import { sourcePresentationActive, unitPresentationKey } from "../lib/source-presentation";

function sizedChart() {
  const chart = createBlankChart("FAKE DEMO layout regression", "fake-layout-regression");
  const root = chart.nodes[0];
  chart.nodes = [
    { ...root, style: { width: 720, height: 420 } },
    ...["left", "right"].map((id, i) => ({
      ...structuredClone(root), id,
      position: { x: i * 400, y: 600 },
      style: { width: 500, height: 220 },
      data: { ...structuredClone(root.data), unit: { ...root.data.unit, id, name: `FAKE DEMO ${id}` } },
    })),
  ];
  chart.edges = chart.nodes.slice(1).map(n => ({ id: `edge-${n.id}`, source: root.id, target: n.id }));
  return chart;
}

test("layout reserves the actual custom card bounds rather than default-sized placeholders", async () => {
  const chart = sizedChart(), original = structuredClone(chart);
  const result = await runElkLayout(chart.nodes, chart.edges);
  const root = result.find(n => n.id === chart.nodes[0].id)!;
  const children = result.filter(n => n.id !== root.id);
  assert.ok(children.every(n => n.position.y >= root.position.y + 420 + 90));
  assert.ok(Math.abs(children[0].position.x - children[1].position.x) >= 500 + 50);
  assert.deepEqual(chart, original, "a layout calculation does not mutate its input");
});

function shapes(xml: string, prefix: string) {
  return [...xml.matchAll(/<p:sp>.*?<\/p:sp>/g)].map(m => m[0]).filter(s => s.includes(`name="${prefix}`));
}

test("PowerPoint exports keep horizontal and vertical reporting segments exactly orthogonal", async () => {
  for (const appearance of ["official", "annotated"] as const) {
    const scene = buildChartExportScene(sizedChart(), "internal", "2026-12-08T12:00:00Z", "auto", "individual", "vertical", appearance);
    const xml = strFromU8(unzipSync(await buildChartPptx(scene))["ppt/slides/slide1.xml"]);
    const connectors = shapes(xml, "Reporting connector");
    assert.ok(connectors.length > 0);
    for (const connector of connectors) {
      const extent = /<a:ext cx="(\d+)" cy="(\d+)"\/>/.exec(connector)!;
      assert.ok(extent && (Number(extent[1]) === 0 || Number(extent[2]) === 0), "an orthogonal line must have one zero-length axis");
    }
  }
});

test("PowerPoint retains the direction of a negative-slope captured source line", async () => {
  const scene = buildChartExportScene(sizedChart(), "internal", "2026-12-08T12:00:00Z");
  scene.sourcePresentation = { annotations: [], strokes: [
    { points: [{ x: 20, y: 120 }, { x: 180, y: 20 }], color: "595959", width: 1 },
  ] };
  const xml = strFromU8(unzipSync(await buildChartPptx(scene))["ppt/slides/slide1.xml"]);
  const [line] = shapes(xml, "Source connector");
  assert.ok(line);
  assert.match(line, /<a:xfrm[^>]*flipV="1"/, "normalizing line bounds must not reflect its slope");
});

function assertSpaced(chart: ReturnType<typeof sizedChart>) {
  for (let i = 0; i < chart.nodes.length; i++) for (const b of chart.nodes.slice(i + 1)) {
    const a = chart.nodes[i];
    const aw = Number(a.style?.width) || 248, ah = Number(a.style?.height) || 132;
    const bw = Number(b.style?.width) || 248, bh = Number(b.style?.height) || 132;
    assert.ok(a.position.x + aw <= b.position.x || b.position.x + bw <= a.position.x || a.position.y + ah <= b.position.y || b.position.y + bh <= a.position.y, `${a.id} and ${b.id} overlap`);
  }
}

test("adding a child reflows the affected siblings and saves compatible source-sized bounds", () => {
  const before = sizedChart(), original = structuredClone(before), next = structuredClone(before);
  const added = structuredClone(next.nodes[1]);
  added.id = added.data.unit.id = "added";
  added.style = undefined;
  added.position = { ...next.nodes[1].position };
  next.nodes.push(added);
  next.edges.push({ id: "edge-added", source: next.nodes[0].id, target: added.id });
  const result = reflowChartEdit(before, next);
  assertSpaced(result.chart);
  assert.deepEqual(result.chart.nodes.find(n => n.id === "added")!.style, {width:500,height:220});
  assert.deepEqual(result.chart.nodes[0].position, before.nodes[0].position);
  assert.deepEqual(result.chart.edges, next.edges);
  assert.deepEqual(before, original);
  assert.deepEqual(reflowChartEdit(result.chart, result.chart).chart, result.chart);
});

test("deleting a sibling closes its gap; reparenting only reflows touched branches", () => {
  const before = reflowChartEdit(createBlankChart("FAKE DEMO empty", "fake-layout-regression"), sizedChart()).chart;
  const next = structuredClone(before);
  next.nodes = next.nodes.filter(n => n.id !== "left");
  next.edges = next.edges.filter(e => e.target !== "left");
  const result = reflowChartEdit(before, next).chart;
  assertSpaced(result);
  assert.equal(result.nodes[1].position.x + 250, result.nodes[0].position.x + 360);
  const detached = structuredClone(result.nodes[1]);
  detached.id = detached.data.unit.id = "unrelated";
  detached.position = { x: 5000, y: 0 };
  before.nodes.push(detached);
  const moved = structuredClone(before);
  moved.edges = moved.edges.map(e => e.target === "right" ? {...e,source:"left"} : e);
  const after = reflowChartEdit(before, moved).chart;
  assertSpaced(after);
  assert.deepEqual(after.nodes.find(n=>n.id==="unrelated"), detached);
  assert.ok(after.nodes.find(n=>n.id==="right")!.position.y > after.nodes.find(n=>n.id==="left")!.position.y);
});

test("manual pins stay fixed and unavoidable pinned collisions are reported", () => {
  const before = sizedChart(), next = structuredClone(before);
  next.nodes[1].data.pinned = next.nodes[2].data.pinned = true;
  next.nodes[1].position = next.nodes[2].position = {x:300,y:700};
  next.nodes[0].style = {width:740,height:420};
  const result = reflowChartEdit(before, next);
  assert.deepEqual(result.chart.nodes[1].position, next.nodes[1].position);
  assert.deepEqual(result.chart.nodes[2].position, next.nodes[2].position);
  assert.ok(result.warnings.some(w=>w.includes("Pinned")));
});

test("text, source reviews, and deliberate dragging do not shuffle the tree", () => {
  const before = sizedChart(), next = structuredClone(before);
  next.nodes[1].data.unit.assignmentLabel = "FAKE DEMO revised assignment";
  next.nodes[1].data.unit.sourceCertainty = "confirmed";
  next.nodes[1].data.pinned = true;
  next.nodes[1].position.x += 25;
  assert.deepEqual(reflowChartEdit(before,next).chart,next);
});

test("stacked source siblings stay a column when a new card is added", () => {
  const before = sizedChart();
  before.nodes[1].position = {x:20,y:600};
  before.nodes[2].position = {x:20,y:900};
  const next = structuredClone(before), added = structuredClone(next.nodes[1]);
  added.id = added.data.unit.id = "added";
  next.nodes.push(added);
  next.edges.push({id:"edge-added",source:next.nodes[0].id,target:added.id});
  const after = reflowChartEdit(before,next).chart;
  assertSpaced(after);
  assert.equal(new Set(after.nodes.slice(1).map(n=>n.position.x)).size,1);
});

test("deleting a captured source card retains evidence but disables ghost source wires", () => {
  const before = sizedChart();
  before.sourceLayout = {referenceUrl:"https://example.invalid/fake",sourceLocator:"FAKE DEMO",capturedAt:"2026-12-08T12:00:00Z",width:2000,height:1400,cardFills:Object.fromEntries(before.nodes.map(n=>[n.id,"FFFFFF"])),presentation:{cards:Object.fromEntries(before.nodes.map(n=>[n.id,{bounds:{...n.position,width:Number(n.style?.width),height:Number(n.style?.height)},contentKey:unitPresentationKey(n.data.unit),card:{fill:"FFFFFF",border:"595959",borderWidth:1,lines:[]}}])),panels:{},relationships:before.edges.map(e=>({id:e.id,source:e.source,target:e.target,type:"primary supervisory"})),strokes:[{color:"595959",width:1,points:[{x:0,y:0},{x:20,y:0}]}],annotations:[]}};
  const original = structuredClone(before), next = structuredClone(before);
  next.nodes = next.nodes.filter(n=>n.id!=="left"); next.edges=next.edges.filter(e=>e.target!=="left");
  const after=reflowChartEdit(before,next).chart;
  assert.doesNotThrow(()=>normalizeSupplements(after));
  assert.equal(sourcePresentationActive(after),false);
  assert.deepEqual(after.sourceLayout!.presentation!.strokes,before.sourceLayout.presentation!.strokes);
  assert.equal(after.sourceLayout!.presentation!.cards.left,undefined);
  assert.deepEqual(before,original);
});

test("a newly blocking card invalidates a captured route without discarding its evidence", () => {
  const nodes=[{id:"parent",x:0,y:0,width:100,height:80},{id:"child",x:0,y:400,width:100,height:80}];
  const points=[{x:50,y:80},{x:50,y:400}];
  const edges=[{id:"link",source:"parent",target:"child",data:{sourceRoute:{sourceBounds:nodes[0],targetBounds:nodes[1],points}}}];
  const routes=buildOrthogonalEdgeRoutes([...nodes,{id:"new-obstacle",x:10,y:180,width:100,height:100}],edges);
  assert.notDeepEqual(routes.get("link")!.points,points);
  assert.deepEqual(edges[0].data.sourceRoute.points,points);
});

test("automatic spacing avoids retained support panels and manual connector corners", () => {
  const before = sizedChart(), next = structuredClone(before);
  const added = structuredClone(next.nodes[1]);
  added.id = added.data.unit.id = "added";
  next.nodes.push(added);
  next.edges.push({id:"edge-added",source:next.nodes[0].id,target:added.id});
  next.supportPanels = [{id:"fake-panel",title:"FAKE DEMO support",anchorUnitId:next.nodes[0].id,kind:"matrix_support",placement:"right",publicationVisibility:"internal",source:"FAKE DEMO",sourceLocator:"",sourceCertainty:"confirmed",reviewNote:"",entries:[],geometry:{x:-165,y:496,width:500,height:220}}];
  next.edges[0].data = {manualRoute:{version:1,points:[{x:630,y:480},{x:630,y:750}],targetPortOffset:0}};
  const result = reflowChartEdit(before,next);
  assertSpaced(result.chart);
  const panel = next.supportPanels[0].geometry!;
  for (const node of result.chart.nodes.slice(1)) {
    assert.ok(node.position.x >= panel.x+panel.width || node.position.x+500 <= panel.x || node.position.y >= panel.y+panel.height || node.position.y+220 <= panel.y);
  }
  assert.deepEqual(result.chart.supportPanels,next.supportPanels);
  assert.deepEqual(result.chart.edges[0].data,next.edges[0].data,"manual corners remain explicit user choices");
  assert.deepEqual(result.warnings,[]);
});

test("source geometry suppression survives normalization and an explicit new capture is respected", () => {
  const before = sizedChart();
  before.sourceLayout = {referenceUrl:"https://example.invalid/fake",sourceLocator:"FAKE DEMO",capturedAt:"2026-12-08T12:00:00Z",width:2000,height:1400,presentation:{cards:{},panels:{},relationships:[],strokes:[],annotations:[]}};
  const next = structuredClone(before);
  next.nodes[0].style = {width:740,height:420};
  const result = reflowChartEdit(before,next).chart;
  assert.equal(normalizeSupplements(result).sourceLayout!.presentation!.wireLayerDisabled,true);
  const explicit = structuredClone(next);
  explicit.sourceLayout!.capturedAt = "2026-12-08T13:00:00Z";
  assert.deepEqual(reflowChartEdit(before,explicit).chart,explicit);
});


test("replacing a blank draft with a new source capture keeps the captured wire layer active", () => {
  const before = createBlankChart("FAKE DEMO source import", "fake-source-import");
  const captured = sizedChart();
  captured.sourceLayout = {referenceUrl:"https://example.invalid/fake",sourceLocator:"FAKE DEMO",capturedAt:"2026-12-08T12:00:00Z",width:2000,height:1400,presentation:{cards:Object.fromEntries(captured.nodes.map(n=>[n.id,{bounds:{...n.position,width:Number(n.style?.width),height:Number(n.style?.height)},contentKey:unitPresentationKey(n.data.unit),card:{fill:"FFFFFF",border:"595959",borderWidth:1,lines:[]}}])),panels:{},relationships:captured.edges.map(e=>({id:e.id,source:e.source,target:e.target,type:"primary supervisory"})),strokes:[{points:[{x:10,y:20},{x:100,y:20}],color:"595959",width:1}],annotations:[]}};
  const after = reflowChartEdit(before,captured).chart;
  assert.deepEqual(after,captured);
  assert.equal(sourcePresentationActive(after),true);
});
