"""Entrypoint to launch Symbolic Map."""

import os
from backend.app import app

if __name__ == "__main__":
    port = int(os.environ.get("PORT", "5050"))
    print(f"\n  Symbolic Map rodando em: http://localhost:{port}\n")
    app.run(host="127.0.0.1", port=port, debug=True, use_reloader=False)
