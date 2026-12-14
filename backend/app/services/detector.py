"""Pretrained object detector (YOLOX, COCO-80) on ONNX Runtime.

YOLOX is Apache-2.0 and ONNX Runtime is MIT, so both are safe for commercial use. The official ONNX
exports are downloaded on first use into backend/data/models/. A custom YOLOX-format .onnx file can be
used by setting DETECTION_MODEL to its path.
"""

from __future__ import annotations

import logging
import threading
import time
import urllib.request
from dataclasses import dataclass
from pathlib import Path

import numpy as np

from ..config import BASE_DIR, get_settings

log = logging.getLogger(__name__)
settings = get_settings()

MODELS_DIR = BASE_DIR / "data" / "models"
RELEASE = "https://github.com/Megvii-BaseDetection/YOLOX/releases/download/0.1.1rc0"
# name -> (input size, approx. size MB, note)
PRETRAINED: dict[str, tuple[int, int, str]] = {
    "yolox_nano": (416, 4, "fastest, lowest accuracy"),
    "yolox_tiny": (416, 20, "fast"),
    "yolox_s": (640, 36, "balanced (default)"),
    "yolox_m": (640, 101, "more accurate, ~3x slower than s"),
    "yolox_l": (640, 217, "accurate, slow on CPU"),
    "yolox_x": (640, 378, "most accurate, very slow on CPU"),
}

COCO = (
    "person bicycle car motorcycle airplane bus train truck boat traffic_light fire_hydrant stop_sign "
    "parking_meter bench bird cat dog horse sheep cow elephant bear zebra giraffe backpack umbrella handbag "
    "tie suitcase frisbee skis snowboard sports_ball kite baseball_bat baseball_glove skateboard surfboard "
    "tennis_racket bottle wine_glass cup fork knife spoon bowl banana apple sandwich orange broccoli carrot "
    "hot_dog pizza donut cake chair couch potted_plant bed dining_table toilet tv laptop mouse remote "
    "keyboard cell_phone microwave oven toaster sink refrigerator book clock vase scissors teddy_bear "
    "hair_drier toothbrush"
).split()
VEHICLES = {"bicycle", "car", "motorcycle", "bus", "truck"}
ANIMALS = {"bird", "cat", "dog", "horse", "sheep", "cow", "elephant", "bear", "zebra", "giraffe"}
GROUPS = {"person": {"person"}, "vehicle": VEHICLES, "animal": ANIMALS}


def group_of(label: str) -> str:
    if label == "person":
        return "person"
    if label in VEHICLES:
        return "vehicle"
    if label in ANIMALS:
        return "animal"
    return "other"


def resolve_classes(spec: str) -> set[int]:
    """'person,car,animal' -> COCO class ids. Group names (person/vehicle/animal) expand; '*' = all."""
    ids: set[int] = set()
    for raw in spec.split(","):
        name = raw.strip().lower().replace(" ", "_")
        if not name:
            continue
        if name in ("*", "all"):
            return set(range(len(COCO)))
        names = GROUPS.get(name) or ({name} if name in COCO else set())
        if not names:
            log.warning("detection: unknown class %r ignored (valid: COCO names or person/vehicle/animal)", raw)
        ids.update(COCO.index(n) for n in names)
    return ids


@dataclass
class Detection:
    label: str
    group: str
    confidence: float
    box: tuple[float, float, float, float]  # x, y, w, h — normalized 0..1 to the frame

    def as_dict(self) -> dict:
        return {"label": self.label, "group": self.group, "confidence": round(self.confidence, 3),
                "box": [round(v, 4) for v in self.box]}


def _grids(size: int, strides=(8, 16, 32)) -> tuple[np.ndarray, np.ndarray]:
    grids, exp = [], []
    for s in strides:
        n = size // s
        xv, yv = np.meshgrid(np.arange(n), np.arange(n))
        grids.append(np.stack((xv, yv), 2).reshape(1, -1, 2))
        exp.append(np.full((1, n * n, 1), s))
    return np.concatenate(grids, 1).astype(np.float32), np.concatenate(exp, 1).astype(np.float32)


def _nms(boxes: np.ndarray, scores: np.ndarray, thr: float) -> list[int]:
    x1, y1, x2, y2 = boxes.T
    areas = (x2 - x1) * (y2 - y1)
    order = scores.argsort()[::-1]
    keep: list[int] = []
    while order.size:
        i = order[0]
        keep.append(int(i))
        xx1 = np.maximum(x1[i], x1[order[1:]])
        yy1 = np.maximum(y1[i], y1[order[1:]])
        xx2 = np.minimum(x2[i], x2[order[1:]])
        yy2 = np.minimum(y2[i], y2[order[1:]])
        inter = np.maximum(0, xx2 - xx1) * np.maximum(0, yy2 - yy1)
        iou = inter / (areas[i] + areas[order[1:]] - inter + 1e-9)
        order = order[1:][iou <= thr]
    return keep


