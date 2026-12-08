"""
Gemini Multimodal Service for "Ask to the Map Anything".

Handles:
1. Natural-language query planning -> decides which target(s) the user must
   mark on the map and which spatial relationship (if any) to evaluate.
2. Multimodal vision analysis -> inspects the map screenshot ("print") with
   rendered GEE layers + spatial metrics, producing a natural-language answer
   and a GeoJSON highlight layer for the map.
"""

from __future__ import annotations

import json
import os
import re
import unicodedata
from typing import Any, Dict, List, Optional, Set

from google import genai
from google.genai import types

DEFAULT_MODEL = os.environ.get("GEMINI_MODEL", "gemini-2.5-flash")
TARGET_PALETTE = ["#00e5a0", "#ff6b35", "#38bdf8", "#e879f9"]


def _get_client(api_key: Optional[str] = None) -> genai.Client:
    key = (
        (api_key or "").strip()
        or os.environ.get("GEMINI_API_KEY", "").strip()
        or os.environ.get("GOOGLE_API_KEY", "").strip()
    )
    if not key:
        raise ValueError(
            "Chave da API Gemini não configurada. Defina GEMINI_API_KEY no arquivo .env "
            "ou informe sua chave no botão de Configurações (engrenagem) da tela."
        )
    return genai.Client(api_key=key)


def _extract_json(text: str) -> Dict[str, Any]:
    """Safely parse JSON from Gemini response text."""
    cleaned = text.strip()
    if cleaned.startswith("```"):
        cleaned = re.sub(r"^```(?:json)?\s*", "", cleaned)
        cleaned = re.sub(r"\s*```$", "", cleaned)
    return json.loads(cleaned)


def _slugify_target_id(raw: str, existing_ids: Set[str]) -> str:
    """Normalize a target id/label into a safe ASCII slug unique against existing_ids."""
    norm = unicodedata.normalize("NFKD", str(raw or "")).encode("ascii", "ignore").decode("ascii")
    slug = re.sub(r"[^a-z0-9]+", "_", norm.lower()).strip("_") or "nova_classe"
    candidate = slug
    suffix = 2
    while candidate in existing_ids:
        candidate = f"{slug}_{suffix}"
        suffix += 1
    return candidate


