"""
Persistence & Export Manager for "Ask to the Map Anything".

Saves complete map analyses (question, LLM answer, spatial results, GeoJSON,
target parameters, viewport/scope bounds, and georeferenced map PNG print)
under `saved_analyses/<id>/`, and exports them as:
- Standalone shareable HTML report
- GIS-ready GeoJSON (.geojson)
- High-res Map PNG (.png)
"""

from __future__ import annotations

import base64
import html
import json
import re
import shutil
import uuid
import os
from datetime import datetime
from pathlib import Path
from typing import Any, Dict, List, Optional

BASE_DIR = Path(__file__).resolve().parent.parent
SAVED_DIR = Path(os.environ.get("SAVED_ANALYSES_DIR") or str(BASE_DIR / "saved_analyses"))


def _ensure_dir() -> Path:
    SAVED_DIR.mkdir(parents=True, exist_ok=True)
    return SAVED_DIR


def _safe_id(raw_id: str) -> str:
    cleaned = re.sub(r"[^a-zA-Z0-9_-]", "", str(raw_id or ""))
    if not cleaned:
        raise ValueError("ID de análise inválido.")
    return cleaned


def _slugify(text: str, max_len: int = 42) -> str:
    s = re.sub(r"[^\w\s-]", "", text.lower(), flags=re.UNICODE)
    s = re.sub(r"[\s_-]+", "-", s).strip("-")
    return (s[:max_len] or "analise")


