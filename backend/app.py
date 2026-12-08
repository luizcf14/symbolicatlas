"""
Flask API Server for "Symbolic Map".
Serves the minimalist fullscreen Leaflet frontend, dedication page, and GEE + Gemini endpoints.
"""

from __future__ import annotations

import base64
import json
import os
import queue
import threading
import traceback
from pathlib import Path
from typing import Any, Callable, Dict, Optional

from dotenv import load_dotenv
from flask import Flask, Response, jsonify, request, send_file, send_from_directory, stream_with_context
from flask_cors import CORS
import requests as http_requests

from backend.gee_engine import DEFAULT_CONFIG, DEFAULT_HIGHLIGHT_COLOR, GEEAuthError, GEEEngine
from backend.llm_service import DEFAULT_MODEL, analyze_map_print, discuss_result, plan_query
from backend.storage import (
    build_combined_geojson,
    build_standalone_html_report,
    delete_analysis,
    get_print_path,
    list_analyses,
    load_analysis,
    save_analysis,
    update_chat_history,
)

BASE_DIR = Path(__file__).resolve().parent.parent
FRONTEND_DIR = BASE_DIR / "frontend"

load_dotenv(BASE_DIR / ".env")

app = Flask(__name__, static_folder=str(FRONTEND_DIR), static_url_path="")
CORS(app)

gee = GEEEngine()


def _get_gemini_key() -> Optional[str]:
    return (request.headers.get("X-Gemini-Api-Key") or "").strip() or None


def _get_gee_project() -> Optional[str]:
    header_proj = (request.headers.get("X-Gee-Project") or "").strip()
    if header_proj:
        return header_proj
    data = request.get_json(silent=True) or {}
    return (data.get("gee_project") or "").strip() or None


def _get_gee_access_token() -> Optional[str]:
    tok = (request.headers.get("X-Gee-Access-Token") or "").strip()
    if tok:
        return tok
    auth = (request.headers.get("Authorization") or "").strip()
    if auth.lower().startswith("bearer "):
        return auth[7:].strip() or None
    return None


def _error_response(exc: Exception, status: int = 400):
    traceback.print_exc()
    if isinstance(exc, GEEAuthError):
        return (
            jsonify(
                {
                    "ok": False,
                    "auth_required": True,
                    "auth_expired": exc.expired,
                    "error": str(exc),
                }
            ),
            401,
        )
    return jsonify({"ok": False, "error": str(exc)}), status


def _stream_ndjson(worker: Callable[[Callable[[str, str], None]], Dict[str, Any]]) -> Response:
    """Run `worker(emit)` in a background thread and stream status/result NDJSON lines."""
    events: "queue.Queue[Optional[Dict[str, Any]]]" = queue.Queue()

    def emit(message: str, stage: str = "") -> None:
        events.put({"type": "status", "stage": stage, "message": message})

    def run() -> None:
        try:
            payload = worker(emit)
            events.put({"type": "result", **payload})
        except GEEAuthError as exc:
            traceback.print_exc()
            events.put(
                {
                    "type": "error",
                    "ok": False,
                    "auth_required": True,
                    "auth_expired": exc.expired,
                    "error": str(exc),
                }
            )
        except Exception as exc:
            traceback.print_exc()
            events.put({"type": "error", "ok": False, "error": str(exc)})
        finally:
            events.put(None)

    threading.Thread(target=run, daemon=True).start()

    def generate():
        while True:
            item = events.get()
            if item is None:
                break
            yield json.dumps(item, ensure_ascii=False) + "\n"

    return Response(
        stream_with_context(generate()),
        mimetype="application/x-ndjson",
        headers={
            "Cache-Control": "no-cache",
            "X-Accel-Buffering": "no",
        },
    )


@app.route("/")
def index():
    return send_from_directory(str(FRONTEND_DIR), "index.html")


@app.route("/agradecimentos")
def agradecimentos():
    return send_from_directory(str(FRONTEND_DIR), "agradecimentos.html")