def plan_query(
    question: str,
    viewport_info: Optional[Dict[str, Any]] = None,
    api_key: Optional[str] = None,
    model: Optional[str] = None,
) -> Dict[str, Any]:
    """
    Ask Gemini to interpret the user's geospatial question and return a structured
    marking plan (1 or more targets + optional spatial relation).
    """
    client = _get_client(api_key)
    model_name = model or os.environ.get("GEMINI_MODEL", DEFAULT_MODEL)

    system_prompt = """Você é o cérebro geoespacial da aplicação "Symbolic Map".
A aplicação funciona assim:
1. O usuário faz uma pergunta em linguagem natural sobre o mapa (imagens de satélite, mosaico MapBiomas e feature maps de cobertura da terra).
2. Nosso motor (minimalDistance + análise espacial multi-escala no Google Earth Engine) aprende qualquer classe/alvo a partir de UM clique (ponto X, Y) que o usuário faz no mapa — o usuário pode dar zoom bem perto para clicar com precisão, enquanto o **escopo de análise (`analysis_scope`)** pode cobrir uma região muito maior (ex: raio de 25 km, 50 km, uma baía inteira ou múltiplos sub-quadros em alta resolução 30 m!).
3. Existem QUATRO padrões principais de pergunta:
   - **1 alvo simples** (ex: "Onde estão os manguezais?", "Encontre solo exposto"): 1 alvo em `targets`, `spatial_operation: null`.
   - **Contagem / escopo abrangente** (ex: "Quantas ilhas existem perto de Paraty?", "Quantas lagoas existem em 30 km de Barreirinhas?", "Quantas manchas de manguezal há perto de São Luís?"):
     - `intent: "count"`
     - Defina `analysis_scope` com `mode: "radius"` e um `radius_km` apropriado à pergunta (ex: 20 a 30 km para "perto de Paraty", 30 a 50 km para regiões maiores, ou o raio citado explicitamente pelo usuário).
     - Se a pergunta for sobre **ilhas** ("quantas ilhas", "ilhas perto de X"): use `spatial_operation.type = "count_islands"`, 1 alvo (`ilha`), e `reference_point` no local citado (ex: Paraty: lat -23.2178, lon -44.7131). Nosso motor fará detecção topológica de ilhas cercadas por água em alta resolução (30 m) em todo o escopo, sem perder ilhas pequenas!
     - Para outras contagens ("quantas lagoas", "quantos açudes", "quantas manchas de manguezal"): use `spatial_operation.type = "count"`, 1 alvo em `targets`, e `reference_point` se um local foi citado. Nosso motor fará varredura multi-tile em alta resolução em todo o `analysis_scope`.
   - **1 alvo + 1 local geográfico nomeado (proximidade/distância)** (ex: "Quais os manguezais mais próximos de São Luís?", "Florestas perto de Belém"):
     - NÃO peça ao usuário para clicar no local nomeado como classe espectral.
     - Coloque APENAS a classe de cobertura em `targets` (ex: `manguezal`), preencha `suggested_location`, `analysis_scope` (`mode: "radius"`, ex: `radius_km: 25`), e `spatial_operation` com `type: "nearest"` (ou `"farthest"`) e `reference_point`.
   - **2 alvos genéricos** (ex: "Onde estão os manguezais mais próximos de cidades?", "Florestas longe de estradas"):
     - Coloque os 2 alvos em `targets` e `spatial_operation` com `type: "nearest" | "farthest" | "overlap" | "compare"`, `primary_target_id` e `reference_target_id`.

Retorne EXCLUSIVAMENTE um JSON válido (sem markdown) seguindo EXATAMENTE esta estrutura:
{
  "intent": "single_target" | "spatial_relation" | "comparison" | "count",
  "summary": "Frase curta e amigável em português explicando o que vamos fazer (mencionando o escopo se for amplo).",
  "analysis_scope": {
    "mode": "viewport" | "radius" | "bbox",
    "center_lat": null ou numero,
    "center_lon": null ou numero,
    "radius_km": null ou numero (ex: 22 para perto de Paraty, 30 para entorno de uma capital),
    "bounds": null ou [west, south, east, north],
    "label": "Ex: Região de Paraty (raio 22 km) ou Área visível do mapa"
  },
  "targets": [
    {
      "id": "slug_sem_espacos",
      "label": "Nome curto do alvo (ex: Ilha ou Manguezal)",
      "prompt": "Instrução clara em português pedindo pro usuário clicar no mapa sobre um exemplo deste alvo (pode lembrar que ele pode dar zoom para clicar com precisão).",
      "color": "#00e5a0",
      "suggested_window": 3,
      "suggested_percentile": 5
    }
  ],
  "spatial_operation": null OU {
    "type": "nearest" | "farthest" | "overlap" | "compare" | "count" | "count_islands",
    "primary_target_id": "id do alvo principal (ex: ilha ou manguezal)",
    "reference_target_id": null OU "id do alvo de referência se houver 2 alvos (ex: cidade)",
    "reference_point": null OU {
      "name": "Nome do local de referência (ex: Paraty ou São Luís)",
      "lat": -23.2178,
      "lon": -44.7131
    },
    "max_distance_m": null ou numero em metros se o usuario citou distancia explicita,
    "description": "Descrição curta em português da operação espacial."
  },
  "suggested_location": null OU {
    "name": "Nome do local se citado explicitamente na pergunta",
    "lat": -23.2178,
    "lon": -44.7131,
    "zoom": 11
  }
}

Regras importantes:
- Use no mínimo 1 e no máximo 3 alvos em "targets".
- Para perguntas com "quantas ilhas" / "quantos X" perto de um local nomeado, SEMPRE use `analysis_scope.mode = "radius"` com `radius_km` adequado (15 a 50 km) para não depender apenas de uma janela de zoom!
- Diferencie sempre "cidades" (classe genérica -> 2 alvos) de "Paraty" / "São Luís" / "Belém" (local nomeado específico -> 1 alvo + `reference_point` + `suggested_location` + `analysis_scope`).
- Use cores bem contrastantes: alvo 1 = "#00e5a0", alvo 2 = "#ff6b35", alvo 3 = "#38bdf8".
- `suggested_window` deve ser 1, 3, 5, 7 ou 11; `suggested_percentile` inteiro entre 3 e 12.
"""

    user_msg = f"Pergunta do usuário: {question}"
    if viewport_info:
        user_msg += f"\nContexto atual do mapa: {json.dumps(viewport_info, ensure_ascii=False)}"

    response = client.models.generate_content(
        model=model_name,
        contents=user_msg,
        config=types.GenerateContentConfig(
            system_instruction=system_prompt,
            response_mime_type="application/json",
            temperature=0.2,
        ),
    )

    plan = _extract_json(response.text)

    # Normalize & validate target list safely
    targets = plan.get("targets") or []
    if not targets:
        targets = [
            {
                "id": "alvo_1",
                "label": "Alvo de interesse",
                "prompt": "Clique no mapa sobre um exemplo do que você deseja localizar.",
                "color": TARGET_PALETTE[0],
                "suggested_window": 3,
                "suggested_percentile": 5,
            }
        ]

    allowed_windows = {1, 3, 5, 7, 11}
    for i, t in enumerate(targets):
        t["id"] = re.sub(r"[^a-z0-9_]+", "_", str(t.get("id") or f"alvo_{i+1}").lower()).strip("_") or f"alvo_{i+1}"
        t["label"] = str(t.get("label") or f"Alvo {i+1}")
        t["prompt"] = str(t.get("prompt") or f"Clique no mapa em um exemplo de {t['label']}.")
        t["color"] = t.get("color") or TARGET_PALETTE[i % len(TARGET_PALETTE)]
        w = int(t.get("suggested_window") or 3)
        t["suggested_window"] = w if w in allowed_windows else 3
        t["suggested_percentile"] = max(1, min(25, int(t.get("suggested_percentile") or 5)))

    plan["targets"] = targets
    q_low = question.lower()
    is_count_q = any(k in q_low for k in ("quantas", "quantos", "número de", "numero de", "conte ", "contar "))
    is_island_q = any(k in q_low for k in ("ilha", "ilhas", "ilhotas", "arquipélago", "arquipelago"))

    spatial_op = plan.get("spatial_operation")
    sugg = plan.get("suggested_location")

    # Normalize analysis_scope
    scope = plan.get("analysis_scope")
    if not isinstance(scope, dict):
        scope = {"mode": "viewport", "label": "Área visível do mapa"}
    if scope.get("mode") == "radius":
        # Fill missing center from reference_point or suggested_location
        rp = spatial_op.get("reference_point") if isinstance(spatial_op, dict) else None
        clat = scope.get("center_lat") or (rp.get("lat") if rp else None) or (sugg.get("lat") if isinstance(sugg, dict) else None)
        clon = scope.get("center_lon") or (rp.get("lon") if rp else None) or (sugg.get("lon") if isinstance(sugg, dict) else None)
        rkm = float(scope.get("radius_km") or 25)
        rkm = max(3.0, min(120.0, rkm))
        if clat is not None and clon is not None:
            scope["center_lat"] = float(clat)
            scope["center_lon"] = float(clon)
            scope["radius_km"] = rkm
            if not scope.get("label"):
                loc_name = (rp.get("name") if rp else None) or (sugg.get("name") if isinstance(sugg, dict) else "região")
                scope["label"] = f"{loc_name} (raio {int(round(rkm))} km)"
        else:
            scope = {"mode": "viewport", "label": "Área visível do mapa"}
    elif scope.get("mode") == "bbox" and isinstance(scope.get("bounds"), list) and len(scope["bounds"]) == 4:
        scope["bounds"] = [float(x) for x in scope["bounds"]]
        scope["label"] = scope.get("label") or "Região selecionada"
    else:
        # Auto-promote to radius scope whenever the question anchors on a named place
        # (reference_point or suggested_location) so the print & analysis NEVER drift with user pan/zoom!
        rp = spatial_op.get("reference_point") if isinstance(spatial_op, dict) else None
        anchor = rp if (isinstance(rp, dict) and rp.get("lat") is not None and rp.get("lon") is not None) else (
            sugg if (isinstance(sugg, dict) and sugg.get("lat") is not None and sugg.get("lon") is not None) else None
        )
        if anchor is not None:
            rkm = 22.0 if is_island_q else 25.0
            scope = {
                "mode": "radius",
                "center_lat": float(anchor["lat"]),
                "center_lon": float(anchor["lon"]),
                "radius_km": rkm,
                "label": f"{anchor.get('name') or 'Região'} (raio {int(rkm)} km)",
            }
        else:
            scope = {"mode": "viewport", "label": "Área visível do mapa"}
    plan["analysis_scope"] = scope

    has_ref_point = bool(
        isinstance(spatial_op, dict)
        and isinstance(spatial_op.get("reference_point"), dict)
        and spatial_op["reference_point"].get("lat") is not None
        and spatial_op["reference_point"].get("lon") is not None
    )

    # Safety net for counting / island questions
    if is_count_q and (not isinstance(spatial_op, dict) or spatial_op.get("type") not in ("count", "count_islands")):
        ref_pt = None
        if has_ref_point:
            ref_pt = spatial_op["reference_point"]
        elif isinstance(sugg, dict) and sugg.get("lat") is not None and sugg.get("lon") is not None:
            ref_pt = {"name": sugg.get("name") or "Referência", "lat": float(sugg["lat"]), "lon": float(sugg["lon"])}
        op_type = "count_islands" if is_island_q else "count"
        plan["intent"] = "count"
        plan["spatial_operation"] = {
            "type": op_type,
            "primary_target_id": targets[0]["id"],
            "reference_target_id": None,
            "reference_point": ref_pt,
            "max_distance_m": None,
            "description": f"Contar {'ilhas' if is_island_q else targets[0]['label']} em {scope['label']}",
        }
    elif len(targets) < 2 and not has_ref_point and not (isinstance(spatial_op, dict) and spatial_op.get("type") in ("count", "count_islands")):
        if (
            isinstance(sugg, dict)
            and sugg.get("lat") is not None
            and sugg.get("lon") is not None
            and any(k in q_low for k in ("próxim", "proxim", "perto", "distante", "longe"))
        ):
            rel_type = "farthest" if any(k in q_low for k in ("distante", "longe")) else "nearest"
            plan["intent"] = "spatial_relation"
            plan["spatial_operation"] = {
                "type": rel_type,
                "primary_target_id": targets[0]["id"],
                "reference_target_id": None,
                "reference_point": {
                    "name": sugg.get("name") or "Local de referência",
                    "lat": float(sugg["lat"]),
                    "lon": float(sugg["lon"]),
                },
                "max_distance_m": None,
                "description": f"{targets[0]['label']} {'mais distantes' if rel_type == 'farthest' else 'mais próximos'} de {sugg.get('name') or 'referência'}",
            }
        else:
            plan["intent"] = "single_target"
            plan["spatial_operation"] = None
    elif len(targets) >= 2 and not spatial_op:
        plan["spatial_operation"] = {
            "type": "nearest",
            "primary_target_id": targets[0]["id"],
            "reference_target_id": targets[1]["id"],
            "reference_point": None,
            "max_distance_m": None,
            "description": f"Analisar relação espacial entre {targets[0]['label']} e {targets[1]['label']}",
        }
    elif isinstance(spatial_op, dict):
        valid_ids = {t["id"] for t in targets}
        if spatial_op.get("primary_target_id") not in valid_ids:
            spatial_op["primary_target_id"] = targets[0]["id"]
        if spatial_op.get("reference_target_id") and spatial_op["reference_target_id"] not in valid_ids:
            spatial_op["reference_target_id"] = targets[1]["id"] if len(targets) >= 2 else None

    return plan


