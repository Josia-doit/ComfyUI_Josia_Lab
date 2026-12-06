/*
 * Josia预览万物 —— 任意类型输入的通用预览 DOM widget。
 *
 * 数据契约：后端 UI 消息 josia_preview_all 携带单个 payload：
 *   { type, text, texts[], images[], audio[], video[] }
 *   - texts 每项 = 一个文本框；媒体项走 /view 引用。
 *   无法直接预览的对象（VAE/Latent/模型…）由后端压成单块多行文本。
 * 前端职责：按 type 自动切换文本 / 媒体宫格；每个文本框右上独立复制；
 *   顶部原生 "复制信息" 按钮汇总全部文本 + 媒体完整 URL；
 *   图/视/音右键保存到本地；齿轮设置面板；
 *   把本节点注入拖线到空白处的候选菜单并置顶。
 */
import { app } from "../../../scripts/app.js";
import { api } from "../../../scripts/api.js";

const NODE_TYPE = "JosiaPreviewAll";
const UI_KEY = "josia_preview_all";
const CONNECTION_MENU_LABEL = "Josia预览万物";
const TYPE_WIDGET = "jpa_input_type";
const CHECK_WIDGET = "检查信息窗";       // 原生长方形矩形：显示接口/类型，末端齿轮开设置
const EMPTY_HINT = "等待接入…";           // 检查信息窗未接入时的文字（不再渲染成文本框）
const LABELS = {
    IMAGE: "图像", MASK: "遮罩", AUDIO: "音频", VIDEO: "视频", MODEL: "模型",
    CLIP: "CLIP", VAE: "VAE", STRING: "字符串", TEXT: "文本", CONDITIONING: "条件",
    LATENT: "Latent", INT: "整数", FLOAT: "浮点", BOOLEAN: "布尔", ANY: "Any",
    SIGMAS: "Sigma 调度", SIGMA: "Sigma",
};
// 与「预览任意」一致的 lucide 双方块复制图标。
const COPY_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" '
    + 'stroke-width="2" stroke-linecap="round" stroke-linejoin="round">'
    + '<rect width="14" height="14" x="8" y="8" rx="2" ry="2"/>'
    + '<path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>';

