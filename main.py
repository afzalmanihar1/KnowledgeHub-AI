import importlib.util
import sys
from pathlib import Path

backend_file = Path(__file__).resolve().with_name("app.py")

spec = importlib.util.spec_from_file_location(
    "knowledgehub_backend",
    backend_file
)

backend = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = backend
spec.loader.exec_module(backend)

app = backend.app