@app.route("/api/health", methods=["GET"])
def health():
    has_env_gemini = bool(os.environ.get("GEMINI_API_KEY") or os.environ.get("GOOGLE_API_KEY"))
    return jsonify(
        {
            "ok": True,
            "gee_initialized": gee.is_initialized,
            "gee_project": gee.project or os.environ.get("GEE_PROJECT") or "",
            "gemini_configured": has_env_gemini,
            "gemini_model": os.environ.get("GEMINI_MODEL", DEFAULT_MODEL),
            "oauth_client_id": os.environ.get("GOOGLE_OAUTH_CLIENT_ID", "").strip(),
            "require_user_gee_auth": gee.is_user_auth_required(),
            "debug_mode": os.environ.get("DEBUG_MODE", "").strip().lower() in ("1", "true", "yes", "on"),
            "defaults": DEFAULT_CONFIG,
        }
    )


@app.route("/api/gee/projects", methods=["GET"])
def api_list_gee_projects():
    """List active Google Cloud projects accessible to the signed-in user's OAuth token."""
    access_token = _get_gee_access_token()
    if not access_token:
        return (
            jsonify(
                {
                    "ok": False,
                    "auth_required": True,
                    "error": "Faça login com sua conta Google primeiro.",
                }
            ),
            401,
        )

    try:
        resp = http_requests.get(
            "https://cloudresourcemanager.googleapis.com/v1/projects",
            params={"pageSize": 100},
            headers={"Authorization": f"Bearer {access_token}"},
            timeout=15,
        )
        if resp.status_code == 401:
            return (
                jsonify(
                    {
                        "ok": False,
                        "auth_required": True,
                        "auth_expired": True,
                        "error": "Sessão Google expirada. Entre novamente.",
                    }
                ),
                401,
            )
        if resp.status_code != 200:
            return jsonify(
                {
                    "ok": True,
                    "projects": [],
                    "warning": "Não foi possível listar automaticamente seus projetos GCP — digite o Project ID manualmente.",
                }
            )

        raw_projects = resp.json().get("projects") or []
        projects = [
            {
                "projectId": p["projectId"],
                "name": p.get("name") or p["projectId"],
            }
            for p in raw_projects
            if isinstance(p, dict)
            and p.get("projectId")
            and p.get("lifecycleState", "ACTIVE") == "ACTIVE"
        ]
        projects.sort(key=lambda p: (0 if p["projectId"].startswith("ee-") else 1, p["projectId"].lower()))
        return jsonify({"ok": True, "projects": projects})
    except Exception:
        return jsonify(
            {
                "ok": True,
                "projects": [],
                "warning": "Não foi possível listar automaticamente seus projetos GCP — digite o Project ID manualmente.",
            }
        )


@app.route("/api/init", methods=["POST"])
def api_init():
    """Initialize Google Earth Engine and return base mosaic & feature map tiles."""
    try:
        data: Dict[str, Any] = request.get_json(silent=True) or {}
        ano = int(data.get("ano", DEFAULT_CONFIG["ano"]))
        project = _get_gee_project()
        access_token = _get_gee_access_token()
        stream = bool(data.get("stream", False))

        def worker(emit: Callable[[str, str], None]) -> Dict[str, Any]:
            emit("Conectando ao Google Earth Engine…", "Earth Engine")
            init_info = gee.initialize(project=project, access_token=access_token)
            emit(
                f"Carregando Mosaico MapBiomas {ano}, Feature Map e Harmônicos…",
                "Earth Engine",
            )
            bundle = gee.get_year_bundle(
                ano=ano,
                project=project,
                on_progress=emit,
                access_token=access_token,
            )
            return {
                "ok": True,
                "project": init_info.get("project"),
                "ano": ano,
                "has_fm": bundle["has_fm"],
                "fm_warning": bundle.get("fm_warning"),
                "has_harm": bundle["has_harm"],
                "n_harm_assets": bundle["n_harm_assets"],
                "mosaic_tile_url": bundle["mosaic_tile_url"],
                "fm_tile_url": bundle["fm_tile_url"],
                "harm_tile_url": bundle.get("harm_tile_url"),
                "harm_vis_bands": bundle.get("harm_vis_bands") or [],
                "initial_bounds": bundle["initial_bounds"],
                "initial_center": bundle["initial_center"],
                "defaults": DEFAULT_CONFIG,
            }

        if stream:
            return _stream_ndjson(worker)
        return jsonify(worker(lambda *_: None))
    except Exception as exc:
        return _error_response(exc, status=500)