def _box2d_to_geo(box_2d: List[float], viewport_bounds: List[float]) -> Dict[str, Any]:
    """
    Convert Gemini normalized [ymin, xmin, ymax, xmax] (0..1000) to geographic
    coordinates using viewport_bounds [west, south, east, north].
    """
    ymin, xmin, ymax, xmax = [max(0.0, min(1000.0, float(v))) for v in box_2d]
    west, south, east, north = [float(b) for b in viewport_bounds]

    lon_w = west + (xmin / 1000.0) * (east - west)
    lon_e = west + (xmax / 1000.0) * (east - west)
    lat_n = north - (ymin / 1000.0) * (north - south)
    lat_s = north - (ymax / 1000.0) * (north - south)

    return {
        "bbox": [round(min(lon_w, lon_e), 5), round(min(lat_s, lat_n), 5), round(max(lon_w, lon_e), 5), round(max(lat_s, lat_n), 5)],
        "lat": round((lat_n + lat_s) / 2.0, 5),
        "lon": round((lon_w + lon_e) / 2.0, 5),
    }


def analyze_map_print(
    question: str,
    plan: Dict[str, Any],
    targets_info: List[Dict[str, Any]],
    spatial_result: Optional[Dict[str, Any]],
    viewport_bounds: List[float],
    screenshot_bytes: bytes,
    api_key: Optional[str] = None,
    model: Optional[str] = None,
    discussion_history: Optional[List[Dict[str, Any]]] = None,
    followup_question: Optional[str] = None,
) -> Dict[str, Any]:
    """
    Send the map screenshot ("print") + GEE spatial metadata to Gemini Vision.
    Returns a Portuguese answer + a GeoJSON FeatureCollection layer of visual/spatial
    highlights to render on the map.
    """
    client = _get_client(api_key)
    model_name = model or os.environ.get("GEMINI_MODEL", DEFAULT_MODEL)

    system_prompt = """Você é um analista geoespacial multimodal observando um PRINT REAL do mapa da aplicação "Symbolic Map".
No print estão desenhadas as camadas calculadas pelo Google Earth Engine:
- Fundo: mosaico de satélite MapBiomas (false-color SWIR1-NIR-RED) com moldura de coordenadas.
- Camadas coloridas semitransparentes: máscaras de similaridade de cada alvo clicado pelo usuário (veja a Legenda no canto superior esquerdo).
- Camada em destaque (cor configurada na Legenda, padrão VIOLETA): resultado exato de proximidade espacial ou contagem calculado pelo GEE.
- Estrela VERMELHA/CIANO com anéis de distância (se houver local de referência nomeado, ex: "Ref: São Luís"): posição exata do ponto de referência.
- Círculos numerados (#1, #2, #3...) desenhados sobre o print: clusters candidatos calculados pelo GEE (já ordenados do mais próximo para o mais distante quando há relação de proximidade!).

Sua tarefa:
1. Analisar visualmente o print do mapa e cruzar com os clusters numerados (#1, #2, #3...) e métricas exatas (distância em metros/km e área em hectares).
2. Responder à pergunta original do usuário em português de forma clara, objetiva e precisa (2 a 4 frases, indicando direções cardeais — ex: a oeste/sul/norte de São Luís — e distâncias reais).
3. Selecionar e descrever de 2 a 5 melhores destaques (priorizando SEMPRE os clusters realmente mais próximos #1, #2, #3... quando a pergunta for de proximidade!) para plotar na Layer interativa ("Destaques da IA") no mapa.

Retorne EXCLUSIVAMENTE um JSON válido (sem markdown) no formato:
{
  "answer": "Explicação clara em português respondendo à pergunta do usuário com base no print e nos dados.",
  "highlights": [
    {
      "title": "Nome curto do destaque (ex: Manguezal mais próximo #1)",
      "description": "Explicação breve do que se vê nesse local (ex: Faixa de manguezal a 1,2 km a sudoeste de São Luís, ~18 ha).",
      "priority": "high" | "medium",
      "cluster_rank": 1,
      "box_2d": [ymin, xmin, ymax, xmax] em escala 0..1000 na imagem do print (onde 0,0 é topo-esquerda e 1000,1000 é base-direita),
      "distance_m": null ou numero em metros
    }
  ]
}

Regras importantes:
- Quando houver `top_clusters` do GEE ordenados por distância (`min_dist_m`), SEMPRE use `cluster_rank` correspondendo aos clusters mais próximos (ex: 1, 2, 3, 4) — NÃO ignore o #1 para escolher manchas distantes!
- Só omita um cluster se ele claramente parecer ruído visual minúsculo; caso contrário mantenha a ordem real de proximidade.
- Nunca invente coordenadas fora da área visível.
- Quando `nova_pergunta_discussao` estiver presente no contexto, o usuário acabou de incluir uma nova classe no meio da discussão: sua `"answer"` e seus `"highlights"` DEVEM responder diretamente a `nova_pergunta_discussao` considerando TODAS as classes mapeadas, o resultado espacial atualizado do GEE, o novo print composto e o contexto recente da conversa.
"""

    context_payload: Dict[str, Any] = {
        "pergunta_usuario": question,
        "plano": plan.get("summary"),
        "operacao_espacial": plan.get("spatial_operation"),
        "limites_viewport_w_s_e_n": viewport_bounds,
        "alvos_marcados": targets_info,
    }
    if followup_question:
        context_payload["nova_pergunta_discussao"] = str(followup_question).strip()
        if discussion_history:
            context_payload["historico_discussao_recente"] = [
                {"role": t.get("role"), "text": t.get("text", "")}
                for t in discussion_history[-8:]
                if isinstance(t, dict)
            ]
    if spatial_result:
        context_payload["resultado_espacial_gee"] = {
            "label": spatial_result.get("label"),
            "relation_type": spatial_result.get("relation_type"),
            "color": spatial_result.get("color"),
            "scope_label": spatial_result.get("scope_label"),
            "total_count": spatial_result.get("total_count"),
            "total_area_ha": spatial_result.get("total_area_ha"),
            "size_breakdown": spatial_result.get("size_breakdown"),
            "tiles_scanned": spatial_result.get("tiles_scanned"),
            "threshold_m": spatial_result.get("threshold_m"),
            "min_dist_m": spatial_result.get("min_dist_m"),
            "median_dist_m": spatial_result.get("median_dist_m"),
            "top_clusters": spatial_result.get("clusters", []),
        }

    contents = [
        types.Part.from_bytes(data=screenshot_bytes, mime_type="image/png"),
        "Contexto estruturado do mapa e resultados do Google Earth Engine:\n"
        + json.dumps(context_payload, ensure_ascii=False, indent=2),
    ]

    response = client.models.generate_content(
        model=model_name,
        contents=contents,
        config=types.GenerateContentConfig(
            system_instruction=system_prompt,
            response_mime_type="application/json",
            temperature=0.25,
        ),
    )

    parsed = _extract_json(response.text)
    answer = str(parsed.get("answer") or "Análise concluída na área visível do mapa.")
    raw_highlights = parsed.get("highlights") or []

    # Map GEE clusters by rank for exact coordinate grounding
    gee_clusters: Dict[int, Dict[str, Any]] = {}
    if spatial_result and spatial_result.get("clusters"):
        for c in spatial_result["clusters"]:
            gee_clusters[int(c["rank"])] = c
    elif targets_info:
        # Check if clusters were attached to single-target info
        for t in targets_info:
            for c in t.get("clusters") or []:
                gee_clusters.setdefault(int(c["rank"]), c)

    features: List[Dict[str, Any]] = []
    west, south, east, north = [float(b) for b in viewport_bounds]

    for idx, h in enumerate(raw_highlights[:6], start=1):
        title = str(h.get("title") or f"Destaque #{idx}")
        desc = str(h.get("description") or "")
        priority = "high" if h.get("priority") == "high" else "medium"
        dist_m = h.get("distance_m")

        lat: Optional[float] = None
        lon: Optional[float] = None
        bbox: Optional[List[float]] = None

        c_rank = h.get("cluster_rank")
        if c_rank is not None and int(c_rank) in gee_clusters:
            cl = gee_clusters[int(c_rank)]
            lat = cl["lat"]
            lon = cl["lon"]
            bbox = cl.get("bbox")
            if dist_m is None and cl.get("min_dist_m") is not None:
                dist_m = cl["min_dist_m"]

        if (lat is None or lon is None) and isinstance(h.get("box_2d"), list) and len(h["box_2d"]) == 4:
            geo = _box2d_to_geo(h["box_2d"], viewport_bounds)
            lat = geo["lat"]
            lon = geo["lon"]
            bbox = geo["bbox"]

        if lat is None or lon is None:
            continue

        # Clamp inside viewport
        lon = max(west, min(east, float(lon)))
        lat = max(south, min(north, float(lat)))

        props = {
            "rank": idx,
            "title": title,
            "description": desc,
            "priority": priority,
            "distance_m": round(float(dist_m), 1) if dist_m is not None else None,
            "lat": round(lat, 5),
            "lon": round(lon, 5),
        }

        # Add point marker feature
        features.append(
            {
                "type": "Feature",
                "geometry": {"type": "Point", "coordinates": [lon, lat]},
                "properties": {**props, "kind": "pin"},
            }
        )

        # Add bounding polygon highlight if valid non-degenerate bbox
        if bbox and len(bbox) == 4:
            bw, bs, be, bn = bbox
            if abs(be - bw) > 1e-5 and abs(bn - bs) > 1e-5:
                features.append(
                    {
                        "type": "Feature",
                        "geometry": {
                            "type": "Polygon",
                            "coordinates": [[[bw, bs], [be, bs], [be, bn], [bw, bn], [bw, bs]]],
                        },
                        "properties": {**props, "kind": "zone"},
                    }
                )

    return {
        "answer": answer,
        "geojson": {
            "type": "FeatureCollection",
            "features": features,
        },
        "highlight_count": sum(1 for f in features if f["properties"].get("kind") == "pin"),
    }


