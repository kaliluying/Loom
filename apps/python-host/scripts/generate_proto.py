from pathlib import Path
import subprocess
import sys


ROOT = Path(__file__).resolve().parents[3]
PROTO_ROOT = ROOT / "packages/host-protocol/proto"
OUT = Path(__file__).resolve().parents[1]

subprocess.run(
    [
        sys.executable,
        "-m",
        "grpc_tools.protoc",
        f"-I{PROTO_ROOT}",
        f"--python_out={OUT}",
        f"--pyi_out={OUT}",
        f"--grpc_python_out={OUT}",
        "agent_host/v1/host.proto",
    ],
    cwd=PROTO_ROOT,
    check=True,
)
