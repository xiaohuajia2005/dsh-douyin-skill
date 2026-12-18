"""本机 Whisper 转写入口（优先 GPU，失败回退 CPU），不读取服务凭据或用户其他文件。"""
import importlib.util
import json
import os
from pathlib import Path
import sys
import sysconfig

if "--probe" in sys.argv:
    selected = sys.argv[sys.argv.index("--model") + 1] if "--model" in sys.argv else "tiny"
    models_dir = Path(sys.argv[sys.argv.index("--models-dir") + 1]) if "--models-dir" in sys.argv else Path(__file__).parent / ".models"
    cache = models_dir / ("models--Systran--faster-whisper-" + selected) / "snapshots"
    cached = any((directory / "model.bin").is_file() and (directory / "tokenizer.json").is_file() for directory in cache.glob("*"))
    dependency = importlib.util.find_spec("faster_whisper") is not None
    print(json.dumps({"available": dependency and cached, "dependencyAvailable": dependency, "modelCached": cached}))
    raise SystemExit(0)

request = json.load(sys.stdin)

def _register_cuda_dlls():
    """把 pip 安装的 nvidia-*-cu12 运行库目录加入 DLL 搜索路径（cuBLAS/cuDNN），失败不影响 CPU 回退。"""
    try:
        root = Path(sysconfig.get_paths()["purelib"]) / "nvidia"
        for sub in ("cublas", "cudnn", "cuda_runtime", "cuda_nvrtc"):
            folder = root / sub / "bin"
            if folder.is_dir():
                os.add_dll_directory(str(folder))
                os.environ["PATH"] = str(folder) + os.pathsep + os.environ.get("PATH", "")
    except Exception:
        pass

_register_cuda_dlls()
from faster_whisper import WhisperModel

cache = Path(request["modelsDir"]) if request.get("modelsDir") else Path(__file__).parent / ".models"
cache.mkdir(parents=True, exist_ok=True)
model_name = request.get("model", "tiny")
requested_device = request.get("device") or "auto"
used_device = "cpu"

def _load_model():
    if requested_device in ("auto", "cuda"):
        try:
            import ctranslate2
            if ctranslate2.get_cuda_device_count() > 0:
                return WhisperModel(model_name, device="cuda", compute_type="float16", download_root=str(cache), local_files_only=True), "cuda"
        except Exception:
            if requested_device == "cuda":
                raise
    return WhisperModel(model_name, device="cpu", compute_type="int8", download_root=str(cache), local_files_only=True), "cpu"

model, used_device = _load_model()
language = request.get("language") or None
if language == "auto":
    language = None
segments, info = model.transcribe(request["path"], language=language, task="transcribe", beam_size=5, vad_filter=True)
result = [{"start": item.start, "end": item.end, "text": item.text.strip()} for item in segments]
print(json.dumps({"text": " ".join(item["text"] for item in result).strip(), "language": info.language,
                  "languageProbability": info.language_probability, "segments": result, "device": used_device, "model": model_name}, ensure_ascii=False))