/* 检查信息窗末端齿轮：canvas 直接绘制（不依赖 DOM/SVG）。 */
function drawGearButton(ctx, cx, cy, hovered, color) {
    const side = 20;                        // 正方形按钮边长
    if (hovered) {
        ctx.fillStyle = "rgba(255,255,255,.16)";
        ctx.fillRect(cx - side / 2, cy - side / 2, side, side);
        ctx.strokeStyle = "rgba(255,255,255,.40)";
        ctx.lineWidth = 1;
        ctx.strokeRect(cx - side / 2 + 0.5, cy - side / 2 + 0.5, side - 1, side - 1);
    }
    drawGearIcon(ctx, cx, cy, 6, color);
}
function drawGearIcon(ctx, cx, cy, r, color) {
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.3;
    ctx.lineJoin = "round";
    const teeth = 8;
    ctx.beginPath();
    for (let i = 0; i < teeth * 2; i++) {
        const angle = (i / (teeth * 2)) * Math.PI * 2;
        const rad = i % 2 === 0 ? r : r * 0.74;
        const x = cx + Math.cos(angle) * rad;
        const y = cy + Math.sin(angle) * rad;
        if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    }
    ctx.closePath();
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(cx, cy, r * 0.34, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
}

/* 检查信息窗文字：未接入=等待接入…；接入执行后=接口 Any + 识别类型。 */
function checkText(node) {
    const payload = node.properties?.[UI_KEY];
    const modelInfo = node._jpaPreview?.modelInfo;
    if ((!payload || !hasPreviewData(payload)) && modelInfo) {
        // 上游模型只读信息已就绪：检查窗显示模型端口类型。
        const mt = node._jpaPreview.modelInfoType || previewTypeOf(node);
        return `${LABELS[mt] || mt}（${mt}）· 仅读文件头`;
    }
    if (!payload || !hasPreviewData(payload)) return EMPTY_HINT;
    const type = previewTypeOf(node, payload.type);
    if (!type || type === "ANY") return payload.is_list ? "Any 列表" : "Any";
    const label = LABELS[type] || type;
    // 文本类才区分「列表 / 普通文本」；图像张量、Conditioning 等本身是列表的对象不加后缀。
    if (payload.is_list && ["STRING", "TEXT", "INT", "FLOAT", "BOOLEAN"].includes(type)) {
        return `${label}列表（${type}[]）`;
    }
    return `${label}（${type}）`;
}

/* 设置项：默认值 + 面板定义。存 node.properties，随工作流持久化。 */
const SETTING_DEFAULTS = {
    jpa_font_size: 14,
    jpa_font_color: "#B2B7BD",
    jpa_wrap: true,
    jpa_copy_url: true,
    jpa_media_gap: 2,
};
const PANEL_DEFS = [
    { key: "jpa_font_size", name: "字体大小", type: "range", min: 10, max: 40, step: 1 },
    { key: "jpa_font_color", name: "文字颜色", type: "color" },
    { key: "jpa_wrap", name: "自动换行", type: "bool" },
    { key: "jpa_copy_url", name: "复制信息含网址", type: "bool" },
    { key: "jpa_media_gap", name: "媒体宫格间距", type: "range", min: 0, max: 12, step: 1 },
];
function settingOf(node, key) {
    const value = node.properties?.[key];
    return value === undefined || value === null ? SETTING_DEFAULTS[key] : value;
}
function setSetting(node, key, value) {
    node.properties ??= {};
    node.properties[key] = value;
}

/* ==================== 样式 ==================== */
function addStyles() {
    if (document.getElementById("jpa-preview-all-style")) return;
    const style = document.createElement("style");
    style.id = "jpa-preview-all-style";
    style.textContent = `
        .jpa-root{position:relative;box-sizing:border-box;width:100%;height:100%;min-height:0;display:flex;flex-direction:column;overflow:hidden;background:rgba(0,0,0,.12);border-radius:6px;font-family:var(--font-inter,Inter),"DengXian",Arial,"Microsoft YaHei",sans-serif;}
        .jpa-root [hidden]{display:none!important;}
        .jpa-copy{opacity:1;pointer-events:auto;border:1px solid transparent;border-radius:4px;padding:2px;background:transparent;color:#eaeaea;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;width:19px;height:19px;transition:background .15s ease,border-color .15s ease;}
        .jpa-copy svg{width:13px;height:13px;display:block;}
        .jpa-copy:hover,.jpa-copy:focus-visible{border-color:#ffffff38;background:#ffffff1f;}
        .jpa-copy.jpa-done{color:#7fe0a0;border-color:#5fbd8666;background:#14291dcc;}
        .jpa-body{flex:1;min-height:0;overflow:auto;overscroll-behavior:contain;padding:8px 10px;}
        .jpa-root.jpa-has-media{background:transparent;border:0;border-radius:0;box-shadow:none;}
        .dom-widget>.jpa-root.jpa-has-media{width:calc(100% + 20px);margin:0 -10px;}
        .jpa-root.jpa-has-media .jpa-body{position:relative;padding:0;margin:0;overflow:hidden;border:0!important;outline:0!important;}
        .jpa-text{display:flex;flex-direction:column;gap:8px;margin:0;height:100%;white-space:pre-wrap;overflow-wrap:anywhere;user-select:text;font-family:inherit;line-height:1.5;}
        .jpa-block-wrap{position:relative;display:block;flex:1 1 auto;padding:7px 34px 7px 10px;border-radius:5px;background:rgba(0,0,0,.16);border:1px solid #ffffff14;min-width:0;}
        .jpa-block-wrap:hover{border-color:#ffffff26;}
        .jpa-block-wrap .jpa-block-copy{position:absolute;top:4px;right:4px;z-index:2;}
        .jpa-block-text{display:block;white-space:inherit;overflow-wrap:inherit;user-select:text;}
        .jpa-root.jpa-single .jpa-body{padding:8px 10px;}
        .jpa-root.jpa-single .jpa-block-wrap{background:rgba(0,0,0,.16);padding:7px 34px 7px 10px;}
        .jpa-media{position:absolute;inset:0;display:flex;flex-direction:column;justify-content:center;gap:0;padding:0;}
        .jpa-media:empty{display:none;}
        .jpa-media figure{position:absolute;inset:0;margin:auto;padding:0;min-width:0;min-height:0;display:flex;flex-direction:column;align-items:center;justify-content:flex-start;gap:0;flex:0 0 auto;-webkit-user-drag:none;user-select:none;}
        .jpa-visual{position:relative;flex:0 0 auto;min-height:0;padding:0;margin:0;}
        .jpa-dims{position:relative;box-sizing:border-box;flex:0 0 10px;width:100%;height:10px;margin:2px 0 0;padding:0;text-align:center;color:var(--descrip-text,#aaa);font:10px/10px sans-serif;}
        .jpa-media img,.jpa-media video{position:absolute;display:block;object-fit:fill;object-position:center;border:0;border-radius:0;background:transparent;image-rendering:auto;-webkit-user-drag:none;user-select:none;backface-visibility:hidden;}
        .jpa-media img{object-fit:contain;}
        .jpa-media,.jpa-media figure,.jpa-media .jpa-visual,.jpa-media img,.jpa-media .jpa-dims{transition:none!important;animation:none!important;}
        .jpa-media.jpa-grid{display:grid;align-content:center;justify-content:center;align-items:center;justify-items:center;}
        .jpa-grid figure{position:relative;inset:auto!important;cursor:pointer;width:100%!important;height:100%!important;min-width:0;min-height:0;margin:0!important;padding:0;display:block;}
        .jpa-grid .jpa-visual{position:relative;width:100%!important;height:100%!important;min-height:0;margin:0!important;}
        .jpa-grid .jpa-visual img,.jpa-grid .jpa-visual video{position:static!important;display:block;width:100%!important;height:100%!important;transform:none!important;object-fit:contain;object-position:center;-webkit-user-drag:none;user-select:none;}
        .jpa-grid .jpa-dims{display:none;}
        .jpa-gallery-btn{position:absolute;z-index:1;right:8px;border:0;border-radius:4px;background:#252525cc;color:#ddd;padding:5px 8px;cursor:pointer;font:12px sans-serif;}
        .jpa-gallery-close{top:6px;}
        .jpa-gallery-index{bottom:23px;}
        .jpa-root:focus{outline:none;}
        .jpa-media audio{width:100%;height:40px;}
        .jpa-audio-list{position:absolute;inset:0;display:flex;flex-direction:column;justify-content:center;gap:8px;padding:10px;background:rgba(0,0,0,.12);}
        .jpa-flash{position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);z-index:5;padding:6px 12px;border-radius:6px;font:13px sans-serif;pointer-events:none;transition:opacity .25s;white-space:nowrap;}
        .jpa-panel{position:fixed;z-index:100001;width:250px;pointer-events:auto;background:#1e1e1e;color:#e6e6e6;border:1px solid #4a4a4a;border-radius:8px;box-shadow:0 8px 26px rgba(0,0,0,.6);font:12px sans-serif;overflow:hidden;}
        .jpa-panel-bar{display:flex;align-items:center;padding:8px 10px;cursor:move;background:#2a2a2a;border-bottom:1px solid #3a3a3a;user-select:none;font-weight:bold;font-size:13px;}
        .jpa-panel-close{margin-left:auto;cursor:pointer;color:#aaa;padding:0 2px;}
        .jpa-panel-body{padding:10px 12px 12px;}
        .jpa-panel-row{margin-bottom:11px;}
        .jpa-panel-head{display:flex;justify-content:space-between;align-items:center;margin-bottom:5px;}
        .jpa-panel-val{color:#b39ddb;font-variant-numeric:tabular-nums;}
        .jpa-panel input[type=range]{width:100%;accent-color:#8a7fd0;cursor:pointer;}
        .jpa-panel input[type=color]{width:100%;height:24px;padding:0;border:1px solid #4a4a4a;border-radius:4px;background:#2a2a2a;cursor:pointer;}
        .jpa-panel input[type=checkbox]{width:15px;height:15px;accent-color:#8a7fd0;cursor:pointer;}
        .jpa-panel-hint{color:#777;font-size:11px;text-align:center;margin-top:2px;}
    `;
    document.head.appendChild(style);
}

/* ==================== 指针桥接（DOM 区不破坏画布拖拽/缩放） ==================== */
let jpaSpacePressed = false;
const jpaEditable = (t) => t instanceof HTMLElement && (
    t.isContentEditable || t instanceof HTMLInputElement ||
    t instanceof HTMLTextAreaElement || t instanceof HTMLSelectElement ||
    t instanceof HTMLButtonElement);
window.addEventListener("keydown", (e) => {
    if (e.code === "Space" && !jpaEditable(e.target)) jpaSpacePressed = true;
}, true);
window.addEventListener("keyup", (e) => {
    if (e.code !== "Space") return;
    const was = jpaSpacePressed;
    jpaSpacePressed = false;
    const canvas = app.canvas?.canvas;
    if (was && app.canvas?.read_only && canvas && e.target !== canvas) {
        canvas.dispatchEvent(new KeyboardEvent("keyup", { key: " ", code: "Space", bubbles: true, cancelable: true }));
    }
}, true);
window.addEventListener("blur", () => { jpaSpacePressed = false; });

const jpaPointerInit = (e) => ({
    bubbles: true, cancelable: true, composed: true,
    pointerId: e.pointerId, pointerType: e.pointerType, isPrimary: e.isPrimary,
    width: e.width, height: e.height, pressure: e.pressure,
    tangentialPressure: e.tangentialPressure, tiltX: e.tiltX, tiltY: e.tiltY, twist: e.twist,
    button: e.button, buttons: e.buttons, clientX: e.clientX, clientY: e.clientY,
    screenX: e.screenX, screenY: e.screenY, ctrlKey: e.ctrlKey, shiftKey: e.shiftKey,
    altKey: e.altKey, metaKey: e.metaKey,
});
function jpaSendPointer(root, type, src, widget, nodeDrag) {
    const vueNode = root.closest(".lg-node");
    const target = vueNode || app.canvas?.canvas;
    if (!target) return;
    const wasHidden = widget?.hidden;
    if (!vueNode && nodeDrag && type === "pointerdown" && widget) widget.hidden = true;
    try { target.dispatchEvent(new PointerEvent(type, jpaPointerInit(src))); }
    finally { if (!vueNode && nodeDrag && type === "pointerdown" && widget) widget.hidden = wasHidden; }
}
function jpaEnsureSpace(e) {
    if (app.canvas?.read_only || !app.canvas?.canvas) return;
    app.canvas.canvas.dispatchEvent(new KeyboardEvent("keydown", {
        key: " ", code: "Space", bubbles: true, cancelable: true,
        ctrlKey: e.ctrlKey, shiftKey: e.shiftKey, altKey: e.altKey, metaKey: e.metaKey,
    }));
}
function installPointerBridge(root, { getWidget, shouldForwardLeft, onTap }) {
    let active = null;
    root.addEventListener("wheel", (e) => {
        if (!app.canvas?.processMouseWheel) return;
        e.preventDefault(); e.stopPropagation();
        app.canvas.processMouseWheel(e);
    }, { capture: true, passive: false });
    root.addEventListener("pointerdown", (e) => {
        const middle = e.button === 1;
        const spaceLeft = e.button === 0 && (jpaSpacePressed || app.canvas?.read_only);
        const nodeLeft = e.button === 0 && !spaceLeft && shouldForwardLeft(e);
        if (!middle && !spaceLeft && !nodeLeft) return;
        active = {
            pointerId: e.pointerId, startX: e.clientX, startY: e.clientY,
            down: jpaPointerInit(e), middle, spaceLeft, nodeLeft,
            started: middle || spaceLeft, moved: false,
        };
        if (spaceLeft) jpaEnsureSpace(e);
        if (active.started) {
            try { root.setPointerCapture?.(e.pointerId); } catch (_) {}
            jpaSendPointer(root, "pointerdown", active.down, getWidget(), false);
            e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation();
            return;
        }
        e.stopPropagation();
    }, true);
    root.addEventListener("pointermove", (e) => {
        if (!active || e.pointerId !== active.pointerId) return;
        const dx = e.clientX - active.startX;
        const dy = e.clientY - active.startY;
        if (!active.moved && dx * dx + dy * dy > 9) active.moved = true;
        if (active.nodeLeft && active.moved && !active.started) {
            active.started = true;
            try { root.setPointerCapture?.(e.pointerId); } catch (_) {}
            jpaSendPointer(root, "pointerdown", active.down, getWidget(), true);
        }
        if (active.started) jpaSendPointer(root, "pointermove", e, getWidget(), false);
        if (active.started) { e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation(); }
    }, true);
    const finish = (e) => {
        if (!active || e.pointerId !== active.pointerId) return;
        const st = active;
        active = null;
        if (st.started) {
            jpaSendPointer(root, "pointerup", e, getWidget(), false);
            e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation();
        } else if (st.nodeLeft && !st.moved) {
            onTap?.(e);
        }
        if (st.started) { try { root.releasePointerCapture?.(e.pointerId); } catch (_) {} }
    };
    root.addEventListener("pointerup", finish, true);
    root.addEventListener("pointercancel", finish, true);
}

/* ==================== 拖线到空白处的节点查找器 / Shift 菜单注入 ==================== */
function installConnectionMenuEntry(canvas) {
    const proto = canvas?.constructor?.prototype
        || globalThis.LGraphCanvas?.prototype
        || globalThis.LiteGraph?.LGraphCanvas?.prototype;
    if (!proto || typeof proto.showConnectionMenu !== "function" || proto._jpaPreviewConnMenu) return;
    const original = proto.showConnectionMenu;
    proto.showConnectionMenu = function (options) {
        const lg = globalThis.LiteGraph;
        const source = options?.nodeFrom;
        const from = options?.slotFrom;
        const slot = typeof from === "object" ? from
            : typeof from === "number" ? source?.outputs?.[from]
            : typeof from === "string" ? source?.outputs?.[source.findOutputSlot(from)] : null;
        if (!source || !slot || !lg?.slot_types_default_out) return original.apply(this, arguments);
        const type = slot.type === lg.EVENT ? "_event_" : slot.type;
        const defaults = lg.slot_types_default_out;
        const current = defaults[type];
        const entries = Array.isArray(current) ? current : current ? [current] : [];
        const filtered = entries.filter((entry) => (typeof entry === "string" ? entry : entry.node) !== NODE_TYPE);
        filtered.unshift(NODE_TYPE); // 置顶：普通拖线 / Shift 拖线的查找器里都排前面
        defaults[type] = filtered;
        const menu = original.call(this, { ...options, slotFrom: slot });
        // 老式 ContextMenu：把首项文字换成中文显示名
        const first = menu?.root?.firstElementChild;
        if (first?.value === NODE_TYPE) first.textContent = CONNECTION_MENU_LABEL;
        return menu;
    };
    proto._jpaPreviewConnMenu = true;
}

/* ==================== 工具函数 ==================== */
const el = (tag, cls, text) => {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = text;
    return node;
};
function mediaUrl(ref) {
    return api.apiURL(`/view?${new URLSearchParams({
        filename: ref.filename, subfolder: ref.subfolder || "", type: ref.type || "temp",
    })}`);
}
async function blobFromMedia(src) {
    const res = await fetch(src, { credentials: "include" });
    if (!res.ok) throw new Error(`加载失败: ${res.status}`);
    return res.blob();
}
function filenameFromSrc(src, fallback) {
    try {
        const name = new URL(src, location.href).searchParams.get("filename");
        if (name) return name;
    } catch (_) {}
    return fallback;
}
function mediaKindOf(item) {
    if (!item) return null;
    const tag = item.tagName.toLowerCase();
    return tag === "img" ? "image" : tag === "video" ? "video" : tag === "audio" ? "audio" : null;
}
function flash(state, element, label, isError = false) {
    const overlay = el("div", "jpa-flash", label);
    overlay.style.color = isError ? "#ff9a9a" : "#d4f5e3";
    overlay.style.background = isError ? "#3b1f24ee" : "#1f3a2dee";
    const host = element?.closest?.("figure,.jpa-audio-list") || state.body;
    if (host && getComputedStyle(host).position === "static") host.style.position = "relative";
    (host || state.body).append(overlay);
    setTimeout(() => { overlay.style.opacity = "0"; }, 900);
    setTimeout(() => overlay.remove(), 1200);
}
async function writeClipboard(text) {
    if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(text); return; }
    const field = document.createElement("textarea");
    field.value = text;
    field.style.cssText = "position:fixed;left:-10000px;top:0";
    document.body.append(field);
    field.select();
    const ok = document.execCommand("copy");
    field.remove();
    if (!ok) throw new Error("复制未成功");
}
function markCopied(button) {
    if (!button) return;
    if (button._jpaIcon === undefined) button._jpaIcon = button.innerHTML;
    button.innerHTML = "✓";
    button.classList.add("jpa-done");
    clearTimeout(button._jpaTimer);
    button._jpaTimer = setTimeout(() => {
        button.innerHTML = button._jpaIcon;
        button.classList.remove("jpa-done");
    }, 1500);
}
async function copyBlock(button, text) {
    try { await writeClipboard(text); markCopied(button); }
    catch (e) { console.warn("[JosiaLab] 复制文本失败", e); }
}