@app.route("/api/ask", methods=["POST"])
def api_ask():
    """Interpret user's natural language question with Gemini and return marking plan."""
    try:
        data: Dict[str, Any] = request.get_json(force=True)
        question = str(data.get("question") or "").strip()
        if not question:
            return jsonify({"ok": False, "error": "Digite uma pergunta para o mapa."}), 400

        session_id = str(data.get("session_id") or "default")
        viewport = data.get("viewport")
        gee.clear_session(session_id)

        plan = plan_query(
            question=question,
            viewport_info=viewport,
            api_key=_get_gemini_key(),
        )
        return jsonify({"ok": True, "plan": plan})
    except Exception as exc:
        return _error_response(exc, status=400)


@app.route("/api/target/compute", methods=["POST"])
def api_compute_target():
    """Run minimalDistance for a clicked (lon, lat) target point and return GEE tile layers."""
    try:
        data: Dict[str, Any] = request.get_json(force=True)
        session_id = str(data.get("session_id") or "default")
        target_id = str(data.get("target_id") or "alvo_1")
        label = str(data.get("label") or "Alvo")
        color = str(data.get("color") or "#00e5a0")
        samples = data.get("samples")
        raw_lon = data.get("lon")
        raw_lat = data.get("lat")
        if (raw_lon is None or raw_lat is None) and isinstance(samples, list):
            pos = next(
                (
                    s
                    for s in samples
                    if isinstance(s, dict)
                    and str(s.get("kind") or "positive").strip().lower() in ("positive", "pos", "+")
                    and s.get("lon") is not None
                    and s.get("lat") is not None
                ),
                None,
            )
            if pos is None:
                pos = next(
                    (
                        s
                        for s in samples
                        if isinstance(s, dict) and s.get("lon") is not None and s.get("lat") is not None
                    ),
                    None,
                )
            if pos is not None:
                raw_lon = pos["lon"]
                raw_lat = pos["lat"]
        if raw_lon is None or raw_lat is None:
            raise ValueError("Informe ao menos uma amostra positiva (+ Classe) com coordenadas válidas.")
        lon = float(raw_lon)
        lat = float(raw_lat)
        bounds = [float(x) for x in data["bounds"]]
        zoom = int(data["zoom"]) if data.get("zoom") is not None else None
        params = data.get("params") or {}
        analysis_scope = data.get("analysis_scope")
        project = _get_gee_project()
        access_token = _get_gee_access_token()
        stream = bool(data.get("stream", False))

        def worker(emit: Callable[[str, str], None]) -> Dict[str, Any]:
            result = gee.compute_target_similarity(
                session_id=session_id,
                target_id=target_id,
                label=label,
                color=color,
                lon=lon,
                lat=lat,
                bounds=bounds,
                zoom=zoom,
                params=params,
                analysis_scope=analysis_scope,
                project=project,
                on_progress=emit,
                samples=samples,
                access_token=access_token,
            )
            return {
                "ok": True,
                "result": result,
                "session_target_ids": gee.get_session_target_ids(session_id),
            }

        if stream:
            return _stream_ndjson(worker)
        return jsonify(worker(lambda *_: None))
    except Exception as exc:
        return _error_response(exc, status=400)


