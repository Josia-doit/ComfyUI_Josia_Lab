"""Josia预览万物 —— 任意类型输入的通用预览节点。

设计要点：
- 输入用通配符 AnyType("*")，VALIDATE_INPUTS 放行，任何端口的线都能接入。
- 隐藏 widget `jpa_input_type` 记录上游声明类型，前端连线时同步端口显示。
- 后端按实际值推断类型并把数据转成可预览资源（PNG/WAV/MP4 临时文件），
  通过 UI 消息 `josia_preview_all` 推给前端 DOM widget 渲染。
- 文本类数据拆成 texts 数组：普通串 1 项、列表/dict 每项一块，
  前端为每个文本框单独渲染复制按钮。
- 无法直接预览的对象（VAE / Latent / 模型 / CLIP 等）提取简短可读信息，
  以单块多行文本展示，仍原样透传。
- OUTPUT_NODE + 原样透传：有下游时按需执行，无下游时主动展示。
- 视频预览编码走 comfy_api 新接口，失败不影响数据透传。
"""
import logging
import os
import uuid
import wave
from collections.abc import Mapping

import numpy as np
import torch
from PIL import Image

import folder_paths
import nodes
from comfy_api.latest import Input, Types
from comfy_execution.graph_utils import is_link
from server import PromptServer


class AnyType(str):
    """与任何类型比较都相等，用于通过 ComfyUI 的连线类型校验。"""
    def __ne__(self, value):
        return False

    def __eq__(self, value):
        return True


ANY = AnyType("*")
NODE_TYPE = "JosiaPreviewAll"
NODE_DISPLAY_NAME = "Josia预览万物"
UI_KEY = "josia_preview_all"

# 无输入时的占位提示，前端据此隐藏预览区，仅在检查信息窗显示。
EMPTY_HINT = "等待接入…"

# 有专门可视化通道的类型；其余交给 describe_object 提取可读信息。
PREVIEW_KINDS = frozenset({
    "IMAGE", "MASK", "AUDIO", "VIDEO",
    "STRING", "TEXT", "INT", "FLOAT", "BOOLEAN",
})

# 类型 → 简短中文标签，用于对象信息首行。
KIND_LABELS = {
    "VAE": "VAE 模型", "LATENT": "Latent 潜变量", "MODEL": "模型",
    "CLIP": "CLIP 文本编码器", "CONDITIONING": "条件", "CONTROL_NET": "ControlNet",
    "TEXT_ENCODER": "文本编码器", "UPSCALER": "放大模型", "GLIGEN": "GLIGEN",
    "SIGMAS": "Sigma 调度", "SIGMA": "Sigma",
}

# dtype 文本里的 torch. 前缀统一去掉，读起来更清爽。
_DTYPE_PREFIX = "torch."


def select_display_targets(request):
    """有下游连接的预览节点是依赖，不应再当作独立执行根节点。"""
    prompt = request.get("prompt", {})
    displays = {node_id for node_id, node in prompt.items()
                if node.get("class_type") == NODE_TYPE}
    if not displays:
        return request
    referenced = {
        value[0]
        for node in prompt.values()
        for value in node.get("inputs", {}).values()
        if is_link(value)
    }
    passive = displays & referenced
    if not passive:
        return request
    targets = request.get("partial_execution_targets")
    if targets is None:
        targets = [
            node_id for node_id, node in prompt.items()
            if getattr(nodes.NODE_CLASS_MAPPINGS.get(node.get("class_type")),
                       "OUTPUT_NODE", False) is True
        ]
    request["partial_execution_targets"] = [
        node_id for node_id in targets if str(node_id) not in passive
    ]
    return request


def dtype_text(value):
    """torch.float16 → float16；兼容列表（working_dtypes）。"""
    if isinstance(value, (list, tuple)):
        return ", ".join(dtype_text(item) for item in value)
    return str(value).replace(_DTYPE_PREFIX, "")