/* 顶部"复制信息"：只复制关键数据 —— 原始文本 + 媒体文件名与完整 URL（受设置项控制），
   不带节点名、类型头、分隔线、序号等任何注释。 */
function buildInfoText(node) {
    const payload = node.properties?.[UI_KEY] || node._jpaPreview?.payload || {};
    const type = String(payload.type || "ANY").toUpperCase();
    const texts = Array.isArray(payload.texts) && payload.texts.length
        ? payload.texts : [payload.text ?? ""];
    const hasMedia = ["images", "video", "audio"].some(
        (k) => (payload[k] || []).some((r) => r?.filename));
    // 纯文本串/文本列表：原样输出，保留空行。
    if (!hasMedia && ["STRING", "TEXT"].includes(type)) {
        return texts.map((t) => String(t ?? "")).join("\n");
    }
    // 其他接口：只输出文本与媒体数据本身，过滤占位空文本。
    const lines = [];
    for (const t of texts) {
        const s = String(t ?? "");
        if (s.trim()) lines.push(s);
    }
    const withUrl = settingOf(node, "jpa_copy_url") !== false;
    for (const key of ["images", "video", "audio"]) {
        for (const r of payload[key] || []) {
            if (!r?.filename) continue;
            lines.push(r.filename);
            if (withUrl) lines.push(mediaUrl(r));
        }
    }
    return lines.join("\n");
}
async function copyAllInfo(node, widget) {
    try {
        await writeClipboard(buildInfoText(node));
        const prev = widget.name;
        widget.name = "✓ 已复制信息";
        node.setDirtyCanvas?.(true, false);
        clearTimeout(widget._jpaInfoTimer);
        widget._jpaInfoTimer = setTimeout(() => {
            widget.name = prev;
            node.setDirtyCanvas?.(true, false);
        }, 1500);
    } catch (e) {
        console.warn("[JosiaLab] 复制信息失败", e);
    }
}