class Detector:
    def __init__(self, model: str, threads: int) -> None:
        self.model = model
        self.threads = threads
        self.session = None
        self.input_name = ""
        self.input_size = 640
        self.error: str | None = None
        self.loading = False
        self.infer_ms: float | None = None  # moving average
        self._lock = threading.Lock()
        self._grid: tuple[np.ndarray, np.ndarray] | None = None

    # ---------------------------------------------------------------- loading
    def model_path(self) -> Path:
        if self.model.endswith(".onnx"):
            p = Path(self.model).expanduser()
            return p if p.is_absolute() else BASE_DIR / p
        return MODELS_DIR / f"{self.model}.onnx"

    def ensure_loaded(self) -> bool:
        """Download (if needed) and load the model. Blocking; call from a worker thread."""
        if self.session is not None:
            return True
        with self._lock:
            if self.session is not None:
                return True
            self.loading = True
            try:
                import onnxruntime as ort  # optional dependency

                path = self.model_path()
                if not path.exists():
                    if self.model not in PRETRAINED:
                        raise FileNotFoundError(f"model file not found: {path}")
                    path.parent.mkdir(parents=True, exist_ok=True)
                    url = f"{RELEASE}/{self.model}.onnx"
                    log.info("detection: downloading %s (~%d MB)", url, PRETRAINED[self.model][1])
                    tmp = path.with_suffix(".part")
                    urllib.request.urlretrieve(url, tmp)  # noqa: S310 (fixed https URL)
                    tmp.rename(path)
                opts = ort.SessionOptions()
                opts.intra_op_num_threads = self.threads
                opts.inter_op_num_threads = 1
                sess = ort.InferenceSession(str(path), opts, providers=["CPUExecutionProvider"])
                inp = sess.get_inputs()[0]
                self.input_name = inp.name
                self.input_size = int(inp.shape[2]) if isinstance(inp.shape[2], int) else 640
                self._grid = _grids(self.input_size)
                self.session = sess
                self.error = None
                log.info("detection: loaded %s (input %d, %d threads)", path.name, self.input_size, self.threads)
                return True
            except Exception as e:  # noqa: BLE001
                self.error = f"{type(e).__name__}: {e}"
                log.error("detection: cannot load model %s: %s", self.model, self.error)
                return False
            finally:
                self.loading = False

    # ---------------------------------------------------------------- inference
    def detect(self, rgb: np.ndarray, classes: set[int], conf: float, nms: float = 0.45) -> list[Detection]:
        """rgb: HxWx3 uint8. Returns detections of `classes` with score >= conf."""
        if not self.ensure_loaded():
            return []
        assert self.session is not None and self._grid is not None
        h, w = rgb.shape[:2]
        s = self.input_size
        r = min(s / h, s / w)
        nh, nw = int(round(h * r)), int(round(w * r))

        from PIL import Image

        resized = np.asarray(Image.fromarray(rgb).resize((nw, nh), Image.BILINEAR))
        canvas = np.full((s, s, 3), 114, np.uint8)
        canvas[:nh, :nw] = resized[:, :, ::-1]  # YOLOX was trained on BGR, 0..255, no normalization
        blob = canvas.transpose(2, 0, 1)[None].astype(np.float32)

        t0 = time.perf_counter()
        out = self.session.run(None, {self.input_name: blob})[0][0]
        ms = (time.perf_counter() - t0) * 1000
        self.infer_ms = ms if self.infer_ms is None else self.infer_ms * 0.9 + ms * 0.1

        grid, stride = self._grid
        xy = (out[:, :2] + grid[0]) * stride[0]
        wh = np.exp(out[:, 2:4]) * stride[0]
        scores_all = out[:, 4:5] * out[:, 5:]
        cls = scores_all.argmax(1)
        score = scores_all[np.arange(len(cls)), cls]
        mask = (score >= conf) & np.isin(cls, list(classes))
        if not mask.any():
            return []
        xy, wh, cls, score = xy[mask], wh[mask], cls[mask], score[mask]
        boxes = np.concatenate([xy - wh / 2, xy + wh / 2], 1) / r  # back to frame pixels

        dets: list[Detection] = []
        for c in np.unique(cls):  # class-wise NMS
            idx = np.where(cls == c)[0]
            for k in _nms(boxes[idx], score[idx], nms):
                x1, y1, x2, y2 = boxes[idx[k]]
                x1, y1 = max(0.0, x1), max(0.0, y1)
                x2, y2 = min(float(w), x2), min(float(h), y2)
                if x2 - x1 < 2 or y2 - y1 < 2:
                    continue
                label = COCO[int(c)]
                dets.append(Detection(label, group_of(label), float(score[idx[k]]),
                                      (x1 / w, y1 / h, (x2 - x1) / w, (y2 - y1) / h)))
        dets.sort(key=lambda d: -d.confidence)
        return dets