@app.route("/api/analyze", methods=["POST"])
def api_analyze():
    """
    Finalize the user's question:
    1. Resolve broad `analysis_scope` (viewport, radius in km, or bbox) independent of click zoom.
    2. Run exact GEE spatial analysis (`count_islands`, `count`, `nearest`, `farthest`, `overlap`, `compare`).
    3. Generate composite overview print across the full scope.
    4. Send print + exact counts/clusters to Gemini Vision to produce final answer & GeoJSON Layer.
    """
    try:
        data: Dict[str, Any] = request.get_json(force=True)
        session_id = str(data.get("session_id") or "default")
        question = str(data.get("question") or "").strip()
        plan = data.get("plan") or {}
        bounds = [float(x) for x in data["bounds"]]
        zoom = int(data["zoom"]) if data.get("zoom") is not None else None
        ano = int(data.get("ano", DEFAULT_CONFIG["ano"]))
        proximity_pct = int(data.get("proximity_pct", 20))
        analysis_scope = data.get("analysis_scope") or plan.get("analysis_scope")
        highlight_color = str(data.get("highlight_color") or DEFAULT_HIGHLIGHT_COLOR)
        debug = bool(data.get("debug", False))
        project = _get_gee_project()
        access_token = _get_gee_access_token()
        api_key = _get_gemini_key()
        targets_info_req = data.get("targets_info")
        followup_question = str(data.get("followup_question") or "").strip() or None
        discussion_history = data.get("discussion_history") or None
        browser_b64 = data.get("screenshot_base64")
        prefer_browser_req = bool(data.get("prefer_browser_screenshot", False))
        stream = bool(data.get("stream", False))

        def worker(emit: Callable[[str, str], None]) -> Dict[str, Any]:
            # Clear any previous spatial result so prints without spatial_operation stay clean
            gee.clear_spatial_result(session_id)

            # 1. Exact GEE spatial relation or broad-scope high-res counting
            spatial_result = None
            spatial_op = plan.get("spatial_operation")
            op_type = str(spatial_op.get("type", "")).lower() if isinstance(spatial_op, dict) else ""
            ref_point = spatial_op.get("reference_point") if isinstance(spatial_op, dict) else None

            if op_type == "count_islands":
                emit("Detectando ilhas em alta resolução (30 m) no Earth Engine…", "Earth Engine")
                spatial_result = gee.compute_island_count(
                    session_id=session_id,
                    bounds=bounds,
                    analysis_scope=analysis_scope,
                    reference_point=ref_point,
                    ano=ano,
                    highlight_color=highlight_color,
                    project=project,
                    debug=debug,
                    access_token=access_token,
                )
            elif op_type == "count" and spatial_op.get("primary_target_id"):
                emit("Contando manchas em alta resolução no Earth Engine…", "Earth Engine")
                spatial_result = gee.compute_broad_count(
                    session_id=session_id,
                    primary_target_id=spatial_op["primary_target_id"],
                    bounds=bounds,
                    analysis_scope=analysis_scope,
                    reference_point=ref_point,
                    highlight_color=highlight_color,
                    project=project,
                    access_token=access_token,
                )
            elif (
                isinstance(spatial_op, dict)
                and spatial_op.get("primary_target_id")
                and (spatial_op.get("reference_target_id") or ref_point)
            ):
                emit("Calculando proximidade espacial no Earth Engine…", "Earth Engine")
                spatial_result = gee.compute_spatial_relation(
                    session_id=session_id,
                    relation_type=op_type or "nearest",
                    primary_target_id=spatial_op["primary_target_id"],
                    reference_target_id=spatial_op.get("reference_target_id"),
                    bounds=bounds,
                    zoom=zoom,
                    max_distance_m=spatial_op.get("max_distance_m"),
                    proximity_pct=proximity_pct,
                    reference_point=ref_point,
                    analysis_scope=analysis_scope,
                    highlight_color=highlight_color,
                    project=project,
                    access_token=access_token,
                )

            # Effective bounds cover the entire broad analysis scope (even if user zoomed in to click!)
            resolved_bounds, _, _ = gee.resolve_analysis_scope(analysis_scope, bounds)
            effective_bounds = (
                spatial_result.get("scope_bounds")
                if spatial_result and spatial_result.get("scope_bounds")
                else resolved_bounds
            )

            # Gather target info (including clusters passed from frontend if available)
            targets_info = targets_info_req or gee.get_session_targets_info(session_id)

            # Pick clusters & all counted points to annotate directly on the print
            print_clusters = (
                spatial_result.get("clusters")
                if spatial_result and spatial_result.get("clusters")
                else (targets_info[-1].get("clusters") if targets_info else None)
            )
            print_all_points = spatial_result.get("all_points") if spatial_result else None

            # 2. Obtain map print ("screenshot") across the full effective scope for Gemini Vision
            screenshot_bytes: Optional[bytes] = None
            prefer_browser = prefer_browser_req and not spatial_result

            if prefer_browser and browser_b64:
                raw_b64 = browser_b64.split(",")[-1]
                screenshot_bytes = base64.b64decode(raw_b64)
            else:
                emit("Renderizando print georreferenciado do mapa…", "Mapa")
                try:
                    screenshot_bytes = gee.render_composite_print(
                        session_id=session_id,
                        bounds=effective_bounds,
                        ano=ano,
                        dimensions=1024,
                        reference_point=ref_point,
                        clusters=print_clusters,
                        all_points=print_all_points,
                        analysis_scope=analysis_scope,
                        highlight_color=highlight_color,
                        project=project,
                        access_token=access_token,
                    )
                except Exception:
                    if browser_b64:
                        raw_b64 = browser_b64.split(",")[-1]
                        screenshot_bytes = base64.b64decode(raw_b64)
                    else:
                        raise

            # 3. Multimodal Gemini Vision analysis -> Answer + GeoJSON highlight layer
            emit("Gemini está gerando insights a partir do mapa e dos dados…", "Gemini Vision")
            analysis = analyze_map_print(
                question=question,
                plan=plan,
                targets_info=targets_info,
                spatial_result=spatial_result,
                viewport_bounds=effective_bounds,
                screenshot_bytes=screenshot_bytes,
                api_key=api_key,
                discussion_history=discussion_history,
                followup_question=followup_question,
            )

            print_preview = "data:image/png;base64," + base64.b64encode(screenshot_bytes).decode("ascii")

            return {
                "ok": True,
                "spatial_result": spatial_result,
                "analysis": analysis,
                "effective_bounds": effective_bounds,
                "print_preview": print_preview,
            }

        if stream:
            return _stream_ndjson(worker)
        return jsonify(worker(lambda *_: None))
    except Exception as exc:
        return _error_response(exc, status=400)