/* 右键媒体：保存 / 复制。 */
async function copyMediaToClipboard(state) {
    const item = state.contextMedia;
    if (!item) return;
    const kind = mediaKindOf(item);
    const src = item.currentSrc || item.src;
    try {
        if (kind === "video" || kind === "audio") {
            await writeClipboard(src);
            flash(state, item, kind === "audio" ? "音频地址已复制" : "视频地址已复制");
            return;
        }
        const blob = await blobFromMedia(src);
        if (!navigator.clipboard?.write) throw new Error("当前浏览器不支持图像写入剪贴板");
        await navigator.clipboard.write([new ClipboardItem({ [blob.type || "image/png"]: blob })]);
        flash(state, item, "已复制图像");
    } catch (e) {
        console.warn("[JosiaLab] 复制媒体失败", e);
        flash(state, item, "复制失败", true);
    }
}
async function saveMediaToDisk(state) {
    const item = state.contextMedia;
    if (!item) return;
    try {
        const kind = mediaKindOf(item);
        const src = item.currentSrc || item.src;
        const blob = await blobFromMedia(src);
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        let ext = blob.type?.split("/")[1] || "";
        if (!ext || ext === "mpeg") ext = kind === "audio" ? "wav" : "png";
        if (kind === "video") ext = ext || "mp4";
        a.download = filenameFromSrc(src, `josia_preview_${Date.now()}.${ext}`);
        document.body.append(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        flash(state, item, "已保存");
    } catch (e) {
        console.warn("[JosiaLab] 保存媒体失败", e);
        flash(state, item, "保存失败", true);
    }
}

/* ==================== 类型 / 端口 / 设置应用 ==================== */
/* 节点固定开销（标题 / 输入口 / 检查信息窗 / 复制按钮 / widget 间距），
   实测 = node.size[1] - 预览 DOM 根高度 = 100px。 */
const NODE_CHROME = 100;
const MAX_NODE_HEIGHT = 660;    // 超长文本封顶，超出部分才允许正文区域滚动
// 文本可用宽度 = 节点宽 - DOM widget 外边距(20) - body 左右内边距(20)
//                - 文本块左右内边距(44) - 文本块边框(2) - 余量(2)
const TEXT_WIDTH_INSET = 88;
let _jpaMeasureCtx = null;

/* 用 canvas.measureText 精确模拟浏览器折行。连续英文/数字视为不可断的单词，
   CJK 与全角标点可逐字断行，与 white-space:pre-wrap + overflow-wrap:anywhere
   的实际排版一致；避免按字符数粗估导致节点虚高、下方留白。 */
function countTextLines(text, ctx, maxWidth) {
    const isBreakable = (ch) => /[\u2e80-\u9fff\uf900-\ufaff\uff00-\uffef\u3000-\u303f·×—…]/.test(ch);
    let total = 0;
    for (const seg of String(text ?? "").split("\n")) {
        if (!seg) { total += 1; continue; }
        let w = 0, lines = 1, i = 0;
        while (i < seg.length) {
            const ch = seg[i];
            let unit;
            if (/\s/.test(ch)) {
                let j = i + 1;
                while (j < seg.length && /\s/.test(seg[j])) j++;
                unit = seg.slice(i, j);
            } else if (isBreakable(ch)) {
                unit = ch;
            } else {
                let j = i + 1;
                while (j < seg.length && !/\s/.test(seg[j]) && !isBreakable(seg[j])) j++;
                unit = seg.slice(i, j);
            }
            const uw = ctx.measureText(unit).width;
            if (w + uw > maxWidth && w > 0) {
                lines += 1;
                w = /^\s+$/.test(unit) ? 0 : uw;   // 行首空白不占宽
            } else {
                w += uw;
            }
            i += unit.length;
        }
        total += lines;
    }
    return total;
}

/* 当前应展示的内容：执行结果优先；未执行时若识别到上游模型则用只读头信息。 */
function displayPayload(node) {
    const state = node._jpaPreview;
    const payload = state?.payload;
    if (!hasPreviewData(payload) && state?.modelInfo) {
        return {
            type: state.modelInfoType || "ANY",
            text: state.modelInfo, texts: [state.modelInfo],
            images: [], audio: [], video: [],
        };
    }
    return payload;
}
function desiredNodeHeight(node) {
    const state = node._jpaPreview;
    const payload = displayPayload(node);
    // 未接入数据：只显示标题 / 输入口 / 复制信息按钮 / 检查信息窗，压到最小。
    if (!hasPreviewData(payload)) return 86;
    const hasMedia = ["images", "audio", "video"].some(
        (k) => payload[k]?.some((r) => r?.filename));
    if (hasMedia) {
        const audio = (payload.audio || []).filter((r) => r?.filename);
        const visuals = (payload.images || []).filter((r) => r?.filename).length
            + (payload.video || []).filter((r) => r?.filename).length;
        if (!visuals && audio.length) {
            // 仅音频：播放器本身 36px，按个数紧凑排列，上下留少量空白即可。
            const body = audio.length * 36 + (audio.length - 1) * 8 + 20;
            return body + NODE_CHROME + 8;
        }
        const refs = (payload.images || []).length + (payload.video || []).length + audio.length;
        return refs > 1 ? 420 : 340;
    }
    // 文本 / 信息类：按当前宽度精确折行，节点高度 = 内容真实高度 + 固定开销。
    // 手调宽度时折行重算、高度随之增减；手调高度一律拉回内容高度，杜绝空白。
    const texts = payload.texts?.length ? payload.texts : [payload.text ?? ""];
    // 不读 DOM computed style：ComfyUI 的 Vue 布局同步会因样式读取而回调 setSize，
    // 在 onResize 内形成递归。字号 / 行高按 applySettings 的同款规则直接推导。
    const detected = previewTypeOf(node, payload.type);
    const rawSize = { INT: 30, FLOAT: 30, BOOLEAN: 30 }[detected]
        ?? Number(settingOf(node, "jpa_font_size"));
    const fontSize = Number.isFinite(rawSize) ? Math.max(10, Math.min(100, rawSize)) : 14;
    const lineH = Math.round(fontSize * 1.5);
    if (!_jpaMeasureCtx && typeof document !== "undefined") {
        _jpaMeasureCtx = document.createElement("canvas").getContext("2d");
    }
    if (_jpaMeasureCtx) {
        _jpaMeasureCtx.font = `${fontSize}px Inter, sans-serif, DengXian, Arial, "Microsoft YaHei", sans-serif`;
    }
    const innerW = Math.max(40, (node.size[0] || 386) - TEXT_WIDTH_INSET);
    const wrap = settingOf(node, "jpa_wrap") !== false;
    let content = 0;
    for (const t of texts) {
        const lines = (wrap && _jpaMeasureCtx)
            ? countTextLines(t, _jpaMeasureCtx, innerW)
            : Math.max(1, String(t ?? "").split("\n").length);   // 关换行时只按显式换行计
        content += lines * lineH + 16;   // .jpa-block-wrap 上下内边距 14 + 边框 2
    }
    content += Math.max(0, texts.length - 1) * 8;   // 多块间距
    return Math.min(content + 16 + NODE_CHROME, MAX_NODE_HEIGHT);   // body 上下各 8
}
function autoFitNode(node) {
    const state = node._jpaPreview;
    if (!state) return;
    const height = desiredNodeHeight(node);
    // 保留用户当前宽度（含手动拖窄的结果），只兜底到 widget 最小宽。
    const width = Math.max(node.size[0] || 0, 300);
    node.setSize([width, height]);
    node.setDirtyCanvas?.(true, true);
}

function previewTypeOf(node, type) {
    const value = String(type || node.properties?.[UI_KEY]?.type || "").toUpperCase();
    if (value === "BOOL") return "BOOLEAN";
    // 后端已推断出具体类型（含 VAE/LATENT/MODEL 等对象类型）时直接采用，
    // 不再回退到未连线端口的通配符，否则类型标签会显示 "*"。
    if (value && !["ANY", "*", "COMFY_MATCHTYPE_V3"].includes(value)) return value;
    const input = node.inputs?.find((s) => s.name === "Any");
    const it = String(input?.type || "").toUpperCase();
    if (it === "BOOL") return "BOOLEAN";
    return ["ANY", "*", "COMFY_MATCHTYPE_V3"].includes(it) ? "ANY" : it;
}
function applySettings(node, type) {
    const state = node._jpaPreview;
    if (!state) return;
    const detected = previewTypeOf(node, type ?? state.payload?.type);

    // 字体：数值类型用固定强调色，其余按设置项。
    const sizeByType = { INT: 30, FLOAT: 30, BOOLEAN: 30 };
    const colorByType = { INT: "#72ADE3", FLOAT: "#E35990" };
    const rawSize = sizeByType[detected] ?? Number(settingOf(node, "jpa_font_size"));
    const size = Number.isFinite(rawSize) ? Math.max(10, Math.min(100, rawSize)) : 14;
    const rawColor = colorByType[detected] ?? settingOf(node, "jpa_font_color");
    state.text.style.fontSize = `${size}px`;
    state.text.style.color = typeof rawColor === "string" && CSS.supports("color", rawColor)
        ? rawColor : "#dddddd";

    // 自动换行：同时作用于容器与文本框（文本框继承容器值）。
    const wrap = settingOf(node, "jpa_wrap") !== false;
    state.text.style.whiteSpace = wrap ? "pre-wrap" : "pre";
    state.text.style.overflowWrap = wrap ? "anywhere" : "normal";

    // 类型显示在原生检查信息窗（常驻），不再由 DOM badge 承担。

    // 媒体宫格间距变更需重新布局。
    if (state.figures.length > 1 && state.media.classList.contains("jpa-grid")) {
        layoutGallery(state);
    }
    node.setDirtyCanvas?.(true, false);
}
/* ==================== 模型信息：只读文件头，不载入显存 ==================== */
/* 上游加载器 widget 名 → 后端模型目录类别。覆盖官方加载器与常见第三方命名。 */
const MODEL_WIDGET_FOLDERS = {
    main_model: "checkpoint", ckpt_name: "checkpoint", checkpoint_name: "checkpoint", model_path: "checkpoint",
    vae_name: "vae", vae2_name: "vae", vae: "vae",
    unet_name: "unet", diffusion_model_name: "unet",
    clip_name: "clip", clip_name1: "clip", clip_name2: "clip",
    text_encoder_name: "clip", text_encoder1: "clip", text_encoder2: "clip",
    clip_vision_name: "clip_vision", vision_name: "clip_vision",
    lora_name: "lora", lora: "lora",
    control_net_name: "controlnet", controlnet_name: "controlnet",
    style_model_name: "style_model", gligen_name: "gligen",
    upscale_model_name: "upscale_model", model_name: "upscale_model",
    embedding_name: "embedding", hypernetwork_name: "hypernetwork",
    audio_encoder_name: "audio_encoder",
};
/* 端口类型 → 该类型加载器上最可能的 widget 名（按优先级）。
   多输出加载器（如 Josia模型加载：MODEL/CLIP/VAE1/VAE2）靠它精确选到对应模型。 */
const PORT_WIDGET_PRIORITY = {
    VAE: ["vae_name", "vae2_name", "vae"],
    CLIP: ["clip_name", "clip_name1", "clip_name2", "text_encoder_name"],
    MODEL: ["main_model", "ckpt_name", "unet_name", "diffusion_model_name", "checkpoint_name", "model_name"],
    CONTROL_NET: ["control_net_name", "controlnet_name"],
    LORA: ["lora_name", "lora"],
    UPSCALER: ["upscale_model_name", "model_name"],
};
const MODEL_FILE_RE = /\.(safetensors|ckpt|bin|pt|pth|gguf)$/i;

/* 扫描输入连线指向的上游节点，找出它选中的模型文件。
   只沿第一层输入找（加载器就是直接上游）；按 widget 名映射模型目录。 */
function findUpstreamModel(node) {
    const input = node.inputs?.find((s) => s.name === "Any");
    if (input?.link == null) return null;
    const links = node.graph?.links;
    const link = links instanceof Map ? links.get(input.link) : links?.[input.link];
    const source = link && node.graph.getNodeById(link.origin_id);
    if (!source) return null;
    const widgets = source.widgets || [];
    const byName = new Map();
    for (const w of widgets) byName.set(String(w.name || ""), w);
    const valueOf = (w) => {
        const v = w && (Array.isArray(w.value) ? w.value[0] : w.value);
        return typeof v === "string" && MODEL_FILE_RE.test(v) ? v : null;
    };

    // 1) 按连线端口类型精确选 widget（多输出加载器关键）
    const portType = String(link.type || source.outputs?.[link.origin_slot]?.type || "").toUpperCase();
    const priority = PORT_WIDGET_PRIORITY[portType] || [];
    for (const name of priority) {
        const value = valueOf(byName.get(name));
        if (value) return { folder: MODEL_WIDGET_FOLDERS[name], filename: value, portType, widget: name };
    }
    // 2) 端口类型无专用映射：按 widget 顺序找第一个像模型文件的
    for (const w of widgets) {
        const value = valueOf(w);
        if (value) {
            const folder = MODEL_WIDGET_FOLDERS[String(w.name || "")];
            if (folder) return { folder, filename: value, portType, widget: w.name };
        }
    }
    return null;
}

function formatBytes(n) {
    if (!Number.isFinite(n)) return "?";
    if (n >= 1024 ** 3) return (n / 1024 ** 3).toFixed(2) + " GB";
    if (n >= 1024 ** 2) return (n / 1024 ** 2).toFixed(1) + " MB";
    if (n >= 1024) return (n / 1024).toFixed(1) + " KB";
    return n + " B";
}
function formatModelInfo(info) {
    const lines = [`模型文件 · ${info.filename}`];
    const md = info.metadata || {};
    const title = md["modelspec.title"] || md.title;
    const arch = md["modelspec.architecture"] || md.architecture;
    const author = md["modelspec.author"] || md.author;
    if (title) lines.push(`名称: ${title}`);
    if (arch) lines.push(`架构: ${arch}`);
    if (author) lines.push(`作者: ${author}`);
    lines.push(`体积: ${formatBytes(info.size)}`);
    if (info.source === "header") {
        lines.push(`张量: ${info.tensor_count} 个 · 参数约 ${(info.total_params / 1e6).toFixed(1)} M`);
        if (info.dtypes && Object.keys(info.dtypes).length) {
            lines.push("精度: " + Object.entries(info.dtypes)
                .map(([k, v]) => `${k}×${v}`).join(" · "));
        }
        const desc = md["modelspec.description"] || md.description;
        if (desc) lines.push(`说明: ${desc}`);
        const lic = md["modelspec.license"] || md.license;
        if (lic) lines.push(`许可: ${lic}`);
        const sha = md["modelspec.hash_sha256"] || md.hash_sha256;
        if (sha) lines.push(`SHA256: ${String(sha).replace(/^0x/, "")}`);
    } else {
        lines.push("（传统格式，仅读取文件大小；非 safetensors 无法只读头）");
    }
    return lines.join("\n");
}

/* 连线变化 / 载入时调用：识别上游模型并异步读取文件头。
   用 (folder,filename) 做去重缓存，避免 rAF 反复触发重复请求。 */
function syncModelInfo(node) {
    const state = node._jpaPreview;
    if (!state) return;
    const hit = findUpstreamModel(node);
    if (!hit) {
        if (state.modelInfo || state.modelInfoKey) {
            state.modelInfo = null; state.modelInfoType = null; state.modelInfoKey = null;
            state.modelInfoPending = false;
            renderPreview(node, node.properties?.[UI_KEY]);
        }
        return;
    }
    // 检查窗显示上游端口类型（VAE/CLIP/模型…）：优先用连线槽位类型，
    // 不能只信 previewTypeOf（未执行时 payload 为空会回退成 ANY）。
    const portType = hit.portType || previewTypeOf(node);
    state.modelInfoType = portType !== "ANY" ? portType : (state.modelInfoType || "ANY");
    const key = hit.folder + "|" + hit.filename;
    if (state.modelInfoKey === key) return;
    state.modelInfoKey = key;
    state.modelInfoPending = true;
    api.fetchApi("/josia_preview_all/model_info", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ folder: hit.folder, filename: hit.filename }),
    }).then((res) => res.json()).then((info) => {
        if (state.modelInfoKey !== key || node._jpaPreview !== state) return; // 已切换目标
        state.modelInfoPending = false;
        if (info?.error) { state.modelInfo = null; }
        else { state.modelInfo = formatModelInfo(info); }
        renderPreview(node, node.properties?.[UI_KEY]);
    }).catch(() => {
        if (state.modelInfoKey === key) { state.modelInfoPending = false; state.modelInfo = null; }
    });
}

