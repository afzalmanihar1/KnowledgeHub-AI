import sys
import os
import importlib.util
import uvicorn

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
APP_FILE = os.path.join(BASE_DIR, "app.py")

spec = importlib.util.spec_from_file_location("knowledgehub_backend", APP_FILE)
module = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = module
spec.loader.exec_module(module)

module.ChatRequest.model_rebuild()

print("Backend loaded successfully.")
print("ChatRequest schema rebuilt successfully.")

port = int(os.environ.get("PORT", "8000"))

uvicorn.run(
    module.app,
    host="0.0.0.0",
    port=port,
    log_level="info"
)
