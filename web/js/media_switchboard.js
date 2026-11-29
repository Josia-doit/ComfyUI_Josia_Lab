/*
 * Josia媒体枢纽（接线板）—— 前端动态端口
 *
 * 输入单口「媒体总线」接 Josia媒体中枢；一个「端口常驻」开关（默认开）：
 *   关：只生成有效媒体位（有 path 且未禁用）的端口
 *   开：按上游配置路数生成端口（空位也占端口）
 * 端口名恒按配置位序号命名（IMAGE_1..cfg），关闭常驻只跳过无效位、不重编号，
 * 因此连线在开关切换、工作流重载后仍指向同一端口。顺序恒为 图片→视频→音频。
 *
 * 上游路数/媒体是 JS 状态，没有事件推送，用 onDrawBackground 每帧轻探签名，
 * 变化才重建端口（复用 bbox 节点已验证的逐帧轻探模式）。
 */
import { app } from "../../../scripts/app.js";

const NODE_NAME = "JosiaMediaSwitchboard";
const GROUPS = ["images", "videos", "audios"];
const MAX = { images: 24, videos: 6, audios: 6 };
const TYPE = { images: "IMAGE", videos: "VIDEO", audios: "AUDIO" };
const CN = { images: "图片", videos: "视频", audios: "音频" };
// 端口名统一英文，与后端 RETURN_NAMES 一致：刷新后静态端口与动态端口不割裂
const PORT_LABEL = { images: "IMAGE", videos: "VIDEO", audios: "AUDIO" };

function findWidget(node, name) {
  return (node.widgets || []).find((w) => w && w.name === name);
}

// 从输入口连线找上游媒体中枢节点
function upstreamHub(node) {
  try {
    const input = (node.inputs || []).find((i) => i && i.name === "媒体总线");
    if (!input || input.link == null) return null;
    const link = app.graph.links[input.link];
    if (!link) return null;
    const up = app.graph.getNodeById(link.origin_id);
    if (!up || up.comfyClass !== "JosiaMediaHub") return null;
    return up;
  } catch (e) { return null; }
}

// 读上游状态 → {配置数, 有效位掩码}。
// 端口名始终按「配置位序号」命名（IMAGE_1..cfg），关闭常驻时只是跳过无效位，
// 不重新编号。这样同一个端口在开/关两种模式下名字恒定，连线才能跨切换保留。
function readUpstream(up) {
  const cfg = { images: 0, videos: 0, audios: 0 };
  const mask = { images: [], videos: [], audios: [] };
  if (!up) return { cfg, mask };
  const wName = { images: "图片路数", videos: "视频路数", audios: "音频路数" };
  GROUPS.forEach((g) => {
    const w = findWidget(up, wName[g]);
    const v = w ? parseInt(w.value, 10) : 0;
    cfg[g] = Math.min(MAX[g], Math.max(0, isNaN(v) ? 0 : v));
  });
  const wd = findWidget(up, "media_data");
  let data = {};
  try { data = JSON.parse(wd && wd.value ? wd.value : "{}") || {}; } catch (e) {}
  GROUPS.forEach((g) => {
    const arr = Array.isArray(data[g]) ? data[g] : [];
    for (let i = 0; i < cfg[g]; i++) {
      const it = arr[i];
      mask[g].push(!!(it && typeof it === "object" && it.path && !it.disabled));
    }
  });
  return { cfg, mask };
}

function desiredPorts(up, full) {
  const { cfg, mask } = readUpstream(up);
  const ports = [];
  GROUPS.forEach((g) => {
    for (let i = 0; i < cfg[g]; i++) {
      if (full || mask[g][i]) {
        ports.push({ name: PORT_LABEL[g] + "_" + (i + 1), type: TYPE[g] });
      }
    }
  });
  return ports;
}

function portsSignature(ports) {
  return ports.map((p) => p.name + ":" + p.type).join("|");
}