def short_text(value, limit=80):
    """把值压成一行短文本，用于对象属性的简短显示。"""
    if torch.is_tensor(value):
        result = f"Tensor{list(value.shape)} {dtype_text(value.dtype)}"
    elif isinstance(value, (tuple, list)):
        result = ("×".join(str(x) for x in value)
                  if all(isinstance(x, (int, float)) for x in value) else str(value))
    elif isinstance(value, (str, int, float, bool)) or value is None:
        result = str(value)
    else:
        result = type(value).__name__
    result = result.replace("\n", " ").strip()
    return result[:limit] + ("…" if len(result) > limit else "")


def class_name(value):
    cls = type(value)
    return cls.__qualname__ or cls.__name__


def describe(value, depth=0, seen=None):
    """把任意值压成一段可读文本（含循环引用检测、深度/条目截断）。"""
    if isinstance(value, str):
        return value if depth == 0 else repr(value[:500])
    if value is None or isinstance(value, (bool, int, float)):
        return str(value)
    if torch.is_tensor(value):
        return f"Tensor(shape={list(value.shape)}, dtype={dtype_text(value.dtype)}, device={value.device})"
    if isinstance(value, np.ndarray):
        return f"ndarray(shape={list(value.shape)}, dtype={value.dtype})"
    if isinstance(value, (Mapping, list, tuple, set)):
        seen = set() if seen is None else seen
        if id(value) in seen:
            return "<循环引用>"
        if depth >= 3:
            return f"{type(value).__name__}({len(value)} 项)"
        seen.add(id(value))
        lines = []
        entries = value.items() if isinstance(value, Mapping) else enumerate(value)
        for index, (key, item) in enumerate(entries):
            if index == 8:
                lines.append(f"… 其余 {len(value) - 8} 项")
                break
            lines.append(f"{key}: {describe(item, depth + 1, seen)}")
        seen.remove(id(value))
        return f"{type(value).__name__}({len(value)} 项)\n" + "\n".join(lines)
    return f"{type(value).__module__}.{class_name(value)}"


def _block_item(item, depth, seen):
    """文本列表里的字符串项保留原文，其余交给 describe。"""
    return item if isinstance(item, str) else describe(item, depth, seen)


def describe_blocks(value, depth=0, seen=None):
    """把文本类输入展开成若干文本框：字符串 1 块，list/dict 每项 1 块。"""
    if isinstance(value, str):
        return [value]
    if value is None or isinstance(value, (bool, int, float)):
        return [str(value)]
    if isinstance(value, (Mapping, list, tuple, set)):
        local_seen = set() if seen is None else seen
        if id(value) in local_seen:
            return ["<循环引用>"]
        local_seen.add(id(value))
        if not value:
            result = [f"{type(value).__name__}(空)"]
        else:
            result = []
            entries = value.items() if isinstance(value, Mapping) else enumerate(value)
            for key, item in entries:
                text = _block_item(item, depth + 1, local_seen)
                result.append(f"{key}: {text}" if isinstance(value, Mapping) else text)
        local_seen.discard(id(value))
        return result
    return [describe(value)]