def save_analysis(payload: Dict[str, Any]) -> Dict[str, Any]:
    """Persist an analysis bundle (JSON metadata + PNG print) to disk."""
    root = _ensure_dir()
    now = datetime.now()
    ts_slug = now.strftime("%Y%m%d_%H%M%S")
    short_uid = uuid.uuid4().hex[:6]
    analysis_id = f"{ts_slug}_{short_uid}"
    folder = root / analysis_id
    folder.mkdir(parents=True, exist_ok=True)

    # Extract and save PNG image separately so JSON stays lightweight
    print_b64 = payload.get("print_preview") or ""
    has_print = False
    if print_b64:
        raw_b64 = print_b64.split(",")[-1]
        try:
            png_bytes = base64.b64decode(raw_b64)
            (folder / "map_print.png").write_bytes(png_bytes)
            has_print = True
        except Exception:
            has_print = False

    record: Dict[str, Any] = {
        "id": analysis_id,
        "created_at": now.isoformat(timespec="seconds"),
        "created_label": now.strftime("%d/%m/%Y %H:%M"),
        "title": str(payload.get("title") or payload.get("question") or "Análise sem título").strip(),
        "question": str(payload.get("question") or "").strip(),
        "plan": payload.get("plan"),
        "analysis_scope": payload.get("analysis_scope"),
        "marked_targets": payload.get("marked_targets") or [],
        "spatial_result": _strip_volatile_tiles(payload.get("spatial_result")),
        "analysis": payload.get("analysis") or {},
        "effective_bounds": payload.get("effective_bounds"),
        "viewport": payload.get("viewport"),
        "config": payload.get("config") or {},
        "chat_history": payload.get("chat_history") or [],
        "has_print": has_print,
    }

    (folder / "analysis.json").write_text(
        json.dumps(record, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )

    return _to_summary(record)


def _strip_volatile_tiles(spatial_result: Optional[Dict[str, Any]]) -> Optional[Dict[str, Any]]:
    """Keep all spatial data while preserving structure cleanly."""
    if not isinstance(spatial_result, dict):
        return None
    return dict(spatial_result)


def _to_summary(record: Dict[str, Any]) -> Dict[str, Any]:
    sr = record.get("spatial_result") or {}
    ans = record.get("analysis") or {}
    answer_text = str(ans.get("answer") or "")
    return {
        "id": record["id"],
        "created_at": record.get("created_at"),
        "created_label": record.get("created_label"),
        "title": record.get("title") or record.get("question"),
        "question": record.get("question"),
        "answer_excerpt": (answer_text[:150] + "…") if len(answer_text) > 150 else answer_text,
        "has_print": bool(record.get("has_print")),
        "print_url": f"/api/saved/{record['id']}/print.png" if record.get("has_print") else None,
        "total_count": sr.get("total_count"),
        "primary_target": sr.get("primary_target"),
        "scope_label": sr.get("scope_label") or (record.get("analysis_scope") or {}).get("label"),
        "highlight_count": ans.get("highlight_count") or 0,
        "chat_count": len(record.get("chat_history") or []),
    }


def list_analyses() -> List[Dict[str, Any]]:
    """Return summaries of all saved analyses sorted newest first."""
    root = _ensure_dir()
    items: List[Dict[str, Any]] = []
    for folder in sorted(root.iterdir(), reverse=True):
        meta_path = folder / "analysis.json"
        if not folder.is_dir() or not meta_path.exists():
            continue
        try:
            record = json.loads(meta_path.read_text(encoding="utf-8"))
            items.append(_to_summary(record))
        except Exception:
            continue
    return items


def load_analysis(analysis_id: str) -> Dict[str, Any]:
    """Load the full saved analysis JSON by ID."""
    aid = _safe_id(analysis_id)
    folder = _ensure_dir() / aid
    meta_path = folder / "analysis.json"
    if not meta_path.exists():
        raise FileNotFoundError(f"Análise '{aid}' não encontrada.")
    record = json.loads(meta_path.read_text(encoding="utf-8"))
    if record.get("has_print") and (folder / "map_print.png").exists():
        record["print_url"] = f"/api/saved/{aid}/print.png"
    return record


def get_print_path(analysis_id: str) -> Path:
    aid = _safe_id(analysis_id)
    p = _ensure_dir() / aid / "map_print.png"
    if not p.exists():
        raise FileNotFoundError("Print do mapa não encontrado para esta análise.")
    return p


def delete_analysis(analysis_id: str) -> None:
    aid = _safe_id(analysis_id)
    folder = _ensure_dir() / aid
    if folder.exists() and folder.is_dir():
        shutil.rmtree(folder)


def update_chat_history(analysis_id: str, chat_history: List[Dict[str, Any]]) -> Dict[str, Any]:
    """Persist updated follow-up discussion messages inside an existing saved analysis."""
    aid = _safe_id(analysis_id)
    meta_path = _ensure_dir() / aid / "analysis.json"
    if not meta_path.exists():
        raise FileNotFoundError(f"Análise '{aid}' não encontrada.")
    record = json.loads(meta_path.read_text(encoding="utf-8"))
    record["chat_history"] = list(chat_history or [])
    meta_path.write_text(json.dumps(record, ensure_ascii=False, indent=2), encoding="utf-8")
    return _to_summary(record)


def build_combined_geojson(record: Dict[str, Any]) -> Dict[str, Any]:
    """Assemble all geometries (targets, reference point, AI highlights, counted points) into one GeoJSON."""
    features: List[Dict[str, Any]] = []

    # 1. User sample target points
    for t in record.get("marked_targets") or []:
        if t.get("lon") is not None and t.get("lat") is not None:
            features.append(
                {
                    "type": "Feature",
                    "geometry": {"type": "Point", "coordinates": [t["lon"], t["lat"]]},
                    "properties": {
                        "layer": "amostra_alvo",
                        "target_id": t.get("target_id"),
                        "label": t.get("label"),
                        "color": t.get("color"),
                        "window_px": t.get("lado"),
                        "percentile": t.get("perc"),
                    },
                }
            )

    # 2. Named reference point (e.g., Paraty / São Luís)
    sr = record.get("spatial_result") or {}
    ref_pt = sr.get("reference_point") or ((record.get("plan") or {}).get("spatial_operation") or {}).get("reference_point")
    if isinstance(ref_pt, dict) and ref_pt.get("lon") is not None and ref_pt.get("lat") is not None:
        features.append(
            {
                "type": "Feature",
                "geometry": {"type": "Point", "coordinates": [ref_pt["lon"], ref_pt["lat"]]},
                "properties": {
                    "layer": "ponto_referencia",
                    "name": ref_pt.get("name"),
                },
            }
        )

    # 3. AI highlights GeoJSON features
    ai_geo = (record.get("analysis") or {}).get("geojson") or {}
    for feat in ai_geo.get("features") or []:
        fcopy = json.loads(json.dumps(feat))
        fcopy.setdefault("properties", {})["layer"] = "destaques_ia"
        features.append(fcopy)

    # 4. All counted objects (e.g., all 56 islands)
    for idx, pt in enumerate(sr.get("all_points") or [], start=1):
        if pt.get("lon") is not None and pt.get("lat") is not None:
            features.append(
                {
                    "type": "Feature",
                    "geometry": {"type": "Point", "coordinates": [pt["lon"], pt["lat"]]},
                    "properties": {
                        "layer": "itens_contados",
                        "rank": idx,
                        "target": sr.get("primary_target"),
                        "area_ha": pt.get("area_ha"),
                        "min_dist_m": pt.get("min_dist_m"),
                    },
                }
            )

    return {
        "type": "FeatureCollection",
        "name": _slugify(record.get("question") or "mapa"),
        "properties": {
            "question": record.get("question"),
            "created_at": record.get("created_at"),
            "answer": (record.get("analysis") or {}).get("answer"),
            "scope_label": sr.get("scope_label"),
            "total_count": sr.get("total_count"),
            "total_area_ha": sr.get("total_area_ha"),
        },
        "features": features,
    }


def _fmt_dist(m: Any) -> str:
    if m is None:
        return "—"
    v = float(m)
    return f"{v / 1000:.2f} km" if v >= 1000 else f"{round(v)} m"


def build_standalone_html_report(analysis_id: str) -> tuple[str, str]:
    """Generate a self-contained, offline-viewable HTML report with embedded PNG map, answer, metrics, and table."""
    record = load_analysis(analysis_id)
    folder = _ensure_dir() / _safe_id(analysis_id)
    img_b64 = ""
    png_path = folder / "map_print.png"
    if png_path.exists():
        img_b64 = "data:image/png;base64," + base64.b64encode(png_path.read_bytes()).decode("ascii")

    q = html.escape(record.get("question") or "")
    created = html.escape(record.get("created_label") or "")
    ans_text = html.escape((record.get("analysis") or {}).get("answer") or "")
    sr = record.get("spatial_result") or {}
    scope_lbl = html.escape(
        sr.get("scope_label") or (record.get("analysis_scope") or {}).get("label") or "Área visível"
    )

    # Metrics badges
    metrics_html = []
    if sr.get("total_count") is not None:
        metrics_html.append(f"<div class='stat'><span>Total</span><strong>{sr['total_count']}</strong></div>")
    if sr.get("total_area_ha") is not None:
        metrics_html.append(f"<div class='stat'><span>Área total</span><strong>{sr['total_area_ha']} ha</strong></div>")
    if sr.get("min_dist_m") is not None:
        metrics_html.append(f"<div class='stat'><span>Mais próximo</span><strong>{_fmt_dist(sr['min_dist_m'])}</strong></div>")
    if sr.get("threshold_m") is not None:
        metrics_html.append(f"<div class='stat'><span>Limiar destaque</span><strong>{_fmt_dist(sr['threshold_m'])}</strong></div>")
    if sr.get("tiles_scanned"):
        metrics_html.append(f"<div class='stat'><span>Varredura</span><strong>{html.escape(str(sr['tiles_scanned']))}</strong></div>")
    if sr.get("size_breakdown"):
        for k, v in sr["size_breakdown"].items():
            metrics_html.append(f"<div class='stat'><span>{html.escape(str(k))}</span><strong>{v}</strong></div>")

    # Highlights table
    ai_feats = [
        f["properties"]
        for f in ((record.get("analysis") or {}).get("geojson") or {}).get("features", [])
        if f.get("properties", {}).get("kind") == "pin"
    ]
    rows_html = []
    for p in ai_feats:
        rows_html.append(
            "<tr>"
            f"<td>#{html.escape(str(p.get('rank', '')))}</td>"
            f"<td><strong>{html.escape(str(p.get('title', '')))}</strong><br><small>{html.escape(str(p.get('description', '')))}</small></td>"
            f"<td>{_fmt_dist(p.get('distance_m'))}</td>"
            f"<td><code>{p.get('lat')}, {p.get('lon')}</code></td>"
            "</tr>"
        )

    # Target samples summary
    targets_html = []
    for t in record.get("marked_targets") or []:
        targets_html.append(
            f"<li><span class='dot' style='background:{html.escape(str(t.get('color', '#00e5a0')))}'></span>"
            f"<strong>{html.escape(str(t.get('label', '')))}</strong> — {html.escape(str(t.get('summary', '')))}</li>"
        )

    # Discussion transcript (if any)
    chat_html_items = []
    for msg in record.get("chat_history") or []:
        role = msg.get("role")
        who = "Você" if role == "user" else "IA"
        cls = "msg-user" if role == "user" else "msg-ai"
        chat_html_items.append(
            f"<div class='chat-msg {cls}'><div class='chat-who'>{who}</div>"
            f"<div class='chat-body'>{html.escape(str(msg.get('text', '')))}</div></div>"
        )
    chat_block = (
        f"<div class='card'><h2>Discussão sobre o Resultado</h2><div class='chat-log'>{''.join(chat_html_items)}</div></div>"
        if chat_html_items
        else ""
    )

    img_block = f"<img src='{img_b64}' alt='Visualização do Mapa' class='map-img' />" if img_b64 else "<p class='muted'>Sem imagem de print salva.</p>"
    table_block = (
        "<h2>Destaques Identificados</h2>"
        "<table><thead><tr><th>#</th><th>Destaque</th><th>Distância</th><th>Coordenadas (lat, lon)</th></tr></thead>"
        f"<tbody>{''.join(rows_html)}</tbody></table>"
        if rows_html
        else ""
    )

    doc = f"""<!DOCTYPE html>
<html lang="pt-BR">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>{q} — Symbolic Map</title>
<style>
  body {{ font-family: 'Segoe UI', Inter, system-ui, sans-serif; background: #0b1120; color: #f1f5f9; margin: 0; padding: 32px 20px; }}
  .wrap {{ max-width: 980px; margin: 0 auto; }}
  .card {{ background: #111827; border: 1px solid #1f2937; border-radius: 16px; padding: 24px; margin-bottom: 20px; box-shadow: 0 12px 32px rgba(0,0,0,0.35); }}
  .badge {{ display: inline-block; font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: .06em; color: #00e5a0; background: rgba(0,229,160,.12); border: 1px solid rgba(0,229,160,.3); padding: 3px 10px; border-radius: 999px; }}
  h1 {{ font-size: 24px; margin: 12px 0 6px; }}
  h2 {{ font-size: 16px; margin: 0 0 12px; color: #cbd5e1; }}
  .meta {{ color: #94a3b8; font-size: 13px; margin-bottom: 16px; }}
  .answer {{ font-size: 15px; line-height: 1.65; color: #e2e8f0; white-space: pre-wrap; }}
  .stats {{ display: flex; flex-wrap: wrap; gap: 10px; margin-top: 16px; }}
  .stat {{ background: #1e293b; border: 1px solid #334155; border-radius: 10px; padding: 10px 14px; min-width: 120px; }}
  .stat span {{ display: block; font-size: 11px; color: #94a3b8; text-transform: uppercase; }}
  .stat strong {{ font-size: 16px; color: #f8fafc; }}
  .map-img {{ width: 100%; border-radius: 12px; border: 1px solid #334155; display: block; }}
  table {{ width: 100%; border-collapse: collapse; font-size: 13.5px; }}
  th, td {{ text-align: left; padding: 10px 12px; border-bottom: 1px solid #1f2937; vertical-align: top; }}
  th {{ color: #94a3b8; font-size: 11.5px; text-transform: uppercase; }}
  td small {{ color: #94a3b8; }}
  code {{ background: #1e293b; padding: 2px 6px; border-radius: 5px; font-size: 12px; }}
  ul {{ padding-left: 18px; color: #cbd5e1; font-size: 13.5px; line-height: 1.6; }}
  .dot {{ display: inline-block; width: 10px; height: 10px; border-radius: 50%; margin-right: 8px; }}
  .chat-log {{ display: flex; flex-direction: column; gap: 10px; }}
  .chat-msg {{ padding: 12px 14px; border-radius: 12px; font-size: 14px; line-height: 1.55; white-space: pre-wrap; }}
  .msg-user {{ background: #1e293b; border: 1px solid #334155; }}
  .msg-ai {{ background: rgba(168,85,247,0.12); border: 1px solid rgba(168,85,247,0.3); }}
  .chat-who {{ font-size: 11px; font-weight: 700; text-transform: uppercase; color: #94a3b8; margin-bottom: 4px; }}
  .footer {{ text-align: center; color: #64748b; font-size: 12px; margin-top: 24px; }}
</style>
</head>
<body>
  <div class="wrap">
    <div class="card">
      <span class="badge">Symbolic Map · Relatório Salvo</span>
      <h1>{q}</h1>
      <div class="meta">Salvo em {created} · Escopo: {scope_lbl}</div>
      <div class="answer">{ans_text}</div>
      <div class="stats">{''.join(metrics_html)}</div>
    </div>

    <div class="card">
      <h2>Visualização do Mapa e Camadas</h2>
      {img_block}
    </div>

    {f"<div class='card'>{table_block}</div>" if table_block else ""}

    {chat_block}

    {f"<div class='card'><h2>Amostras de Referência (minimalDistance)</h2><ul>{''.join(targets_html)}</ul></div>" if targets_html else ""}

    <div class="footer">Gerado por Symbolic Map — Grupo de Feature Maps (Google Earth Engine + Gemini Vision)</div>
  </div>
</body>
</html>"""

    filename = f"{_slugify(record.get('question') or 'analise')}_{analysis_id[:8]}.html"
    return doc, filename