function syncPorts(node, visited = new Set()) {
    if (visited.has(node)) return;
    visited.add(node);
    const input = node.inputs?.find((s) => s.name === "Any");
    let detected = "ANY";
    if (input?.link != null) {
        const link = node.graph?.links?.[input.link];
        const source = link && node.graph.getNodeById(link.origin_id);
        const type = source?.outputs?.[link.origin_slot]?.type;
        if (type && !["*", "COMFY_MATCHTYPE_V3"].includes(type)) detected = String(type).toUpperCase();
        else {
            const slot = source?.outputs?.[link.origin_slot];
            const name = slot?.label || slot?.localized_name || slot?.name;
            if (/^(文本|字符串|text|string)$/i.test(name || "")) detected = "STRING";
            else if (["STRING", "TEXT"].includes(node.properties?.[UI_KEY]?.type)) detected = "STRING";
        }
    }
    const label = LABELS[detected] || detected;
    if (input) { input.type = detected === "ANY" ? "*" : detected; input.label = label; }
    const output = node.outputs?.[0];
    if (output) {
        output.type = detected === "ANY" ? "*" : detected;
        output.name = "Any"; output.label = label;
    }
    const tw = node.widgets?.find((w) => w.name === TYPE_WIDGET);
    if (tw) tw.value = detected;
    node.setDirtyCanvas?.(true, true);
    for (const linkId of output?.links || []) {
        const link = node.graph?.links?.[linkId];
        const down = link && node.graph.getNodeById(link.target_id);
        if (down?.type === NODE_TYPE) syncPorts(down, visited);
    }
}

/* ==================== 设置面板 ==================== */
function openSettings(node, anchor, screenRect) {
    if (node._jpaSettingsPanel) { node._jpaSettingsPanel.close(); return; }
    // anchor 可为 DOM 元素（旧）或原生 check widget（新）；统一成一个矩形与开关方法。
    // screenRect 来自点击事件的真实屏幕坐标，优先使用，彻底绕开画布坐标换算。
    const isDom = anchor instanceof HTMLElement;
    const anchorRect = () => screenRect || (isDom
        ? anchor.getBoundingClientRect() : checkAnchorRect(node, anchor));
    const setOpen = (on) => {
        if (isDom) anchor.classList.toggle("jpa-open", on);
        else node.setDirtyCanvas?.(true, false);
    };
    const panel = el("div", "jpa-panel");
    const bar = el("div", "jpa-panel-bar", "⚙ 预览设置");
    const close = el("span", "jpa-panel-close", "✕");
    bar.append(close);
    panel.append(bar);
    const body = el("div", "jpa-panel-body");

    const commit = (def, value) => {
        setSetting(node, def.key, value);
        applySettings(node);
        autoFitNode(node);   // 字号 / 换行变更会改变内容高度，立即贴合
        if (def.key === "jpa_copy_url") {
            const info = node.widgets?.find((w) => w.name?.includes("复制信息"));
            if (info) info.title = buildInfoText(node);
        }
    };
    for (const def of PANEL_DEFS) {
        const row = el("div", "jpa-panel-row");
        const head = el("div", "jpa-panel-head");
        const label = el("span", "", def.name);
        const val = el("span", "jpa-panel-val");
        head.append(label);

        if (def.type === "bool") {
            const input = el("input");
            input.type = "checkbox";
            input.checked = settingOf(node, def.key) !== false;
            input.addEventListener("change", () => commit(def, input.checked));
            head.append(input);
            row.append(head);
        } else if (def.type === "color") {
            const input = el("input");
            input.type = "color";
            input.value = settingOf(node, def.key) || SETTING_DEFAULTS[def.key];
            input.addEventListener("input", () => {
                val.textContent = input.value;
                commit(def, input.value);
            });
            val.textContent = input.value;
            head.append(val);
            row.append(head, input);
        } else {
            const input = el("input");
            input.type = "range";
            input.min = String(def.min); input.max = String(def.max); input.step = String(def.step);
            input.value = String(settingOf(node, def.key));
            val.textContent = input.value;
            input.addEventListener("input", () => {
                val.textContent = input.value;
                commit(def, Number(input.value));
            });
            head.append(val);
            row.append(head, input);
        }
        body.append(row);
    }
    body.append(el("div", "jpa-panel-hint", "设置即时生效并随工作流保存"));
    panel.append(body);
    document.body.append(panel);

    const closePanel = () => {
        if (!panel.isConnected) return;
        panel.remove();
        document.removeEventListener("pointerdown", outside, true);
        document.removeEventListener("pointermove", onMove);
        document.removeEventListener("pointerup", onUp);
        setOpen(false);
        node._jpaSettingsPanel = null;
    };
    const outside = (e) => {
        if (panel.contains(e.target)) return;
        if (isDom && anchor.contains(e.target)) return;
        closePanel();
    };
    document.addEventListener("pointerdown", outside, true);
    setOpen(true);
    node._jpaSettingsPanel = { close: closePanel };

    // 拖动标题栏移动面板。
    let drag = null;
    const onMove = (e) => {
        if (!drag || !panel.isConnected) return;
        const rect = panel.getBoundingClientRect();
        panel.style.left = Math.max(4, Math.min(window.innerWidth - rect.width - 4, e.clientX - drag.dx)) + "px";
        panel.style.top = Math.max(4, Math.min(window.innerHeight - rect.height - 4, e.clientY - drag.dy)) + "px";
    };
    const onUp = () => { drag = null; };
    bar.addEventListener("pointerdown", (e) => {
        if (e.target === close) return;
        const rect = panel.getBoundingClientRect();
        drag = { dx: e.clientX - rect.left, dy: e.clientY - rect.top };
        e.preventDefault();
        document.addEventListener("pointermove", onMove);
        document.addEventListener("pointerup", onUp);
    });
    close.addEventListener("click", closePanel);

    const gr = anchorRect();
    const pr = panel.getBoundingClientRect();
    // 贴着齿轮按钮展开：优先右侧、垂直居中于按钮；空间不足再翻到左侧。
    let left = gr.right + 10;
    if (left + pr.width > window.innerWidth - 4) left = gr.left - pr.width - 10;
    let top = gr.top + gr.height / 2 - pr.height / 2;
    top = Math.max(4, Math.min(window.innerHeight - pr.height - 4, top));
    panel.style.left = Math.max(4, left) + "px";
    panel.style.top = top + "px";
}