@app.route("/api/discuss", methods=["POST"])
def api_discuss():
    """Continue a multimodal discussion grounded in a previous live or saved map result."""
    try:
        data: Dict[str, Any] = request.get_json(force=True)
        message = str(data.get("message") or "").strip()
        if not message:
            return jsonify({"ok": False, "error": "Digite uma mensagem para discutir o resultado."}), 400

        saved_id = (data.get("saved_id") or "").strip() or None
        question = str(data.get("question") or "").strip()
        initial_answer = str(data.get("initial_answer") or "").strip()
        spatial_result = data.get("spatial_result")
        targets_info = data.get("targets_info") or []
        ai_highlights = data.get("ai_highlights") or []
        scope_label = data.get("scope_label")
        history = data.get("history") or []

        # Obtain map print bytes (from saved disk file or inline data URL)
        screenshot_bytes: Optional[bytes] = None
        if saved_id:
            try:
                screenshot_bytes = get_print_path(saved_id).read_bytes()
            except Exception:
                screenshot_bytes = None
        if screenshot_bytes is None and data.get("print_preview"):
            pv = str(data["print_preview"])
            if pv.startswith("data:image"):
                try:
                    screenshot_bytes = base64.b64decode(pv.split(",")[-1])
                except Exception:
                    screenshot_bytes = None

        result = discuss_result(
            message=message,
            history=history,
            question=question,
            initial_answer=initial_answer,
            spatial_result=spatial_result,
            targets_info=targets_info,
            ai_highlights=ai_highlights,
            scope_label=scope_label,
            screenshot_bytes=screenshot_bytes,
            api_key=_get_gemini_key(),
        )

        # Auto-persist updated conversation when discussing a saved analysis
        if saved_id:
            try:
                updated_history = list(history) + [
                    {"role": "user", "text": message},
                    {
                        "role": "assistant",
                        "text": result["reply"],
                        "focus": result.get("focus"),
                        "action": result.get("action"),
                    },
                ]
                update_chat_history(saved_id, updated_history)
            except Exception:
                pass

        return jsonify(
            {
                "ok": True,
                "reply": result["reply"],
                "focus": result.get("focus"),
                "action": result.get("action"),
            }
        )
    except Exception as exc:
        return _error_response(exc, status=400)