def object_info_lines(value, kind):
    """为无法直接预览的对象提取简短可读信息，返回若干行文本。

    只读取安全的标量/小结构属性，绝不触发模型加载、解码或大张量运算。
    """
    kind = str(kind or "").upper()
    lines = []

    if kind == "VAE" or (hasattr(value, "latent_channels") and hasattr(value, "first_stage_model")):
        lines.append(f"{KIND_LABELS['VAE']} · {class_name(value)}")
        name = getattr(value, "name", None)
        if name:
            lines.append(f"名称: {short_text(name)}")
        arch = getattr(value, "first_stage_model", None)
        if arch is not None:
            lines.append(f"架构: {class_name(arch)}")
        channels = getattr(value, "latent_channels", None)
        dim = getattr(value, "latent_dim", None)
        if channels is not None:
            lines.append(f"Latent 通道: {channels}" + (f" · 维度 {dim}" if dim is not None else ""))
        ratio = getattr(value, "downscale_ratio", None)
        if ratio is not None and not callable(ratio):
            lines.append(f"下采样倍率: {short_text(ratio)}")
        dtype = getattr(value, "vae_dtype", None)
        if dtype is not None:
            lines.append(f"权重精度: {dtype_text(dtype)}")
        working = getattr(value, "working_dtypes", None)
        if working:
            lines.append(f"可用精度: {dtype_text(working)}")
        device = getattr(value, "device", None)
        if device is not None:
            lines.append(f"设备: {device}")
        size = getattr(value, "size", None)
        if isinstance(size, (int, float)) and size > 0:
            lines.append(f"模型占用 ≈ {size / 1024 / 1024:.0f} MB")

    elif kind == "LATENT" or (isinstance(value, Mapping) and "samples" in value):
        lines.append(f"{KIND_LABELS['LATENT']} · {class_name(value)}")
        samples = value.get("samples") if isinstance(value, Mapping) else None
        if torch.is_tensor(samples):
            shape = list(samples.shape)
            lines.append(f"形状: {shape} · {dtype_text(samples.dtype)}")
            lines.append(f"设备: {samples.device}")
            if len(shape) >= 4:
                batch, channels = shape[0], shape[1]
                height, width = shape[-2], shape[-1]
                lines.append(f"批量 {batch} · 通道 {channels} · 空间 {height}×{width}")
                lines.append(f"还原像素约 {height * 8}×{width * 8}（按 8× 缩放估算）")
            if len(shape) == 5:
                lines.append(f"帧数: {shape[2]}")
        extras = [key for key in value if key != "samples"] if isinstance(value, Mapping) else []
        if extras:
            lines.append(f"其他字段: {', '.join(str(k) for k in extras[:8])}")

    elif kind == "MODEL" or class_name(value) == "ModelPatcher":
        lines.append(f"{KIND_LABELS['MODEL']} · {class_name(value)}")
        inner = getattr(value, "model", None)
        if inner is not None:
            lines.append(f"底层模型: {class_name(inner)}")
        device = getattr(value, "load_device", None)
        if device is not None:
            lines.append(f"加载设备: {device}")

    elif kind == "CLIP" or (hasattr(value, "tokenizer") and hasattr(value, "cond_stage_model")):
        lines.append(f"{KIND_LABELS['CLIP']} · {class_name(value)}")
        for attr in ("tokenizer", "cond_stage_model"):
            obj = getattr(value, attr, None)
            if obj is not None:
                lines.append(f"{attr}: {class_name(obj)}")

    elif kind == "CONDITIONING" and isinstance(value, (list, tuple)):
        lines.append(f"{KIND_LABELS['CONDITIONING']} · {len(value)} 组")
        for index, item in enumerate(value[:3]):
            if isinstance(item, (list, tuple)) and item and isinstance(item[0], Mapping):
                keys = ", ".join(str(k) for k in item[0])
                lines.append(f"第 {index + 1} 组: {keys}")
        if len(value) > 3:
            lines.append(f"… 其余 {len(value) - 3} 组")

    elif kind in ("SIGMAS", "SIGMA"):
        # SIGMAS 是一维浮点张量（采样噪声调度）：列出真实数值，不再只报类名。
        if torch.is_tensor(value):
            flat = value.detach().to(device="cpu", dtype=torch.float32).reshape(-1)
            count = flat.numel()
        elif isinstance(value, (list, tuple)):
            flat, count = value, len(value)
        else:
            flat, count = (), 0
        head = f"{KIND_LABELS[kind]} · {count} 级"
        if torch.is_tensor(value):
            head += f" · {dtype_text(value.dtype)}"
        lines.append(head)
        shown = min(count, 80)
        try:
            vals = [float(x) for x in flat[:shown]]
        except Exception:
            vals = []
        for i in range(0, len(vals), 8):
            lines.append("  " + "  ".join(f"{v:.6g}" for v in vals[i:i + 8]))
        if count > shown:
            lines.append(f"… 其余 {count - shown} 级")

    else:
        lines.append(f"{KIND_LABELS.get(kind, kind or '未知')} · {class_name(value)}")
        attrs = []
        data = getattr(value, "__dict__", None)
        if isinstance(data, dict):
            for key, item in data.items():
                if item is None or isinstance(item, (bool, int, float, str)):
                    attrs.append(f"{key}: {short_text(item, 40)}")
                elif isinstance(item, (tuple, list)) and all(
                        isinstance(x, (int, float)) for x in item):
                    attrs.append(f"{key}: {short_text(item, 40)}")
        lines.extend(attrs[:8])
        if len(attrs) > 8:
            lines.append(f"… 其余 {len(attrs) - 8} 项属性")

    return lines[:14]


