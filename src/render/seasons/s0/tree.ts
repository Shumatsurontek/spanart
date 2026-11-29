import { assert } from "../../../errors";
import type { RunSignals, SignalNode } from "../../../signals";

export interface SignalTree {
  node: SignalNode;
  index: number;
  children: SignalTree[];
}

/** Rebuild the tree from the depth-encoded pre-order list. */
export function toTree(signals: RunSignals): SignalTree {
  const root: SignalTree = { node: signals.nodes[0]!, index: 0, children: [] };
  const path: SignalTree[] = [root];
  for (let i = 1; i < signals.nodes.length; i++) {
    const node = signals.nodes[i]!;
    const parent = path[node.depth - 1];
    assert(parent !== undefined, "validated signals form a pre-order tree");
    const tree: SignalTree = { node, index: i, children: [] };
    parent.children.push(tree);
    path.length = node.depth;
    path.push(tree);
  }
  return root;
}