/* ==================== 宫格布局 ==================== */
function layoutGallery(state) {
    if (state.galleryIndex !== null || state.figures.length < 2) return;
    const width = state.media.clientWidth;
    const height = state.media.clientHeight;
    if (!width || !height) return;
    let iw = 0, ih = 0;
    for (const figure of state.figures) {
        const img = figure.querySelector("img,video");
        const w = img?.naturalWidth || img?.videoWidth;
        const h = img?.naturalHeight || img?.videoHeight;
        if (!w || !h) return;
        iw = Math.max(iw, w); ih = Math.max(ih, h);
    }
    const count = state.figures.length;
    const gap = Math.min(settingOf(state.node, "jpa_media_gap"), width / count, height / count);
    let columns = 1, bestScale = 0, bestUnused = Infinity;
    for (let c = 1; c <= count; c++) {
        const rows = Math.ceil(count / c);
        const cw = (width - gap * (c - 1)) / c;
        const ch = (height - gap * (rows - 1)) / rows;
        const scale = Math.min(cw / iw, ch / ih, 1);
        const unused = c * rows - count;
        if (scale > bestScale || (scale === bestScale && unused < bestUnused)) {
            bestScale = scale; bestUnused = unused; columns = c;
        }
    }
    state.media.style.gap = `${gap}px`;
    state.media.style.gridTemplateColumns = `repeat(${columns},${Math.floor(iw * bestScale)}px)`;
    state.media.style.gridTemplateRows = `repeat(${Math.ceil(count / columns)},${Math.floor(ih * bestScale)}px)`;
    state.media.style.gridAutoRows = `${Math.floor(ih * bestScale)}px`;
}
function layoutDimensions(state) {
    if (state.galleryIndex === null && state.figures.length > 1) return;
    const availW = Math.floor(state.media.clientWidth);
    if (!availW || !state.media.clientHeight) return;
    const availH = Math.max(40, Math.floor(state.media.clientHeight));
    for (const figure of state.figures) {
        if (figure.hidden) continue;
        const caption = figure.querySelector(".jpa-dims");
        const visual = figure.querySelector(".jpa-visual");
        const image = figure.querySelector("img,video");
        if (!visual || !image) continue;
        const showing = caption && !caption.hidden;
        const h = Math.max(40, availH - (showing ? 14 : 0));
        const iw = image.tagName === "IMG" ? image.naturalWidth : image.videoWidth || availW;
        const ih = image.tagName === "IMG" ? image.naturalHeight : image.videoHeight || availH;
        if (!iw || !ih) continue;
        const scale = Math.min(availW / iw, h / ih, 1);
        const dw = Math.max(1, Math.floor(iw * scale));
        const dh = Math.max(1, Math.floor(ih * scale));
        figure.style.width = `${dw}px`;
        figure.style.height = showing ? `${dh + 14}px` : `${dh}px`;
        figure.style.left = figure.style.right = figure.style.top = figure.style.bottom = "0";
        figure.style.margin = "auto";
        visual.style.width = `${dw}px`; visual.style.height = `${dh}px`; visual.style.margin = "0 auto";
        image.style.width = `${dw}px`; image.style.height = `${dh}px`;
        image.style.left = "50%"; image.style.top = "50%";
        image.style.transform = "translate(-50%, -50%)";
    }
}
function revealImagePreview(state) {
    if (!state.imagePreviewPending || state.imagePreviewFrame) return;
    const images = state.figures.map((f) => f.querySelector("img")).filter(Boolean);
    if (!images.length || images.some((im) => !im._jpaReady)) return;
    state.imagePreviewFrame = requestAnimationFrame(() => {
        layoutGallery(state); layoutDimensions(state);
        state.imagePreviewFrame = requestAnimationFrame(() => {
            state.imagePreviewFrame = null;
            if (!state.media.clientWidth || !state.media.clientHeight) return;
            layoutGallery(state); layoutDimensions(state);
            for (const im of images) {
                im.style.visibility = "";
                im.closest("figure").style.visibility = "";
            }
            state.imagePreviewPending = false;
        });
    });
}
function selectGalleryItem(state, index) {
    state.galleryIndex = index;
    const grid = index === null && state.figures.length > 1;
    state.media.classList.toggle("jpa-grid", grid);
    if (!grid) state.media.style.gap = "";
    state.figures.forEach((figure, pos) => {
        figure.hidden = !grid && pos !== (index ?? 0);
        const video = figure.querySelector("video");
        if (video) { video.controls = !grid; if (grid || figure.hidden) video.pause(); }
    });
    state.galleryClose.hidden = state.galleryNext.hidden = grid || state.figures.length < 2;
    state.galleryNext.textContent = `${(index ?? 0) + 1}/${state.figures.length}`;
    layoutGallery(state); layoutDimensions(state);
}
function stopMedia(state) {
    for (const el2 of state.media.querySelectorAll("audio,video")) {
        el2.pause(); el2.removeAttribute("src"); el2.load();
    }
}

/* ==================== 渲染：文本 / 媒体 / 总入口 ==================== */
function renderTexts(node, payload) {
    const state = node._jpaPreview;
    let texts = Array.isArray(payload?.texts) && payload.texts.length
        ? payload.texts.slice() : [payload?.text ?? EMPTY_HINT];
    if (payload?.type === "BOOLEAN") {
        texts = texts.map((v) => {
            const t = String(v).trim();
            if (t === "是" || /^true$/i.test(t)) return "True";
            if (t === "否" || /^false$/i.test(t)) return "False";
            return v;
        });
    }
    const hasMedia = state.hasMedia;
    state.root.classList.toggle("jpa-single", texts.length === 1 && !hasMedia);
    for (const value of texts) {
        const wrap = el("span", "jpa-block-wrap");
        const copy = el("button", "jpa-copy jpa-block-copy");
        copy.type = "button";
        copy.title = "复制该文本框内容";
        copy.innerHTML = COPY_SVG;
        copy.addEventListener("pointerdown", (e) => e.stopPropagation());
        copy.addEventListener("click", (e) => {
            e.stopPropagation();
            copyBlock(copy, String(value ?? ""));
        });
        const block = el("span", "jpa-block-text");
        // 仅布尔值用 shadow root 隔离，避免翻译扩展把 True/False 改成 是/否；
        // 普通文本直接落在 light DOM，保证可选中、可复制、可被读屏读取。
        if (payload?.type === "BOOLEAN") {
            block.attachShadow?.({ mode: "open" });
            if (block.shadowRoot) block.shadowRoot.textContent = String(value ?? "");
            else block.textContent = String(value ?? "");
        } else {
            block.textContent = String(value ?? "");
        }
        wrap.append(copy, block);
        state.text.append(wrap);
    }
    state.text.hidden = hasMedia;
}
function renderMedia(node, payload) {
    const state = node._jpaPreview;
    const addVisual = (tag, ref) => {
        const element = document.createElement(tag);
        if (tag === "img") {
            element.loading = "eager";
            element.style.visibility = "hidden";
            element.alt = payload.type === "MASK" ? "遮罩预览" : "图像预览";
        } else {
            element.controls = true; element.preload = "metadata"; element.playsInline = true;
        }
        const figure = el("figure");
        if (tag === "img") { figure.style.visibility = "hidden"; state.imagePreviewPending = true; }
        const visual = el("div", "jpa-visual");
        visual.append(element);
        const caption = el("figcaption", "jpa-dims");
        caption.hidden = true;
        figure.append(visual, caption);
        state.figures.push(figure);
        element.addEventListener(tag === "img" ? "load" : "loadedmetadata", () => {
            const w = tag === "img" ? element.naturalWidth : element.videoWidth;
            const h = tag === "img" ? element.naturalHeight : element.videoHeight;
            if (w && h) { caption.textContent = `${w} × ${h}`; caption.hidden = false; }
            if (tag === "img") {
                const ready = () => {
                    if (figure.parentElement !== state.media) return;
                    element._jpaReady = true;
                    revealImagePreview(state);
                };
                element.decode().then(ready, ready);
            } else { layoutGallery(state); layoutDimensions(state); }
        }, { once: true });
        element.addEventListener("error", () => {
            const idx = state.figures.indexOf(figure);
            figure.remove();
            if (idx < 0) return;
            const sel = state.galleryIndex;
            state.figures.splice(idx, 1);
            let next = sel;
            if (next !== null) {
                if (idx < next) next--;
                else if (idx === next) next = Math.min(next, state.figures.length - 1);
            }
            selectGalleryItem(state, state.figures.length > 1 ? next : state.figures.length ? 0 : null);
            if (tag === "img") {
                if (state.figures.some((f) => f.querySelector("img"))) revealImagePreview(state);
                else state.imagePreviewPending = false;
            }
        }, { once: true });
        element.src = mediaUrl(ref);
        state.media.append(figure);
    };

    // 音频单独一列（audio 控件放进 figure 会把尺寸标签挤乱）。
    for (const ref of payload?.audio || []) {
        if (!ref?.filename) continue;
        const audio = document.createElement("audio");
        audio.controls = true; audio.preload = "metadata";
        audio.src = mediaUrl(ref);
        state.media.append(audio);
    }
    for (const [key, tag] of [["images", "img"], ["video", "video"]]) {
        for (const ref of payload?.[key] || []) {
            if (ref?.filename) addVisual(tag, ref);
        }
    }
    if (state.figures.length) {
        selectGalleryItem(state, state.figures.length > 1 ? null : 0);
        state.galleryResize.observe(state.media);
    }
}
/* 是否真正有可展示的数据：无 payload、空文本或仅默认提示都视为“未接入”。 */
function hasPreviewData(payload) {
    if (!payload) return false;
    if (["images", "audio", "video"].some((k) => payload[k]?.some((r) => r?.filename))) return true;
    const texts = Array.isArray(payload.texts) && payload.texts.length
        ? payload.texts : [payload.text];
    return texts.some((t) => {
        const s = String(t ?? "").trim();
        return s.length > 0 && s !== EMPTY_HINT;
    });
}
function setPreviewVisible(state, visible) {
    const { root, widget } = state;
    root.hidden = !visible;
    widget.hidden = !visible;
    if (widget.options) widget.options.hidden = !visible;
    // computeLayoutSize 覆盖函数依据 root.hidden 自动在 0 与原生高度间切换。
    widget.computedHeight = visible ? undefined : 0;
    if (visible && state._origLayout) {
        // 交还给原生实现（保留 this 绑定），由 DOM 内容决定高度。
        widget.computeLayoutSize = state._origLayout;
    }
}
function renderPreview(node, payload) {
    const state = node._jpaPreview;
    if (!state) return;
    state.payload = payload || null;
    const display = displayPayload(node);
    cancelAnimationFrame(state.imagePreviewFrame);
    state.imagePreviewFrame = null;
    state.imagePreviewPending = false;
    stopMedia(state);
    state.galleryResize.disconnect();
    state.media.replaceChildren();
    state.figures = [];
    state.galleryIndex = null;
    state.galleryClose.hidden = state.galleryNext.hidden = true;
    state.media.classList.remove("jpa-grid");
    state.media.style.gridTemplateColumns = state.media.style.gridTemplateRows = "";
    state.media.style.gap = state.media.style.gridAutoRows = "";
    state.text.replaceChildren();
    state.root.classList.remove("jpa-single");

    state.hasMedia = ["images", "audio", "video"].some((k) => display?.[k]?.some((r) => r?.filename));
    const show = hasPreviewData(display);
    setPreviewVisible(state, show);
    state.root.classList.toggle("jpa-has-media", state.hasMedia);
    if (show) {
        renderTexts(node, display);
        renderMedia(node, display);
    }
    applySettings(node);
    syncPorts(node);
    // 每次执行都重绘原生检查信息窗（显示接口/类型），并按数据调整节点高度。
    const check = node.widgets?.find((w) => w.name === CHECK_WIDGET);
    if (check) node.setDirtyCanvas?.(true, false);
    autoFitNode(node);
}

/* ==================== 原生检查信息窗 widget ==================== */
/* 用原生 button widget 画出长方形容器：居中文字（等待接入…/接口类型），末端独立齿轮按钮。
   矩形本体只读；仅末端正方形齿轮按钮响应点击/hover 打开设置面板。绘制走 canvas，非 DOM/CSS。 */