def input_type(value, declared):
    """优先用上游声明的具体类型，否则按实际值推断。"""
    declared = str(declared or "ANY").upper()
    if declared not in ("ANY", "*"):
        return declared
    if isinstance(value, Input.Video):
        return "VIDEO"
    if isinstance(value, Mapping):
        if "waveform" in value and "sample_rate" in value:
            return "AUDIO"
        if "samples" in value:
            return "LATENT"
    if torch.is_tensor(value):
        if value.ndim == 4 and value.shape[-1] in (1, 3, 4):
            return "IMAGE"
        if value.ndim in (2, 3):
            return "MASK"
    for cls, name in ((bool, "BOOLEAN"), (int, "INT"), (float, "FLOAT"), (str, "STRING")):
        if isinstance(value, cls):
            return name
    if isinstance(value, (list, tuple)):
        return "STRING"
    if hasattr(value, "latent_channels") and hasattr(value, "first_stage_model"):
        return "VAE"
    if class_name(value) == "ModelPatcher":
        return "MODEL"
    if hasattr(value, "tokenizer") and hasattr(value, "cond_stage_model"):
        return "CLIP"
    return "ANY"


# 预览万物：只读模型文件头，不把权重载入显存。
# key = 前端传来的模型类别；value = ComfyUI 模型目录名（folder_paths 白名单）。
MODEL_FOLDERS = {
    "checkpoint": "checkpoints", "ckpt": "checkpoints",
    "vae": "vae", "vae_approx": "vae_approx",
    "unet": "diffusion_models", "diffusion_model": "diffusion_models",
    "clip": "text_encoders", "text_encoder": "text_encoders", "clip_vision": "clip_vision",
    "lora": "loras", "controlnet": "controlnet", "t2i_adapter": "controlnet",
    "style_model": "style_models", "gligen": "gligen",
    "upscale_model": "upscale_models", "embedding": "embeddings",
    "hypernetwork": "hypernetworks", "model_patch": "model_patches",
    "audio_encoder": "audio_encoders", "detection": "detection",
}
_ALLOWED_MODEL_EXT = (".safetensors", ".ckpt", ".bin", ".pt", ".pth", ".gguf")


def inspect_model_file(folder, filename):
    """只读模型文件头返回元信息，绝不加载权重 / 不占显存。

    safetensors：safe_open 仅解析 header，enumerate 张量的 shape/dtype，按元素数估算参数量。
    传统 .ckpt/.bin：不载入张量，仅返回文件大小等基础信息。
    """
    full = folder_paths.get_full_path(folder, filename)
    if not full or not os.path.isfile(full):
        raise FileNotFoundError(f"找不到模型文件: {filename}")
    stat = os.stat(full)
    info = {
        "filename": filename,
        "folder": folder,
        "size": stat.st_size,
        "ext": os.path.splitext(filename)[1].lower(),
        "source": "header" if info_is_safetensors(filename) else "stat",
    }
    if not info_is_safetensors(filename):
        return info
    from safetensors import safe_open
    with safe_open(full, framework="pt", device="cpu") as handle:
        metadata = dict(handle.metadata() or {})
        keys = list(handle.keys())
        tensors = []
        total_params = 0
        dtypes = {}
        for key in keys[:4096]:
            try:
                shape = handle.get_slice(key).get_shape()
            except Exception:
                continue
            count = 1
            for dim in shape:
                count *= int(dim)
            total_params += count
            dtype = str(handle.get_slice(key).get_dtype())
            dtypes[dtype] = dtypes.get(dtype, 0) + 1
            if len(tensors) < 24:
                tensors.append({"name": key, "shape": [int(d) for d in shape], "dtype": dtype, "params": count})
        info.update({
            "metadata": metadata,
            "tensor_count": len(keys),
            "total_params": total_params,
            "dtypes": dtypes,
            "tensors": tensors,
            "truncated": len(keys) > 4096,
        })
    return info


