import type { ChartDocument } from "./chart-library";
import { descendantIds, isPrimaryRelationship, orgNodeDimensions, type OrgFlowNode } from "./org-chart";
import { manualEdgeRouteForEdge } from "./edge-routing";

const GAP = 48, LEVEL_GAP = 76;
type Rect = { x: number; y: number; width: number; height: number };
const rect = (n: OrgFlowNode): Rect => ({ ...n.position, ...orgNodeDimensions(n) });
const overlaps = (a: Rect, b: Rect) => a.x < b.x + b.width + 12 && b.x < a.x + a.width + 12 && a.y < b.y + b.height + 12 && b.y < a.y + a.height + 12;
const parents = (chart: ChartDocument) => new Map(chart.edges.filter(isPrimaryRelationship).map(e => [e.target, e.source]));

/** Remove only references to records actually deleted by this edit, not unknown input. */
export function prepareChartGeometry(before: ChartDocument, after: ChartDocument): ChartDocument {
  // A new capture replaces the old source geometry as a reviewed whole. In
  // particular, replacing a blank draft root must not disable its new wires.
  if (after.sourceLayout?.presentation && after.sourceLayout.capturedAt !== before.sourceLayout?.capturedAt) return after;
  const previous = new Set(before.nodes.map(n => n.id)), remaining = new Set(after.nodes.map(n => n.id));
  const removed = new Set([...previous].filter(id => !remaining.has(id)));
  const edgeIds = new Set(after.edges.map(e => e.id));
  const removedEdges = new Set(before.edges.filter(e => !edgeIds.has(e.id)).map(e => e.id));
  if ((!removed.size && !removedEdges.size) || !after.sourceLayout) return after;
  const source = after.sourceLayout.presentation;
  const keep = <T,>(entries: Record<string, T>) => Object.fromEntries(Object.entries(entries).filter(([id]) => !removed.has(id)));
  return { ...after, sourceLayout: {
    ...after.sourceLayout,
    ...(after.sourceLayout.cardFills ? { cardFills: keep(after.sourceLayout.cardFills) } : {}),
    ...(source ? { presentation: {
      ...source, wireLayerDisabled: true, cards: keep(source.cards),
      relationships: source.relationships.filter(e => !removedEdges.has(e.id) && !removed.has(e.source) && !removed.has(e.target)),
    } } : {}),
  } };
}