def discuss_result(
    message: str,
    history: List[Dict[str, str]],
    question: str,
    initial_answer: str,
    spatial_result: Optional[Dict[str, Any]],
    targets_info: List[Dict[str, Any]],
    ai_highlights: List[Dict[str, Any]],
    scope_label: Optional[str] = None,
    screenshot_bytes: Optional[bytes] = None,
    api_key: Optional[str] = None,
    model: Optional[str] = None,
) -> Dict[str, Any]:
    """
    Multimodal follow-up discussion grounded in a previous map result (live or saved).
    Can reference the map print, exact GEE metrics/clusters/all_points, and optionally
    return a `focus` point so the map smoothly flies to a specific feature being discussed.
    """
    client = _get_client(api_key)
    model_name = model or os.environ.get("GEMINI_MODEL", DEFAULT_MODEL)

    system_prompt = """Você é um especialista geoespacial conversando com o usuário sobre um RESULTADO PRÉVIO já calculado e exibido no mapa da aplicação "Symbolic Map".

Você tem acesso:
- Ao PRINT do mapa (com as camadas, anéis de distância, ponto de referência e destaques numerados #1..#8).
- À pergunta original, resposta inicial, classes já mapeadas (`alvos_marcados`, cada uma com seu `target_id`), métricas exatas do Google Earth Engine (contagens, áreas em ha, distâncias em metros, clusters e itens contados).
- Ao histórico recente da conversa.

Regras:
1. Responda em português de forma clara, direta, útil e tecnicamente embasada nos dados reais fornecidos e no que é visível no print do mapa.
2. Quando citar ilhas, manchas ou clusters específicos, mencione números reais (ex.: distância em m/km, área em ha, direção cardeal).
3. Não invente dados que não estejam no contexto ou no conhecimento geográfico geral claramente sinalizado.
4. Se sua resposta apontar ou focar em UM local/cluster/ilha específico (ex.: "Qual a maior ilha?", "Mostre o #2"), preencha `focus` com as coordenadas exatas para o mapa poder voar até lá; caso seja uma discussão geral, deixe `focus: null`.
5. **Inclusão de NOVA classe no meio da discussão (`action`):**
   - Se o usuário perguntar ou pedir para incluir/comparar uma **NOVA classe de cobertura ou feição geográfica** que AINDA NÃO está em `alvos_marcados` (ex.: o usuário estava discutindo `manguezal` e pergunta *"quais as praias mais próximas?"*, ou pede *"inclua áreas urbanas"*, *"onde há dunas perto disso?"*, *"compare com pastagens"*):
     - NÃO tente adivinhar os pixels ou distâncias dessa nova classe apenas olhando o print.
     - Em `"reply"`, explique de forma amigável que a nova classe ainda não foi mapeada no Earth Engine e convide o usuário a clicar no botão logo abaixo para marcar um ponto de exemplo dela no mapa (mantendo as classes anteriores e o histórico do chat).
     - Preencha `"action"` com `"type": "add_target"`, definindo `new_target` (`id` em snake_case ASCII sem acentos, `label`, `prompt`, `color` distinto das cores já usadas em `alvos_marcados`, `suggested_window` 1/3/5, `suggested_percentile` 1..25) e, quando houver relação espacial com alguma classe existente, preencha `spatial_operation`.
     - **Atenção rigorosa a `primary_target_id` vs `reference_target_id`:**
       - `primary_target_id` é a classe que está sendo PROCURADA/RANQUEADA (o sujeito da pergunta). Ex.: em *"quais as praias mais próximas dos manguezais?"* (tendo `manguezal` em `alvos_marcados`), `primary_target_id` = `"praia"` e `reference_target_id` = `"manguezal"`.
       - Já em *"quais os manguezais mais próximos de praias?"*, `primary_target_id` = `"manguezal"` e `reference_target_id` = `"praia"`.
       - Use EXATAMENTE o `target_id` existente em `alvos_marcados` para a classe já mapeada.
       - Tipos válidos para `spatial_operation.type`: `"nearest"`, `"farthest"`, `"overlap"`, `"compare"`, `"count"`.
   - Para perguntas normais sobre os dados e classes JÁ mapeados no print/GEE, mantenha `"action": null`.

Retorne EXCLUSIVAMENTE um JSON válido (sem markdown) no formato:
{
  "reply": "Sua resposta em português (pode usar parágrafos curtos ou tópicos simples).",
  "focus": null OU {
    "lat": -23.15937,
    "lon": -44.68895,
    "zoom": 13,
    "label": "Ilha do Araújo (134,4 ha)"
  },
  "action": null OU {
    "type": "add_target",
    "new_target": {
      "id": "praia",
      "label": "Praia",
      "prompt": "Clique em um ponto sobre uma PRAIA no mapa.",
      "color": "#ff6b35",
      "suggested_window": 3,
      "suggested_percentile": 5
    },
    "spatial_operation": null OU {
      "type": "nearest",
      "primary_target_id": "praia",
      "reference_target_id": "manguezal",
      "reference_point": null,
      "max_distance_m": null,
      "description": "Praias mais próximas dos manguezais mapeados"
    },
    "followup_question": "Quais as praias mais próximas dos manguezais?"
  }
}
"""

    sr_compact: Optional[Dict[str, Any]] = None
    if isinstance(spatial_result, dict):
        sr_compact = {
            "label": spatial_result.get("label"),
            "relation_type": spatial_result.get("relation_type"),
            "scope_label": spatial_result.get("scope_label") or scope_label,
            "reference_point": spatial_result.get("reference_point"),
            "total_count": spatial_result.get("total_count"),
            "total_area_ha": spatial_result.get("total_area_ha"),
            "size_breakdown": spatial_result.get("size_breakdown"),
            "min_dist_m": spatial_result.get("min_dist_m"),
            "median_dist_m": spatial_result.get("median_dist_m"),
            "threshold_m": spatial_result.get("threshold_m"),
            "clusters": (spatial_result.get("clusters") or [])[:12],
            # Include up to 60 items so Gemini can answer quantitative follow-ups (e.g. "quantas a menos de 3 km?", "qual a maior?")
            "all_points_sample": (spatial_result.get("all_points") or [])[:60],
        }

    context_obj = {
        "pergunta_original": question,
        "resposta_inicial": initial_answer,
        "escopo": scope_label,
        "alvos_marcados": [
            {
                "target_id": t.get("target_id"),
                "label": t.get("label"),
                "color": t.get("color"),
                "lat": t.get("lat"),
                "lon": t.get("lon"),
                "n_positive": t.get("n_positive"),
                "n_negative": t.get("n_negative"),
                "summary": t.get("summary"),
            }
            for t in (targets_info or [])
        ],
        "destaques_ia": ai_highlights[:10],
        "resultado_espacial_gee": sr_compact,
    }

    # Format recent conversation history cleanly
    recent_turns = history[-12:] if history else []
    history_text = ""
    if recent_turns:
        lines = []
        for turn in recent_turns:
            who = "Usuário" if turn.get("role") == "user" else "Assistente"
            lines.append(f"{who}: {turn.get('text', '')}")
        history_text = "\n\nHistórico da discussão:\n" + "\n".join(lines)

    contents: List[Any] = []
    if screenshot_bytes:
        contents.append(types.Part.from_bytes(data=screenshot_bytes, mime_type="image/png"))
    contents.append(
        "Contexto completo do resultado prévio no mapa:\n"
        + json.dumps(context_obj, ensure_ascii=False, indent=2)
        + history_text
        + f"\n\nNova mensagem do usuário: {message}"
    )

    response = client.models.generate_content(
        model=model_name,
        contents=contents,
        config=types.GenerateContentConfig(
            system_instruction=system_prompt,
            response_mime_type="application/json",
            temperature=0.35,
        ),
    )

    parsed = _extract_json(response.text)
    reply = str(parsed.get("reply") or "Não consegui gerar uma resposta para esta pergunta.")
    focus = parsed.get("focus")
    clean_focus = None
    if (
        isinstance(focus, dict)
        and focus.get("lat") is not None
        and focus.get("lon") is not None
    ):
        clean_focus = {
            "lat": round(float(focus["lat"]), 5),
            "lon": round(float(focus["lon"]), 5),
            "zoom": int(focus.get("zoom") or 13),
            "label": str(focus.get("label") or "Local citado"),
        }

    clean_action = None
    raw_action = parsed.get("action")
    if (
        isinstance(raw_action, dict)
        and raw_action.get("type") == "add_target"
        and isinstance(raw_action.get("new_target"), dict)
    ):
        raw_nt = raw_action["new_target"]
        nt_label = str(raw_nt.get("label") or "").strip()
        if nt_label:
            existing_ids: Set[str] = {
                str(t.get("target_id")).strip()
                for t in (targets_info or [])
                if isinstance(t, dict) and t.get("target_id")
            }
            raw_id = str(raw_nt.get("id") or "").strip()
            new_id = _slugify_target_id(raw_id or nt_label, existing_ids)

            raw_color = str(raw_nt.get("color") or "").strip()
            nt_color = raw_color if re.match(r"^#[0-9a-fA-F]{6}$", raw_color) else "#ff6b35"

            try:
                raw_win = int(raw_nt.get("suggested_window") or 3)
            except (TypeError, ValueError):
                raw_win = 3
            nt_win = raw_win if raw_win in (1, 3, 5) else 3

            try:
                raw_perc = int(raw_nt.get("suggested_percentile") or 5)
            except (TypeError, ValueError):
                raw_perc = 5
            nt_perc = max(1, min(25, raw_perc))

            nt_prompt = str(raw_nt.get("prompt") or "").strip() or (
                f"Clique em um exemplo de {nt_label} no mapa."
            )

            clean_op = None
            raw_op = raw_action.get("spatial_operation")
            if isinstance(raw_op, dict):
                op_type = str(raw_op.get("type") or "").strip().lower()
                if op_type in {"nearest", "farthest", "overlap", "compare", "count"}:
                    valid_ids = existing_ids | {new_id}

                    def _remap_tid(val: Any) -> Optional[str]:
                        s = str(val or "").strip()
                        if not s:
                            return None
                        if raw_id and s == raw_id:
                            return new_id
                        return s

                    prim_id = _remap_tid(raw_op.get("primary_target_id"))
                    ref_id = _remap_tid(raw_op.get("reference_target_id"))
                    raw_rp = raw_op.get("reference_point")
                    clean_rp = None
                    if (
                        isinstance(raw_rp, dict)
                        and raw_rp.get("lat") is not None
                        and raw_rp.get("lon") is not None
                    ):
                        try:
                            clean_rp = {
                                "name": str(raw_rp.get("name") or "Referência"),
                                "lat": float(raw_rp["lat"]),
                                "lon": float(raw_rp["lon"]),
                            }
                        except (TypeError, ValueError):
                            clean_rp = None

                    max_dist_val = None
                    if raw_op.get("max_distance_m") is not None:
                        try:
                            max_dist_val = float(raw_op["max_distance_m"])
                        except (TypeError, ValueError):
                            max_dist_val = None

                    if prim_id in valid_ids:
                        if op_type == "count":
                            clean_op = {
                                "type": "count",
                                "primary_target_id": prim_id,
                                "reference_target_id": None,
                                "reference_point": clean_rp,
                                "max_distance_m": max_dist_val,
                                "description": str(raw_op.get("description") or "").strip(),
                            }
                        elif (ref_id in valid_ids and ref_id != prim_id) or clean_rp is not None:
                            clean_op = {
                                "type": op_type,
                                "primary_target_id": prim_id,
                                "reference_target_id": ref_id if (ref_id in valid_ids and ref_id != prim_id) else None,
                                "reference_point": clean_rp,
                                "max_distance_m": max_dist_val,
                                "description": str(raw_op.get("description") or "").strip(),
                            }

            clean_action = {
                "type": "add_target",
                "new_target": {
                    "id": new_id,
                    "label": nt_label,
                    "prompt": nt_prompt,
                    "color": nt_color,
                    "suggested_window": nt_win,
                    "suggested_percentile": nt_perc,
                },
                "spatial_operation": clean_op,
                "followup_question": str(raw_action.get("followup_question") or message).strip(),
            }

    return {"reply": reply, "focus": clean_focus, "action": clean_action}