def info_is_safetensors(filename):
    return str(filename).lower().endswith(".safetensors")


def install_model_info_route():
    from aiohttp import web

    @PromptServer.instance.routes.post("/josia_preview_all/model_info")
    async def _jpa_model_info(req):
        try:
            body = await req.json()
        except Exception:
            return web.json_response({"error": "invalid json"}, status=400)
        folder_key = str(body.get("folder", "")).strip().lower()
        filename = os.path.basename(str(body.get("filename", "")).strip())
        folder = MODEL_FOLDERS.get(folder_key)
        if not folder:
            return web.json_response({"error": "unknown model category"}, status=400)
        if not filename or filename in (".", "..") or not filename.lower().endswith(_ALLOWED_MODEL_EXT):
            return web.json_response({"error": "unsupported model file"}, status=400)
        try:
            info = inspect_model_file(folder, filename)
            return web.json_response(info)
        except FileNotFoundError as e:
            return web.json_response({"error": str(e)}, status=404)
        except Exception as e:
            logging.warning("[JosiaLab] 预览万物读取模型头失败: %s", e)
            return web.json_response({"error": str(e)}, status=500)


def temp_file(extension):
    directory = folder_paths.get_temp_directory()
    os.makedirs(directory, exist_ok=True)
    filename = f"josia_preview_{uuid.uuid4().hex}.{extension}"
    return os.path.join(directory, filename), {
        "filename": filename, "subfolder": "", "type": "temp",
    }


def preview_images(value, kind):
    if not torch.is_tensor(value):
        raise TypeError("图像/遮罩输入不是 Tensor")
    if kind == "MASK":
        images = value.unsqueeze(0) if value.ndim == 2 else value
        if images.ndim != 3:
            raise ValueError("遮罩应为 [B,H,W] 或 [H,W]")
    else:
        images = value.unsqueeze(0) if value.ndim == 3 else value
        if images.ndim != 4 or images.shape[-1] not in (1, 3, 4):
            raise ValueError("图像应为 [B,H,W,C]")
    results = []
    for image in images:
        pixels = np.clip(255. * image.cpu().numpy(), 0, 255).astype(np.uint8)
        if pixels.ndim == 3 and pixels.shape[-1] == 1:
            pixels = pixels[..., 0]
        path, reference = temp_file("png")
        Image.fromarray(pixels).save(path, compress_level=1)
        results.append(reference)
    return results


def preview_audio(value):
    waveform = value["waveform"]
    sample_rate = int(value["sample_rate"])
    if not torch.is_tensor(waveform) or sample_rate <= 0:
        raise ValueError("音频需要有效的 waveform 和 sample_rate")
    if waveform.ndim == 1:
        waveform = waveform[None, None, :]
    elif waveform.ndim == 2:
        waveform = waveform[None, ...]
    if waveform.ndim != 3:
        raise ValueError("音频波形应为 [B,C,T]")
    results = []
    for item in waveform:
        samples = item.detach().float().cpu().numpy().T
        samples = np.nan_to_num(samples, nan=0.0, posinf=1.0, neginf=-1.0)
        samples = (np.clip(samples, -1, 1) * 32767).astype("<i2")
        path, reference = temp_file("wav")
        with wave.open(path, "wb") as output:
            output.setnchannels(item.shape[0])
            output.setsampwidth(2)
            output.setframerate(sample_rate)
            output.writeframes(samples.tobytes())
        results.append(reference)
    return results