@app.route("/api/saved/<analysis_id>/chat", methods=["POST"])
def api_update_saved_chat(analysis_id: str):
    try:
        data: Dict[str, Any] = request.get_json(force=True)
        summary = update_chat_history(analysis_id, data.get("chat_history") or [])
        return jsonify({"ok": True, "item": summary})
    except FileNotFoundError as exc:
        return _error_response(exc, status=404)
    except Exception as exc:
        return _error_response(exc, status=400)


@app.route("/api/session/clear", methods=["POST"])
def api_clear_session():
    data: Dict[str, Any] = request.get_json(silent=True) or {}
    session_id = str(data.get("session_id") or "default")
    gee.clear_session(session_id)
    return jsonify({"ok": True})


@app.route("/api/session/target/remove", methods=["POST"])
def api_remove_session_target():
    data: Dict[str, Any] = request.get_json(silent=True) or {}
    session_id = str(data.get("session_id") or "default")
    target_id = str(data.get("target_id") or "").strip()
    if target_id:
        gee.remove_session_target(session_id, target_id)
    return jsonify({"ok": True, "session_target_ids": gee.get_session_target_ids(session_id)})


@app.route("/api/saved", methods=["GET"])
def api_list_saved():
    try:
        return jsonify({"ok": True, "items": list_analyses()})
    except Exception as exc:
        return _error_response(exc, status=500)


@app.route("/api/saved", methods=["POST"])
def api_save_analysis():
    try:
        data: Dict[str, Any] = request.get_json(force=True)
        if not data.get("question"):
            return jsonify({"ok": False, "error": "Nenhuma análise ativa para salvar."}), 400
        summary = save_analysis(data)
        return jsonify({"ok": True, "item": summary})
    except Exception as exc:
        return _error_response(exc, status=400)


@app.route("/api/saved/<analysis_id>", methods=["GET"])
def api_load_saved(analysis_id: str):
    try:
        record = load_analysis(analysis_id)
        return jsonify({"ok": True, "record": record})
    except FileNotFoundError as exc:
        return _error_response(exc, status=404)
    except Exception as exc:
        return _error_response(exc, status=400)


@app.route("/api/saved/<analysis_id>", methods=["DELETE"])
def api_delete_saved(analysis_id: str):
    try:
        delete_analysis(analysis_id)
        return jsonify({"ok": True})
    except Exception as exc:
        return _error_response(exc, status=400)


@app.route("/api/saved/<analysis_id>/print.png", methods=["GET"])
def api_saved_print(analysis_id: str):
    try:
        path = get_print_path(analysis_id)
        png_bytes = path.read_bytes()
        headers = {}
        if request.args.get("download") == "1":
            headers["Content-Disposition"] = f'attachment; filename="mapa_{analysis_id}.png"'
        return Response(png_bytes, mimetype="image/png", headers=headers)
    except FileNotFoundError as exc:
        return _error_response(exc, status=404)


@app.route("/api/saved/<analysis_id>/export/html", methods=["GET"])
def api_export_html(analysis_id: str):
    try:
        html_doc, filename = build_standalone_html_report(analysis_id)
        return Response(
            html_doc,
            mimetype="text/html; charset=utf-8",
            headers={"Content-Disposition": f'attachment; filename="{filename}"'},
        )
    except FileNotFoundError as exc:
        return _error_response(exc, status=404)


@app.route("/api/saved/<analysis_id>/export/geojson", methods=["GET"])
def api_export_geojson(analysis_id: str):
    try:
        record = load_analysis(analysis_id)
        gj = build_combined_geojson(record)
        filename = f"{gj.get('name', 'mapa')}_{analysis_id[:8]}.geojson"
        import json

        return Response(
            json.dumps(gj, ensure_ascii=False, indent=2),
            mimetype="application/geo+json; charset=utf-8",
            headers={"Content-Disposition": f'attachment; filename="{filename}"'},
        )
    except FileNotFoundError as exc:
        return _error_response(exc, status=404)


if __name__ == "__main__":
    port = int(os.environ.get("PORT", "5050"))
    print(f"\n  Symbolic Map rodando em: http://localhost:{port}\n")
    app.run(host="127.0.0.1", port=port, debug=True, use_reloader=False)