const CHECK_GEAR_INSET = 10;   // 齿轮中心距矩形右边框的距离

/* 齿轮中心（相对节点的图坐标）。 */
function checkGearCenter(node) {
    const check = node.widgets?.find((w) => w.name === CHECK_WIDGET);
    if (!check) return null;
    const width = check._jpaWidth || node.size[0] || 386;
    return {
        x: node.pos[0] + width - 10 - CHECK_GEAR_INSET,
        y: node.pos[1] + (check.y ?? 0) + (check.height ?? 20) / 2,
    };
}
/* 鼠标（相对节点坐标，或全局画布坐标 byGraph）是否命中齿轮正方形按钮。 */
function checkGearHit(node, pos, byGraph = false) {
    const c = checkGearCenter(node);
    if (!c) return false;
    const mx = byGraph ? pos[0] : node.pos[0] + pos[0];
    const my = byGraph ? pos[1] : node.pos[1] + pos[1];
    return Math.abs(mx - c.x) <= 11 && Math.abs(my - c.y) <= 11;
}

function createCheckWidget(node) {
    if (node.widgets?.some((w) => w.name === CHECK_WIDGET)) return;
    // 矩形是只读信息窗：不挂打开面板的回调。
    const check = node.addWidget("button", CHECK_WIDGET, "", null, { serialize: false });
    check.serialize = false;
    check._jpaWidth = 0;
    check._gearHover = false;

    check.drawWidget = function (ctx, opts) {
        const width = opts?.width ?? node.size[0] ?? 386;
        check._jpaWidth = width;
        const y = this.y, h = this.height, m = 10;
        // canvas 自绘原生矩形（背景 + 描边）；不调用 button 原生绘制，避免它画出
        // 缓存的 displayName「检查信息窗」标签与居中的类型文字重叠。
        ctx.fillStyle = this.background_color || "#2a2a2a";
        ctx.fillRect(m, y, width - m * 2, h);
        ctx.strokeStyle = "rgba(128,128,128,.45)";
        ctx.lineWidth = 1;
        ctx.strokeRect(m + 0.5, y + 0.5, width - m * 2 - 1, h - 1);
        let color = "#cfd0d2";
        try {
            const css = getComputedStyle(document.documentElement);
            color = css.getPropertyValue("--text-color").trim()
                || css.getPropertyValue("--p-text-color").trim() || "#cfd0d2";
        } catch (_) {}
        ctx.save();
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.font = "12px sans-serif";
        ctx.fillStyle = color;
        ctx.fillText(checkText(node), width / 2, y + h / 2 + 0.5, Math.max(40, width - m * 2 - 60));
        const c = checkGearCenter(node);
        if (c) drawGearButton(ctx, c.x - node.pos[0], c.y - node.pos[1], check._gearHover, color);
        ctx.restore();
    };
    // widget 区点击不会触发 node.onMouseDown，齿轮命中改挂在 widget 的新式 onPointerDown。
    check.onPointerDown = function (pointer, nd, canvas) {
        const e = pointer?.eDown || {};
        const gx = e.canvasX ?? app.canvas?.graph_mouse?.[0];
        const gy = e.canvasY ?? app.canvas?.graph_mouse?.[1];
        if (gx == null || gy == null) return false;
        if (checkGearHit(nd, [gx, gy], true)) {
            // safeOffsetX/Y 是事件相对 canvas 元素的像素坐标，加上元素页面位置即精确屏幕坐标；
            // 程序化调用（回归脚本）没有该字段时回退到几何换算。
            const rect = app.canvas?.canvas?.getBoundingClientRect?.();
            const sx = Number.isFinite(e.safeOffsetX) ? e.safeOffsetX + (rect?.left || 0)
                : Number.isFinite(e.clientX) ? e.clientX : null;
            const sy = Number.isFinite(e.safeOffsetY) ? e.safeOffsetY + (rect?.top || 0)
                : Number.isFinite(e.clientY) ? e.clientY : null;
            const screenRect = (sx != null && sy != null)
                ? { left: sx - 10, top: sy - 10, right: sx + 10, bottom: sy + 10, width: 20, height: 20 }
                : null;
            openSettings(nd, check, screenRect);
            return true;   // 消费事件，避免触发按钮自身点击态
        }
        return false;
    };
    check.computeSize = () => [0, 26];
    return check;
}

/* 齿轮按钮的图坐标 → 屏幕矩形，供设置面板定位（无点击事件时的兜底）。 */
function checkAnchorRect(node, widget) {
    const canvas = app.canvas;
    const scale = canvas?.ds?.scale ?? 1;
    const off = canvas?.ds?.offset ?? [0, 0];
    const c = checkGearCenter(node);
    const gx = c ? c.x : node.pos[0] + (widget?._jpaWidth || node.size[0] || 386) - 22;
    const gy = c ? c.y : node.pos[1] + (widget?.y ?? 0) + (widget?.height ?? 26) / 2;
    // LiteGraph: canvasX = clientX_rel / scale - offset ⇒ clientX_rel = (canvasX + offset) * scale。
    // offset 是「图坐标」单位，必须先相加再乘缩放；再叠加 canvas 元素自身的页面偏移。
    const rect = canvas?.canvas?.getBoundingClientRect?.();
    const sx = (gx + off[0]) * scale + (rect?.left || 0);
    const sy = (gy + off[1]) * scale + (rect?.top || 0);
    return { left: sx - 10, top: sy - 10, right: sx + 10, bottom: sy + 10, width: 20, height: 20 };
}

/* ==================== 创建 DOM widget ==================== */
function createPreview(node) {
    if (node._jpaPreview) return;
    addStyles();
    node.properties ??= {};
    const tw = node.widgets?.find((w) => w.name === TYPE_WIDGET);
    if (tw) {
        tw.options ??= {};
        tw.options.socketless = true;
        tw.type = "hidden"; tw.hidden = true;
        tw.computeSize = () => [0, 0];
        tw.draw = () => {};
        tw.mouse = () => false;
    }
    node.serialize_widgets = true;

    const root = el("div", "jpa-root");
    root.tabIndex = -1;
    const body = el("div", "jpa-body");
    const media = el("div", "jpa-media");
    const text = el("pre", "jpa-text");
    const galleryClose = el("button", "jpa-gallery-btn jpa-gallery-close", "×");
    galleryClose.type = "button"; galleryClose.title = "返回缩略图";
    const galleryNext = el("button", "jpa-gallery-btn jpa-gallery-index");
    galleryNext.type = "button"; galleryNext.title = "下一张（← / → 切换）";
    body.append(media, text, galleryClose, galleryNext);
    root.append(body);
    // 默认隐藏预览区：没有数据时不显示任何文本框 / 媒体。
    root.hidden = true;

    // ComfyUI 1.59.x：右侧属性面板把面板宽度写进共享 widget.width，画布 DOM widget 跟着被挤。
    // 守卫吞掉面板写入，宽度恒回节点宽（与未选中时的官方行为一致）。
    const guardDomW = (x) => {
      try { Object.defineProperty(x, "width", { get: () => node.size[0], set() {}, configurable: true, enumerable: true }); } catch (e) {}
      return x;
    };
    const widget = guardDomW(node.addDOMWidget("jpa_preview", "jpa_view", root, {
        serialize: false, hideOnZoom: false, getMinHeight: () => 0,
        getMaxHeight: () => undefined,
        surfaces: { canvas: "shown", vueNode: "shown", panel: "never" },
    }), node);
    if (widget?.visibility?.surfaces) {
        widget.visibility.surfaces.canvas = "shown";
        widget.visibility.surfaces.panel = "never";
        widget.visibility.surfaces.vueNode = "shown";
    }
    widget.serialize = false;
    widget.options ??= {};
    widget.options.minNodeSize = [300, 96];
    // 默认零高度：预览区在接入数据前不占节点空间。
    widget.hidden = true;
    if (widget.options) widget.options.hidden = true;
    widget.computedHeight = 0;

    const state = {
        node, root, body, media, text, widget, galleryClose, galleryNext,
        figures: [], galleryIndex: null, imagePreviewFrame: null,
        imagePreviewPending: false, contextMedia: null, payload: null, hasMedia: false,
        _origLayout: widget.computeLayoutSize?.bind(widget),
    };
    // 默认零高度：预览区在接入数据前不占节点空间。
    widget.computeLayoutSize = function (height) {
        if (root.hidden) return [0, 0];
        const orig = state._origLayout;
        return orig ? orig(height) : [height, height];
    };

    // LiteGraph 在实例上挂了 onResize 事件分发器，原型覆盖会被它遮蔽；
    // 因此在这里包住实例方法。高度完全交给用户拖拽：文本 / 信息类的文本框
    // 由 CSS（.jpa-text / .jpa-block-wrap 填满）跟随节点高度，不会留下空白。
    // 媒体类沿用只钳最小的原行为，避免把画面压没。
    if (!node._jpaResizeWrapped) {
        const origResize = node.onResize;
        node.onResize = function (size) {
            // setSize 会再次回调 onResize；加闸门杜绝任何形式的重入。
            if (this._jpaResizing) return origResize?.apply(this, arguments);
            this._jpaResizing = true;
            try {
                const result = origResize?.apply(this, arguments);
                const payload = displayPayload(this);
                const hasMedia = ["images", "audio", "video"].some(
                    (k) => payload?.[k]?.some((r) => r?.filename));
                if (hasMedia && this.size) {
                    // 注意：LiteGraph 的 node.size 是类数组对象而非真数组，不能用 Array.isArray 判断。
                    const min = desiredNodeHeight(this);
                    if (this.size[1] < min) {
                        this.setSize([this.size[0], min]);
                        this.setDirtyCanvas?.(true, true);
                    }
                }
                return result;
            } finally {
                this._jpaResizing = false;
            }
        };
        node._jpaResizeWrapped = true;
    }

    state.flash = (target, label, err) => flash(state, target, label, err);
    state.galleryResize = new ResizeObserver(() => {
        layoutGallery(state); layoutDimensions(state); revealImagePreview(state);
    });
    node._jpaPreview = state;

    const openFigure = (e) => {
        if (state.galleryIndex !== null || state.figures.length < 2) return;
        const idx = state.figures.indexOf(e.target.closest("figure"));
        if (idx < 0) return;
        selectGalleryItem(state, idx);
        root.focus({ preventScroll: true });
    };
    media.addEventListener("click", (e) => { if (e.target.closest("video")) openFigure(e); });
    galleryClose.addEventListener("click", () => { selectGalleryItem(state, null); root.focus({ preventScroll: true }); });
    galleryNext.addEventListener("click", () => {
        selectGalleryItem(state, (state.galleryIndex + 1) % state.figures.length);
        root.focus({ preventScroll: true });
    });
    root.addEventListener("keydown", (e) => {
        if (state.galleryIndex === null || state.figures.length < 2 || e.ctrlKey || e.metaKey || e.altKey) return;
        if (!["ArrowLeft", "ArrowRight", "Escape"].includes(e.key)) return;
        e.preventDefault(); e.stopPropagation();
        selectGalleryItem(state, e.key === "Escape" ? null
            : (state.galleryIndex + (e.key === "ArrowLeft" ? -1 : 1) + state.figures.length) % state.figures.length);
    }, true);

    const overInteractive = (e) => !!e.target.closest("button,input,textarea,select,.jpa-gallery-btn,audio,video");
    const overMedia = (e) => !!e.target.closest(".jpa-media,img,figure,.jpa-visual");
    const overText = (e) => !!e.target.closest(".jpa-text");
    root.addEventListener("wheel", (e) => {
        if (state.text.offsetParent === null) return;
        if (overMedia(e) && !overText(e)) return;
        if (body.scrollHeight <= body.clientHeight + 1) return;
        if (e.ctrlKey || e.metaKey) return;
        const atTop = body.scrollTop <= 0;
        const atBottom = body.scrollTop + body.clientHeight >= body.scrollHeight - 1;
        if ((e.deltaY > 0 && atBottom) || (e.deltaY < 0 && atTop)) return;
        e.stopImmediatePropagation(); e.preventDefault();
        body.scrollTop += e.deltaY;
    }, { capture: true, passive: false });

    installPointerBridge(root, {
        getWidget: () => widget,
        shouldForwardLeft: (e) => overMedia(e) || (!overInteractive(e) && !overText(e)),
        onTap: openFigure,
    });

    root.addEventListener("contextmenu", (e) => {
        let target = e.target.closest("img,video,audio");
        if (!target || !state.media.contains(target)) {
            if (state.galleryIndex !== null && state.figures[state.galleryIndex]) {
                target = state.figures[state.galleryIndex].querySelector("img,video");
            } else if (!state.figures.length) {
                target = state.media.querySelector("audio,video");
            } else target = null;
        }
        state.contextMedia = target;
        e.preventDefault(); e.stopPropagation();
        app.canvas?.adjustMouseEvent?.(e);
        app.canvas?.processContextMenu?.(node, e);
    });
    for (const name of ["click", "dblclick"]) {
        root.addEventListener(name, (e) => { if (!overMedia(e) && !overText(e)) e.stopPropagation(); });
    }
    renderPreview(node, node.properties?.[UI_KEY]);
}