class JosiaPreviewAll:
    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "jpa_input_type": ("STRING", {
                    "default": "ANY", "hidden": True, "socketless": True,
                }),
            },
            "optional": {"Any": (ANY,)},
            "hidden": {"prompt": "PROMPT", "unique_id": "UNIQUE_ID"},
        }

    RETURN_TYPES = (ANY,)
    RETURN_NAMES = ("Any",)
    FUNCTION = "preview"
    CATEGORY = "⚡️Josia实验区"
    OUTPUT_NODE = True
    DESCRIPTION = "预览任意输入（文本/列表/元数据/图像/视频/音频），不支持预览的数据显示可读信息，并原样透传。"
    # 搜索别名：让节点查找器里用中英文名/拼音/功能词都能命中并靠前。
    SEARCH_ALIASES = [
        "预览万物", "预览任意", "万能预览", "展示任意", "预览所有",
        "PreviewAll", "DisplayAny", "PreviewAny", "AnyPreview",
        "yulanwanwu", "yulan", "wanleng",
        "文本", "图片", "视频", "音频", "元数据", "text", "image", "video", "audio",
    ]

    @classmethod
    def VALIDATE_INPUTS(cls, input_types):
        return True

    @staticmethod
    def declared_type(prompt, unique_id, fallback):
        """从链路源头取上游声明类型，保证 VIDEO/AUDIO/VAE 等不被实际值误判。"""
        if not prompt or unique_id not in prompt:
            return fallback
        source = prompt[unique_id].get("inputs", {}).get("Any")
        if not is_link(source) or source[0] not in prompt:
            return fallback
        source_class = nodes.NODE_CLASS_MAPPINGS.get(prompt[source[0]]["class_type"])
        output_types = getattr(source_class, "RETURN_TYPES", ())
        if (source[1] < len(output_types)
                and str(output_types[source[1]]) not in ("*", "ANY", "COMFY_MATCHTYPE_V3")):
            return output_types[source[1]]
        return fallback

    def preview(self, Any=None, jpa_input_type="ANY", prompt=None, unique_id=None):
        kind = input_type(Any, self.declared_type(prompt, unique_id, jpa_input_type))

        # 无输入：给出规范提示，而非 "None"。
        if Any is None:
            blocks = [EMPTY_HINT]
        elif kind in PREVIEW_KINDS:
            blocks = describe_blocks(Any)
        else:
            blocks = ["\n".join(object_info_lines(Any, kind))]

        payload = {
            "type": kind,
            "text": "\n\n".join(blocks),
            "texts": blocks,
            # 列表 / 字典每项独占一个文本框；纯字符串即使含换行也只有一块。
            "is_list": isinstance(Any, (Mapping, list, tuple, set)),
            "images": [], "audio": [], "video": [],
        }
        if Any is not None:
            try:
                if kind in ("IMAGE", "MASK"):
                    payload["images"] = preview_images(Any, kind)
                elif kind == "AUDIO":
                    payload["audio"] = preview_audio(Any)
                elif kind == "VIDEO" and isinstance(Any, Input.Video):
                    path, reference = temp_file("mp4")
                    Any.save_to(path, format=Types.VideoContainer.MP4, codec=Types.VideoCodec.H264)
                    payload["video"] = [reference]
                elif kind == "VIDEO":
                    payload["text"] += "\n该视频格式不支持直接预览，已保留原始数据透传。"
            except Exception as error:
                # 预览是附加能力，转换失败不得阻断数据透传。
                logging.warning("[JosiaLab] 预览万物预览失败: %s", error)
                payload["text"] += f"\n预览失败（仍原样透传）：{error}"
        return {"ui": {UI_KEY: [payload]}, "result": (Any,)}


NODE_CLASS_MAPPINGS = {NODE_TYPE: JosiaPreviewAll}
NODE_DISPLAY_NAME_MAPPINGS = {NODE_TYPE: NODE_DISPLAY_NAME}

PromptServer.instance.add_on_prompt_handler(select_display_targets)
install_model_info_route()
