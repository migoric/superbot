import { expect, test } from "nsh/test";
import { fakeSuperdesk, desktop } from "./harness";

interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

function findByTestId(nodes: any[], id: string): any | null {
  for (const n of nodes) {
    if (n.testID === id) return n;
    const hit = findByTestId(n.children ?? [], id);
    if (hit) return hit;
  }
  return null;
}

/** 在按钮子树里找第一个可见的文本节点 frame（LayoutTreeNode 不带 text 字段，文本即 type === "text"） */
function findLabelBox(node: any): Box | null {
  for (const c of node.children ?? []) {
    if (c.type === "text" && c.frame?.width > 0 && c.frame?.height > 0) return c.frame as Box;
    const nested = findLabelBox(c);
    if (nested) return nested;
  }
  return null;
}

test("权限记忆筛选胶囊：四颗按钮等高对齐，且内部文字框中心与按钮中心重合（偏差 ≤2pt）", async () => {
  const { routes } = fakeSuperdesk();
  const app = await desktop(routes);
  await app.waitFor("id:nav-governance");
  await app.press("id:nav-governance");
  await app.press("id:gov-view-memory");
  await app.waitFor("id:memory-filter-all");

  const tree = app.layoutTree();
  const items = [
    { id: "memory-filter-all", label: "全部" },
    { id: "memory-filter-guardrail", label: "避坑规矩" },
    { id: "memory-filter-preference", label: "偏好" },
    { id: "memory-filter-fact", label: "事实" },
  ];
  let baseY: number | null = null;
  let baseH: number | null = null;
  for (const it of items) {
    const node = findByTestId(tree, it.id);
    expect(node).not.toBeNull();
    const b: Box = node.frame;
    if (baseY === null) {
      baseY = b.y;
      baseH = b.height;
    } else {
      expect(Math.abs(b.y - baseY)).toBeLessThanOrEqual(0.5);
      expect(Math.abs(b.height - baseH!)).toBeLessThanOrEqual(0.5);
    }
    const tb = findLabelBox(node);
    expect(tb).not.toBeNull();
    const btnCenter = b.y + b.height / 2;
    const textCenter = tb!.y + tb!.height / 2;
    expect(Math.abs(btnCenter - textCenter)).toBeLessThanOrEqual(2);
  }
});