/* ==================== 注册 ==================== */
app.registerExtension({
    name: "josia.lab.preview_all",
    async setup() { installConnectionMenuEntry(app.canvas); },
    async beforeRegisterNodeDef(nodeType, nodeData) {
        installConnectionMenuEntry(app.canvas);
        if (nodeData.name !== NODE_TYPE) return;

        if (nodeData.input?.required?.[TYPE_WIDGET]?.[1]) {
            nodeData.input.required[TYPE_WIDGET][1].socketless = true;
        }
        const addInput = nodeType.prototype.addInput;
        nodeType.prototype.addInput = function (name) {
            if (name === TYPE_WIDGET) return null;
            return addInput.apply(this, arguments);
        };

        const created = nodeType.prototype.onNodeCreated;
        nodeType.prototype.onNodeCreated = function () {
            const result = created?.apply(this, arguments);
            // 检查信息窗在上（只读信息 + 末端齿轮），复制信息按钮在其下。
            createCheckWidget(this);
            if (!this.widgets?.some((w) => w.name === "📋 复制信息")) {
                const infoWidget = this.addWidget(
                    "button", "📋 复制信息", null,
                    () => copyAllInfo(this, infoWidget),
                    { serialize: false },
                );
                infoWidget.name = "📋 复制信息";
            }
            createPreview(this);
            this.setSize([386, 86]); // 默认：宽度加长、高度压到最短；执行后按数据自动调整
            requestAnimationFrame(() => { syncPorts(this); syncModelInfo(this); });
            return result;
        };

        const configured = nodeType.prototype.onConfigure;
        nodeType.prototype.onConfigure = function () {
            const result = configured?.apply(this, arguments);
            for (let i = (this.inputs?.length || 0) - 1; i >= 0; i--) {
                if (this.inputs[i].name === TYPE_WIDGET) this.removeInput(i);
            }
            createCheckWidget(this);
            createPreview(this);
            renderPreview(this, this.properties?.[UI_KEY]);
            // 保持顺序：检查信息窗 → 复制信息 → 预览
            const cw = this.widgets?.find((w) => w.name === CHECK_WIDGET);
            const iw = this.widgets?.find((w) => w.name === "📋 复制信息");
            if (cw && iw && this.widgets.indexOf(cw) > this.widgets.indexOf(iw)) {
                this.widgets.splice(this.widgets.indexOf(cw), 1);
                this.widgets.splice(this.widgets.indexOf(iw), 0, cw);
            }
            requestAnimationFrame(() => { syncPorts(this); syncModelInfo(this); });
            return result;
        };

        const connected = nodeType.prototype.onConnectionsChange;
        nodeType.prototype.onConnectionsChange = function () {
            const result = connected?.apply(this, arguments);
            requestAnimationFrame(() => { syncPorts(this); syncModelInfo(this); });
            return result;
        };

        const executed = nodeType.prototype.onExecuted;
        nodeType.prototype.onExecuted = function (message) {
            const result = executed?.apply(this, arguments);
            const values = message?.[UI_KEY];
            if (!values?.length) return result;
            const payload = values.length > 1 ? {
                type: values.every((v) => v.type === values[0].type) ? values[0].type : "ANY",
                text: values.map((v) => v.text).join("\n\n"),
                texts: values.flatMap((v) => v.texts?.length ? v.texts : [v.text]),
                is_list: values.some((v) => v.is_list),
                images: values.flatMap((v) => v.images || []),
                audio: values.flatMap((v) => v.audio || []),
                video: values.flatMap((v) => v.video || []),
            } : values[0];
            createPreview(this);
            this.properties[UI_KEY] = payload;
            renderPreview(this, payload); // 每次执行按数据自动调整节点高度
            return result;
        };

        const moved = nodeType.prototype.onMouseMove;
        nodeType.prototype.onMouseMove = function (e, pos, canvas) {
            const check = this.widgets?.find((w) => w.name === CHECK_WIDGET);
            if (check) {
                const over = checkGearHit(this, pos);
                if (over !== check._gearHover) {
                    check._gearHover = over;
                    this.setDirtyCanvas?.(true, false);
                }
            }
            return moved?.apply(this, arguments);
        };
        const leftNode = nodeType.prototype.onMouseLeave;
        nodeType.prototype.onMouseLeave = function () {
            const check = this.widgets?.find((w) => w.name === CHECK_WIDGET);
            if (check?._gearHover) { check._gearHover = false; this.setDirtyCanvas?.(true, false); }
            return leftNode?.apply(this, arguments);
        };

        const entered = nodeType.prototype.onMouseEnter;
        nodeType.prototype.onMouseEnter = function () {
            this._jpaPreview?.root.classList.add("jpa-hover");
            // 用户在加载器上切换模型文件后，鼠标移回本节点即刷新只读信息。
            syncModelInfo(this);
            return entered?.apply(this, arguments);
        };
        const left = nodeType.prototype.onMouseLeave;
        nodeType.prototype.onMouseLeave = function () {
            this._jpaPreview?.root.classList.remove("jpa-hover");
            return left?.apply(this, arguments);
        };

        const menu = nodeType.prototype.getExtraMenuOptions;
        nodeType.prototype.getExtraMenuOptions = function (canvas, options) {
            const result = menu?.apply(this, arguments);
            const st = this._jpaPreview;
            if (st?.contextMedia) {
                const kind = mediaKindOf(st.contextMedia);
                const copyLabel = kind === "image" ? "复制图像"
                    : kind === "video" ? "复制视频地址" : "复制音频地址";
                const saveLabel = kind === "image" ? "保存图像"
                    : kind === "video" ? "保存视频" : "保存音频";
                options.push(
                    { content: copyLabel, callback: () => copyMediaToClipboard(st) },
                    { content: saveLabel, callback: () => saveMediaToDisk(st) },
                );
            }
            return result;
        };

        const removed = nodeType.prototype.onRemoved;
        nodeType.prototype.onRemoved = function () {
            const st = this._jpaPreview;
            if (st) {
                cancelAnimationFrame(st.imagePreviewFrame);
                stopMedia(st);
                st.galleryResize.disconnect();
                this._jpaSettingsPanel?.close();
                st.root.remove();
                this._jpaPreview = null;
            }
            return removed?.apply(this, arguments);
        };
    },
});
