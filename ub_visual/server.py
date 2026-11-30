"""Loopback-only Hi3519DV500 ATC conversion and log viewer."""
import argparse
import json
import mimetypes
import re
import subprocess
import threading
import uuid
from email import policy
from email.parser import BytesParser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent
JOBS = ROOT.parent / "work" / "web_atc"
PRESETS = ROOT.parent / "work" / "ub_presets"
NETRON = ROOT / ".netron-runtime" / "netron"
ATC = "/usr/local/Ascend/ascend-toolkit/svp_latest/atc/bin/atc"
STATIC = {"/": "index.html", "/index.html": "index.html", "/ub.js": "ub.js",
          "/operators.js": "operators.js", "/convert.js": "convert.js", "/mapper-terms.html": "mapper-terms.html"}
MAX_UPLOAD = 128 * 1024 * 1024
COMPILE = threading.Lock()


class ConversionError(Exception):
    pass


def convert(job, model_name, supplied_calibration):
    relative = "/workspace/work/web_atc/" + job.name
    docker = ["docker", "exec", "svp19"]
    prepare = subprocess.run(
        [*docker, "python3", "/workspace/ub_visual/prepare_calibration.py", relative],
        capture_output=True, text=True, timeout=45,
    )
    if prepare.returncode:
        raise ConversionError((prepare.stderr or prepare.stdout).strip()[-2500:])
    with (job / "atc_stdout.log").open("w") as output:
        result = subprocess.run(
            ["docker", "exec", "-w", relative, "svp19", ATC, "--framework=5", "--soc_version=Hi3519DV500",
             "--log_level=3", "--model=" + relative + "/model.onnx",
             "--output=" + relative + "/out", "--image_list=data:" + relative + "/calibration.bin"],
            stdout=output, stderr=subprocess.STDOUT, timeout=240,
        )
    debug = job / "mapper_debug.log"
    if result.returncode or not (job / "out.om").is_file() or not debug.is_file():
        raise ConversionError((job / "atc_stdout.log").read_text(errors="replace")[-3500:])
    graph = job / "cnn_net_tree_after_tiling_seg_0.dot"
    rates = set(re.findall(r"UB Util Rate: ([\d.]+)", graph.read_text(errors="replace"))) if graph.exists() else set()
    return {
        "name": model_name,
        "shape": prepare.stdout.strip(),
        "synthetic": not supplied_calibration,
        "rate": float(next(iter(rates))) if len(rates) == 1 else None,
        "log": "/api/log/" + job.name,
        "model": "/api/models/job/" + job.name + "/model.onnx",
    }


class Handler(BaseHTTPRequestHandler):
    def payload(self, code, data, content_type):
        self.send_response(code)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        self.wfile.write(data)

    def reply(self, code, data):
        self.payload(code, json.dumps(data, ensure_ascii=False).encode(), "application/json; charset=utf-8")

    def do_GET(self):
        path = self.path.partition("?")[0]
        netron = re.fullmatch(r"/netron/([A-Za-z0-9_.-]*)", path)
        if netron:
            name = netron[1] or "index.html"
            file = NETRON / name
            if file.suffix in {".html", ".css", ".js", ".json", ".svg", ".png", ".ico", ".woff", ".woff2", ".wasm"} and file.is_file():
                kind = "text/javascript" if file.suffix == ".js" else mimetypes.guess_type(name)[0]
                self.payload(200, file.read_bytes(), kind or "application/octet-stream")
            else:
                self.reply(404, {"error": "Netron 静态资源不存在。"})
            return
        model = re.fullmatch(r"/api/models/(preset|job)/([a-z0-9-]+)/(model\.onnx|network\.dot)", path)
        if model:
            root = PRESETS if model[1] == "preset" else JOBS
            graph = model[3] == "network.dot"
            file = root / model[2] / ("cnn_net_tree_after_tiling_seg_0.dot" if graph else "model.onnx")
            if file.is_file():
                self.payload(200, file.read_bytes(), "text/plain; charset=utf-8" if graph else "application/octet-stream")
                return
        if self.path in STATIC:
            file = ROOT / STATIC[self.path]
            kind = "text/html" if file.suffix == ".html" else "text/javascript"
            self.payload(200, file.read_bytes(), kind + "; charset=utf-8")
            return
        if self.path == "/api/presets":
            manifest = PRESETS / "manifest.json"
            self.reply(200, json.loads(manifest.read_text()) if manifest.is_file() else [])
            return
        preset = re.fullmatch(r"/api/presets/([a-z0-9-]+)/log", self.path)
        if preset:
            file = PRESETS / preset[1] / "mapper_debug.log"
            if file.is_file():
                self.payload(200, file.read_bytes(), "text/plain; charset=utf-8")
                return
        match = re.fullmatch(r"/api/log/([0-9a-f]{32})", self.path)
        if match:
            file = JOBS / match[1] / "mapper_debug.log"
            if file.is_file():
                self.payload(200, file.read_bytes(), "text/plain; charset=utf-8")
                return
        self.reply(404, {"error": "资源不存在。"})

    def do_POST(self):
        allowed = {f"http://localhost:{self.server.server_port}", f"http://127.0.0.1:{self.server.server_port}"}
        if self.path != "/api/convert":
            self.reply(404, {"error": "接口不存在。"})
            return
        if self.headers.get("Origin") not in allowed:
            self.reply(403, {"error": "请通过本机网页提交转换。"})
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            length = 0
        kind = self.headers.get("Content-Type", "")
        if not (0 < length <= MAX_UPLOAD) or not kind.startswith("multipart/form-data;"):
            self.reply(400, {"error": "请选择 ONNX 文件，上传总量须在 128 MiB 内。"})
            return
        if not COMPILE.acquire(blocking=False):
            self.reply(409, {"error": "已有转换任务运行，请等待当前任务完成。"})
            return
        try:
            message = BytesParser(policy=policy.default).parsebytes(
                ("Content-Type: " + kind + "\r\n\r\n").encode("ascii") + self.rfile.read(length)
            )
            files = {part.get_param("name", header="content-disposition"): part for part in message.iter_parts()}
            model = files.get("model")
            name = model.get_filename() if model else None
            if not name or not name.lower().endswith(".onnx"):
                raise ConversionError("请选择 .onnx 模型。")
            job = JOBS / uuid.uuid4().hex
            job.mkdir(parents=True)
            (job / "model.onnx").write_bytes(model.get_payload(decode=True))
            calibration = files.get("calibration")
            supplied = bool(calibration and calibration.get_filename())
            if supplied:
                (job / "calibration.bin").write_bytes(calibration.get_payload(decode=True))
            response = convert(job, name, supplied)
        except ConversionError as error:
            self.reply(422, {"error": str(error) or "ATC 转换失败。"})
        except subprocess.TimeoutExpired:
            self.reply(504, {"error": "ATC 或校准准备超时。"})
        except (OSError, ValueError) as error:
            self.reply(500, {"error": str(error)})
        else:
            self.reply(200, response)
        finally:
            COMPILE.release()


if __name__ == "__main__":
    args = argparse.ArgumentParser()
    args.add_argument("--port", type=int, default=8765)
    with ThreadingHTTPServer(("127.0.0.1", args.parse_args().port), Handler) as server:
        print(f"19DV500 ATC · http://localhost:{server.server_port}", flush=True)
        server.serve_forever()