/** A completed structural edit and its deterministic local reflow form one saved operation. */
export function reflowChartEdit(before: ChartDocument, input: ChartDocument) {
  let chart = prepareChartGeometry(before, input);
  const oldNodes = new Map(before.nodes.map(n => [n.id, n])), oldParents = parents(before), newParents = parents(chart);
  const byId = new Map(chart.nodes.map(n => [n.id, n]));
  const roots = new Set<string>(), affected = new Set<string>(), warnings = new Set<string>();
  function affect(id: string | undefined) {
    const seen = new Set<string>();
    while (id && !byId.has(id) && !seen.has(id)) { seen.add(id); id = oldParents.get(id); }
    if (id && byId.has(id)) roots.add(id);
  }
  for (const node of before.nodes) {
    if (!byId.has(node.id)) affect(oldParents.get(node.id));
  }
  for (const node of chart.nodes) {
    const old = oldNodes.get(node.id);
    if (!old || oldParents.get(node.id) !== newParents.get(node.id)) {
      affect(oldParents.get(node.id));
      affect(newParents.get(node.id) ?? node.id);
    } else if (JSON.stringify(orgNodeDimensions(old)) !== JSON.stringify(orgNodeDimensions(node))) {
      affect(newParents.get(node.id) ?? node.id);
    }
  }
  // Opening a library, checking a source, changing text or dragging/pinning a card
  // does not run a tree layout. The router still recomputes from the live bounds.
  if (!roots.size) return { chart, movedNodeIds: [] as string[], warnings: [] as string[] };
  // An explicitly supplied new source arrangement has its own reviewed geometry.
  if (input.sourceLayout?.presentation && input.sourceLayout.capturedAt !== before.sourceLayout?.capturedAt) {
    return { chart, movedNodeIds: [] as string[], warnings: [] as string[] };
  }
  for (const root of [...roots]) {
    let parent = newParents.get(root);
    const seen = new Set<string>();
    while (parent && !seen.has(parent)) {
      if (roots.has(parent)) { roots.delete(root); break; }
      seen.add(parent); parent = newParents.get(parent);
    }
  }
  const children = new Map<string, string[]>();
  for (const node of chart.nodes) {
    const parent = newParents.get(node.id);
    if (parent && byId.has(parent)) children.set(parent, [...(children.get(parent) ?? []), node.id]);
  }
  const stacked = new Set<string>();
  for (const [parent, ids] of children) {
    const oldChildren = before.nodes.filter(n => oldParents.get(n.id) === parent);
    if (oldChildren.length > 1 && Math.max(...oldChildren.map(n => n.position.x)) - Math.min(...oldChildren.map(n => n.position.x)) < 12 &&
        Math.max(...oldChildren.map(n => n.position.y)) - Math.min(...oldChildren.map(n => n.position.y)) > 40) stacked.add(parent);
    ids.sort((a, b) => {
      const x = oldNodes.get(a), y = oldNodes.get(b);
      if (!x || !y) return x ? -1 : y ? 1 : 0;
      return stacked.has(parent) ? x.position.y - y.position.y : x.position.x - y.position.x;
    });
  }
  // New cards adopt the local source-sized sibling bounds, rather than a tiny
  // default card inside a large imported source chart.
  for (const n of chart.nodes) if (!oldNodes.has(n.id) && !n.style?.width && !n.style?.height) {
    const sibling = (children.get(newParents.get(n.id) ?? "") ?? []).map(id => oldNodes.get(id)).find(Boolean) ?? oldNodes.get(newParents.get(n.id) ?? "");
    if (sibling?.style?.width || sibling?.style?.height) byId.set(n.id, { ...n, style: { ...n.style, ...orgNodeDimensions(sibling) } });
  }
  const sizes = new Map<string, {width:number;height:number}>(), visiting = new Set<string>();
  function measure(id: string): {width:number;height:number} {
    if (sizes.has(id)) return sizes.get(id)!;
    const own = orgNodeDimensions(byId.get(id)!);
    if (visiting.has(id)) return own;
    visiting.add(id);
    const kids = (children.get(id) ?? []).map(measure);
    const result = !kids.length ? own : stacked.has(id)
      ? { width: Math.max(own.width, ...kids.map(k => k.width)), height: own.height + LEVEL_GAP + kids.reduce((sum, k) => sum + k.height, 0) + GAP * (kids.length - 1) }
      : { width: Math.max(own.width, kids.reduce((sum, k) => sum + k.width, 0) + GAP * (kids.length - 1)), height: own.height + LEVEL_GAP + Math.max(...kids.map(k => k.height)) };
    visiting.delete(id); sizes.set(id, result); return result;
  }
  function place(id: string, x: number, y: number) {
    if (affected.has(id)) return;
    affected.add(id);
    let node = byId.get(id)!;
    if (!node.data.pinned && !roots.has(id)) node = { ...node, position: { x, y } };
    byId.set(id, node);
    const own = orgNodeDimensions(node), ids = children.get(id) ?? [];
    if (stacked.has(id)) {
      const oldChild = before.nodes.find(n => oldParents.get(n.id) === id), oldParent = oldNodes.get(id);
      const inset = oldChild && oldParent ? oldChild.position.x - oldParent.position.x : 24;
      let top = node.position.y + own.height + LEVEL_GAP;
      for (const child of ids) { place(child, node.position.x + inset, top); top += measure(child).height + GAP; }
    } else {
      const total = ids.reduce((sum, child) => sum + measure(child).width, 0) + GAP * Math.max(0, ids.length - 1);
      let left = node.position.x + own.width / 2 - total / 2;
      for (const child of ids) {
        const bounds = measure(child), size = orgNodeDimensions(byId.get(child)!);
        place(child, left + (bounds.width - size.width) / 2, node.position.y + own.height + LEVEL_GAP);
        left += bounds.width + GAP;
      }
    }
  }
  for (const id of roots) { measure(id); const n = byId.get(id)!; place(id, n.position.x, n.position.y); }
  const fixed = (id: string) => roots.has(id) || byId.get(id)!.data.pinned;
  const ids = [...byId.keys()];
  const obstacles: {bounds:Rect;endpoints?:Set<string>}[] = (chart.supportPanels ?? []).flatMap(p => p.geometry ? [{bounds:p.geometry}] : []);
  for (const edge of chart.edges) {
    const route = manualEdgeRouteForEdge(edge);
    if (!route) continue;
    for (let i=1;i<route.points.length;i++) {
      const a=route.points[i-1],b=route.points[i];
      obstacles.push({bounds:{x:Math.min(a.x,b.x),y:Math.min(a.y,b.y),width:Math.max(1,Math.abs(a.x-b.x)),height:Math.max(1,Math.abs(a.y-b.y))},endpoints:new Set([edge.source,edge.target])});
    }
  }
  function shiftBranch(moveId:string,dx:number) {
    for (const id of descendantIds(moveId, chart.edges)) {
      const n = byId.get(id);
      if (!n || fixed(id)) continue;
      byId.set(id, { ...n, position: { x: n.position.x + dx, y: n.position.y } }); affected.add(id);
    }
  }
  let checks = 0;
  // Resolve only collisions touched by this edit. Nearby branches may move as
  // units, but pinned cards and the affected parent anchors remain stationary.
  for (let pass = 0; pass < 8; pass++) {
    let moved = false;
    collisionPairs: for (let a = 0; a < ids.length; a++) for (let b = a + 1; b < ids.length; b++) {
      if (++checks > 200_000) { warnings.add("Automatic spacing reached its work limit; inspect the affected area."); break collisionPairs; }
      const aid = ids[a], bid = ids[b];
      if ((!affected.has(aid) && !affected.has(bid)) || !overlaps(rect(byId.get(aid)!), rect(byId.get(bid)!))) continue;
      const oldA = oldNodes.get(aid), oldB = oldNodes.get(bid);
      if (oldA && oldB && overlaps(rect(oldA), rect(oldB)) && fixed(aid) && fixed(bid) &&
          JSON.stringify(rect(oldA)) === JSON.stringify(rect(byId.get(aid)!)) &&
          JSON.stringify(rect(oldB)) === JSON.stringify(rect(byId.get(bid)!))) continue;
      const candidates = [bid, aid].filter(id => !fixed(id) && !descendantIds(id, chart.edges).has(id === aid ? bid : aid));
      const moveId = candidates[0];
      if (!moveId) { warnings.add("Pinned cards or parent anchors overlap; their positions were preserved for review."); continue; }
      const obstacle = byId.get(moveId === aid ? bid : aid)!, moveNode = byId.get(moveId)!;
      const dx = obstacle.position.x + orgNodeDimensions(obstacle).width + GAP - moveNode.position.x;
      shiftBranch(moveId,dx);
      moved = true;
    }
    for (const id of affected) for (const obstacle of obstacles) {
      if (obstacle.endpoints?.has(id) || !overlaps(rect(byId.get(id)!),obstacle.bounds)) continue;
      if (fixed(id)) { warnings.add("A pinned card or parent overlaps a support panel or pinned connector; inspect the affected area."); continue; }
      shiftBranch(id,obstacle.bounds.x+obstacle.bounds.width+GAP-byId.get(id)!.position.x);
      moved=true;
    }
    if (!moved || checks > 200_000) break;
  }
  // A bounded solver must report unresolved constraints, including collisions
  // introduced by its final pass, rather than silently claim alignment.
  if (checks <= 200_000) {
    remainingPairs: for (let a = 0; a < ids.length; a++) for (let b = a + 1; b < ids.length; b++) {
      if (++checks > 200_000) { warnings.add("Automatic spacing reached its work limit; inspect the affected area."); break remainingPairs; }
      const aid = ids[a], bid = ids[b];
      if ((!affected.has(aid) && !affected.has(bid)) || !overlaps(rect(byId.get(aid)!), rect(byId.get(bid)!))) continue;
      const oldA = oldNodes.get(aid), oldB = oldNodes.get(bid);
      if (oldA && oldB && fixed(aid) && fixed(bid) && overlaps(rect(oldA), rect(oldB)) &&
          JSON.stringify(rect(oldA)) === JSON.stringify(rect(byId.get(aid)!)) &&
          JSON.stringify(rect(oldB)) === JSON.stringify(rect(byId.get(bid)!))) continue;
      warnings.add("Some card spacing still needs review; fixed positions were preserved.");
    }
    for (const id of affected) for (const obstacle of obstacles) {
      if (!obstacle.endpoints?.has(id) && overlaps(rect(byId.get(id)!), obstacle.bounds)) {
        warnings.add("A support panel or pinned connector still needs spacing review.");
      }
    }
  }
  const nodes = chart.nodes.map(n => byId.get(n.id)!);
  const movedNodeIds = nodes.filter(n => n.position.x !== input.nodes.find(old => old.id === n.id)!.position.x || n.position.y !== input.nodes.find(old => old.id === n.id)!.position.y).map(n => n.id);
  chart = { ...chart, nodes };
  if (chart.sourceLayout?.presentation) chart = { ...chart, sourceLayout: { ...chart.sourceLayout, presentation: { ...chart.sourceLayout.presentation, wireLayerDisabled: true } } };
  return { chart, movedNodeIds, warnings: [...warnings] };
}