app.registerExtension({
  name: "Josia.MediaSwitchboard",
  async nodeCreated(node) {
    if (node.comfyClass !== NODE_NAME) return;
    // sig 初值用不可能值，确保首次必定执行一次 applyPorts 清空静态默认端口。
    // forceFit：首次创建/载入工作流时把静态 36 端口留下的虚高尺寸压到最小。
    const st = node._jmehSwitch = {
      sig: "__INIT__", lastUp: null, lastFull: null,
      forceFit: true, lastPorts: -1, userSized: false, apply: null,
    };

    const getFull = () => {
      const w = findWidget(node, "端口常驻");
      // 与后端默认一致：默认开启；只有明确 false 才当关闭
      return w ? !(w.value === false || w.value === "false") : true;
    };

    // 载入时的最小尺寸：后端静态声明了 36 个输出，ComfyUI 的 setInitialSize
    // 会把节点撑得极高；清空端口后必须同步收缩。端口变多则按需增高；用户手动
    // 拉高的尺寸保留，不擅自往下压。
    function fitSize(force) {
      let needH;
      try { needH = node.computeSize()[1]; } catch (e) { return; }
      if (!isFinite(needH)) return;
      const curH = node.size[1] || 0;
      // 未手动拉过时双向贴合端口数；手动拉过后保留用户高度，但端口变多仍增高。
      if (force || curH < needH || (!st.userSized && curH > needH)) {
        node.setSize([Math.max(node.size[0] || 0, 160), needH]);
        node.setDirtyCanvas(true, true);
      }
    }

    const origResize = node.onResize;
    node.onResize = function () {
      const r = origResize ? origResize.apply(this, arguments) : undefined;
      try {
        // 只有画布拖拽触发的 setSize 才算用户主动改尺寸；代码内的自适应
        // setSize（以及 ComfyUI 载入时的 setSize）不应把节点锁成手动模式。
        if (app.canvas && app.canvas.resizing_node === node) st.userSized = true;
      } catch (e) {}
      return r;
    };

    // LiteGraph 的 removeOutput 内部会 disconnectOutput 摘掉该端口的全部连线，
    // 所以「先全删再全建」必然断线。这里分两条路径：
    //  1) 目标端口只是当前端口的前缀/追加（最常见：开关切换只增减尾部无效位）
    //     → 只在尾部增删，前面端口对象与连线原封不动；
    //  2) 端口顺序真的变了 → 先按端口名快照连线，重建后把线接回同名端口的新 slot。
    function syncOutputs(want) {
      const cur = node.outputs || [];
      const sameSlot = (a, b) => a && b && a.name === b.name && String(a.type) === String(b.type);
      let prefix = true;
      const common = Math.min(cur.length, want.length);
      for (let i = 0; i < common; i++) {
        if (!sameSlot(cur[i], want[i])) { prefix = false; break; }
      }
      if (prefix) {
        for (let i = cur.length - 1; i >= want.length; i--) node.removeOutput(i);
        for (let i = cur.length; i < want.length; i++) node.addOutput(want[i].name, want[i].type);
        return;
      }

      // 顺序变化：按端口名快照连线（保留原 link id / 目标端点 / 类型）
      const saved = [];
      cur.forEach((o) => {
        (o.links || []).slice().forEach((id) => {
          const link = app.graph.links.get(id);
          if (!link) return;
          saved.push({ id: link.id, name: o.name, type: link.type,
                       targetId: link.target_id, targetSlot: link.target_slot });
        });
      });
      for (let i = cur.length - 1; i >= 0; i--) node.removeOutput(i);
      want.forEach((p) => node.addOutput(p.name, p.type));

      if (!saved.length) return;
      const L = window.LLink || (window.LiteGraph && LiteGraph.LLink);
      if (!L) return;
      const slotByName = new Map();
      (node.outputs || []).forEach((o, i) => { if (!slotByName.has(o.name)) slotByName.set(o.name, i); });
      saved.forEach((s) => {
        const slot = slotByName.get(s.name);
        if (slot == null) return;  // 端口已不存在（无效位）→ 这条线本就该断开
        try {
          let id = s.id;
          if (app.graph.links.has(id)) id = app.graph.last_link_id + 1;
          const link = new L(id, s.type || "*", node.id, slot, s.targetId, s.targetSlot);
          if (app.graph._addLink(link)) app.graph.last_link_id = Math.max(app.graph.last_link_id, id);
        } catch (e) {}
      });
    }

    function applyPorts() {
      const up = upstreamHub(node);
      const full = getFull();
      const ports = desiredPorts(up, full);
      const sig = portsSignature(ports);
      const force = st.forceFit;
      if (sig === st.sig && !force) return;
      st.sig = sig;
      st.lastUp = up ? up.id : null;
      st.lastFull = full;
      try {
        syncOutputs(ports);
        fitSize(force);
        node.setDirtyCanvas(true, true);
      } catch (e) {}
      st.lastPorts = ports.length;
      st.forceFit = false;
    }
    st.apply = applyPorts;

    // 每帧轻探：上游连线/路数/媒体或开关变化才重建端口
    const origDraw = node.onDrawBackground;
    node.onDrawBackground = function () {
      const r = origDraw ? origDraw.apply(this, arguments) : undefined;
      try { applyPorts(); } catch (e) {}
      return r;
    };

    // 开关 widget 变化时立即刷新（不等下一帧）
    const wFull = findWidget(node, "端口常驻");
    if (wFull) {
      const orig = wFull.callback;
      wFull.callback = function (value) {
        if (arguments.length && value !== undefined) {
          wFull.value = value === true || value === "true";
        }
        if (typeof orig === "function") {
          try { orig.apply(this, arguments); } catch (e) {}
        }
        try { applyPorts(); } catch (e) {}
      };
    }

    // 连线变化只标记，由 onDrawBackground 在稳定态统一应用。
    // 工作流 configure 阶段：连线先于 widget 值恢复，若在此回调里立即重建端口，
    // 读到的路数还是默认值，会把刚恢复好的连线按错误的端口集重排而断开。
    const origConn = node.onConnectionsChange;
    node.onConnectionsChange = function () {
      const r = origConn ? origConn.apply(this, arguments) : undefined;
      st.pending = true;
      return r;
    };

    // 节点创建即清空静态默认端口（未接入时不应有任何输出端口）
    try { applyPorts(); } catch (e) {}
  },
  // 工作流载入时 ComfyUI 会用保存的 size 覆盖节点尺寸（那是 36 端口遗留的虚高值），
  // 载入钩子在覆盖之后再压回最小。
  loadedGraphNode(node) {
    if (node.comfyClass !== NODE_NAME) return;
    const st = node._jmehSwitch;
    if (!st || typeof st.apply !== "function") return;
    st.forceFit = true;
    try { st.apply(); } catch (e) {}
  },
});
