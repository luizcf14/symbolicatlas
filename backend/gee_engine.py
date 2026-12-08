"""
Google Earth Engine backend engine for "Ask to the Map Anything".

Faithful Python port of `minimalDistance.js` plus multi-target spatial
relationship analysis (nearest, farthest, overlap, comparison) and
composite map print generation for Gemini Vision.
"""

from __future__ import annotations

import hashlib
import json
import math
import os
import threading
from contextlib import contextmanager
from dataclasses import dataclass, field
from io import BytesIO
from typing import Any, Callable, Dict, List, Optional, Tuple

import ee
import requests
from PIL import Image, ImageDraw, ImageFont

GRAU = 30.0 / 111319.49079327357
GRADE = [GRAU, 0, 0, 0, -GRAU, 0]
PALETA_DIST = ["fde725", "7ad151", "22a884", "2a788e", "414487", "440154"]
DEFAULT_HIGHLIGHT_COLOR = "#a855f7"


class GEEAuthError(RuntimeError):
    """Raised when per-user Google Earth Engine OAuth credentials are missing or expired."""

    def __init__(self, message: str, expired: bool = False) -> None:
        super().__init__(message)
        self.expired = expired

DEFAULT_CONFIG: Dict[str, Any] = {
    "ano": 2020,
    "harm_colecao": "projects/mapbiomas-brazil/assets/GT-FEATURE-MAPS/harmonicos/harmonicos",
    "indices_dist": ["NDVI", "MNDWI"],
    "bandas_mosaico": None,
    "peso_fm": 1.0,
    "peso_mos": 0.5,
    "peso_harm": 1.0,
    "metrica": "cosseno",       # 'euclidiana' | 'cosseno'
    "perc": 5,                     # 1..25 (% mais parecidos)
    "normalizacao": "posto",       # 'posto' | 'mediana'
    "regra": "media",              # 'media' | 'todas'
    "lado": 1,                     # 1, 3, 5, 7, 11
    "suavizar": False,
    "debug": False,
}


@dataclass
class TargetResult:
    """Stores computed target signature and GEE images for a marked target."""

    target_id: str
    label: str
    color: str
    lon: float
    lat: float
    lado: int
    perc: int
    area_geom: Any  # ee.Geometry
    fm_vec: Optional[List[float]]
    mos_vec: Optional[List[float]]
    harm_dict: Optional[Dict[str, float]]
    distance_img: Any = None        # ee.Image ('d')
    mask_img: Any = None            # ee.Image (selfMask binary)
    threshold_pk: Optional[float] = None
    median_p50: Optional[float] = None
    tile_url_mask: Optional[str] = None
    tile_url_distance: Optional[str] = None
    summary: str = ""
    missing_sources: List[str] = field(default_factory=list)
    samples: List[Dict[str, Any]] = field(default_factory=list)
    n_positive: int = 1
    n_negative: int = 0
    neg_distance_img: Any = None


class GEEEngine:
    """Manages Earth Engine initialization, datasets, minimalDistance, and spatial queries."""

    def __init__(self) -> None:
        self._lock = threading.RLock()
        self._initialized = False
        self._project: Optional[str] = None
        self._active_auth_key: Optional[str] = None
        self._active_auth_mode: str = "none"
        self._year_cache: Dict[Tuple[str, int], Dict[str, Any]] = {}
        # Session store: session_id -> dict(target_id -> TargetResult)
        self._sessions: Dict[str, Dict[str, TargetResult]] = {}

    @property
    def is_initialized(self) -> bool:
        return self._initialized

    @property
    def project(self) -> Optional[str]:
        return self._project

    @staticmethod
    def is_user_auth_required() -> bool:
        raw = os.environ.get("REQUIRE_USER_GEE_AUTH", "").strip().lower()
        if raw in ("1", "true", "yes", "on"):
            return True
        if raw in ("0", "false", "no", "off"):
            return False
        return bool(os.environ.get("K_SERVICE") and os.environ.get("GOOGLE_OAUTH_CLIENT_ID", "").strip())

    @staticmethod
    def _looks_like_auth_error(exc: Exception) -> bool:
        msg = str(exc).lower()
        return any(
            marker in msg
            for marker in (
                "unauthenticated",
                "invalid credentials",
                "invalid_grant",
                "token has been expired",
                "invalid authentication credentials",
                "401",
            )
        )

    @staticmethod
    def _auth_cache_key(project: Optional[str], access_token: Optional[str] = None) -> str:
        if access_token:
            digest = hashlib.sha256(access_token.encode("utf-8")).hexdigest()[:16]
            return f"oauth:{digest}:{project or ''}"
        return f"server:{project or ''}"

    @contextmanager
    def _ee_context(self, project: Optional[str] = None, access_token: Optional[str] = None):
        with self._lock:
            self._ensure_init(project=project, access_token=access_token)
            try:
                yield
            except GEEAuthError:
                raise
            except Exception as exc:
                if access_token and self._looks_like_auth_error(exc):
                    self._initialized = False
                    self._active_auth_key = None
                    raise GEEAuthError(
                        "Sua sessão do Google Earth Engine expirou ou foi revogada. "
                        "Entre novamente com sua conta Google.",
                        expired=True,
                    ) from exc
                raise

    def initialize(
        self,
        project: Optional[str] = None,
        access_token: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Initialize Earth Engine (per-user OAuth token, Service Account, EE token, or gcloud ADC)."""
        with self._lock:
            clean_token = (access_token or "").strip() or None
            if clean_token:
                target_project = (project or "").strip()
                if not target_project:
                    raise GEEAuthError(
                        "Informe seu GEE Cloud Project ID nas Configurações "
                        "(necessário para usar sua própria conta e cota no Earth Engine)."
                    )
                auth_key = self._auth_cache_key(target_project, clean_token)
                if self._initialized and self._active_auth_key == auth_key:
                    return {"initialized": True, "project": self._project, "auth_mode": "user_oauth"}
                try:
                    from google.oauth2.credentials import Credentials

                    creds = Credentials(token=clean_token)
                    ee.Initialize(credentials=creds, project=target_project)
                    self._initialized = True
                    self._project = target_project
                    self._active_auth_key = auth_key
                    self._active_auth_mode = "user_oauth"
                    return {"initialized": True, "project": self._project, "auth_mode": "user_oauth"}
                except GEEAuthError:
                    raise
                except Exception as oauth_exc:
                    self._initialized = False
                    self._active_auth_key = None
                    expired = self._looks_like_auth_error(oauth_exc)
                    raise GEEAuthError(
                        f"Falha ao autenticar no Google Earth Engine com sua conta Google: {oauth_exc}",
                        expired=expired,
                    ) from oauth_exc

            if self.is_user_auth_required():
                raise GEEAuthError(
                    "Faça login com sua conta Google Earth Engine para usar sua própria cota."
                )

            target_project = (
                project
                or os.environ.get("GEE_PROJECT")
                or os.environ.get("GOOGLE_CLOUD_PROJECT")
                or self._detect_saved_project()
            )
            auth_key = self._auth_cache_key(target_project, None)
            if self._initialized and self._active_auth_mode == "server" and (
                self._active_auth_key == auth_key or not project
            ):
                return {"initialized": True, "project": self._project, "auth_mode": "server"}

            # 1. Optional Service Account JSON key
            sa_key = (
                os.environ.get("GEE_SERVICE_ACCOUNT_KEY", "").strip()
                or os.environ.get("GOOGLE_APPLICATION_CREDENTIALS", "").strip()
            )
            if sa_key and os.path.exists(sa_key):
                try:
                    with open(sa_key, "r", encoding="utf-8") as fh:
                        sa_data = json.load(fh)
                    sa_email = sa_data.get("client_email")
                    sa_proj = target_project or sa_data.get("project_id")
                    creds = ee.ServiceAccountCredentials(sa_email, sa_key)
                    if sa_proj:
                        ee.Initialize(credentials=creds, project=sa_proj)
                    else:
                        ee.Initialize(credentials=creds)
                    self._initialized = True
                    self._project = sa_proj
                    self._active_auth_key = self._auth_cache_key(self._project, None)
                    self._active_auth_mode = "server"
                    return {"initialized": True, "project": self._project, "auth_mode": "server"}
                except Exception:
                    pass

            # 2. When running on Cloud Run / GCE (K_SERVICE set), use metadata Service Account ADC first
            if os.environ.get("K_SERVICE"):
                try:
                    import google.auth

                    adc_creds, adc_project = google.auth.default(
                        scopes=[
                            "https://www.googleapis.com/auth/earthengine",
                            "https://www.googleapis.com/auth/cloud-platform",
                        ]
                    )
                    eff_project = target_project or adc_project
                    if eff_project:
                        ee.Initialize(credentials=adc_creds, project=eff_project)
                    else:
                        ee.Initialize(credentials=adc_creds)
                    self._initialized = True
                    self._project = eff_project
                    self._active_auth_key = self._auth_cache_key(self._project, None)
                    self._active_auth_mode = "server"
                    return {"initialized": True, "project": self._project, "auth_mode": "server"}
                except Exception as cr_exc:
                    self._initialized = False
                    self._active_auth_key = None
                    raise RuntimeError(
                        f"Falha ao inicializar Google Earth Engine no Cloud Run: {cr_exc}"
                    ) from cr_exc

            # 3. Standard EE credentials (local desktop)
            last_exc: Optional[Exception] = None
            try:
                if target_project:
                    ee.Initialize(project=target_project)
                else:
                    ee.Initialize()
                self._initialized = True
                self._project = target_project
                self._active_auth_key = self._auth_cache_key(self._project, None)
                self._active_auth_mode = "server"
                return {"initialized": True, "project": self._project, "auth_mode": "server"}
            except Exception as exc:
                last_exc = exc

            # 4. Fallback to Google Application Default Credentials (gcloud auth application-default login)
            try:
                import google.auth

                adc_creds, adc_project = google.auth.default(
                    scopes=[
                        "https://www.googleapis.com/auth/earthengine",
                        "https://www.googleapis.com/auth/cloud-platform",
                    ]
                )
                eff_project = target_project or adc_project
                if eff_project:
                    ee.Initialize(credentials=adc_creds, project=eff_project)
                else:
                    ee.Initialize(credentials=adc_creds)
                self._initialized = True
                self._project = eff_project
                self._active_auth_key = self._auth_cache_key(self._project, None)
                self._active_auth_mode = "server"
                return {"initialized": True, "project": self._project, "auth_mode": "server"}
            except Exception as adc_exc:
                self._initialized = False
                self._active_auth_key = None
                raise RuntimeError(
                    f"Falha ao inicializar Google Earth Engine: {last_exc} (ADC: {adc_exc}). "
                    "Execute `gcloud auth application-default login` ou `earthengine authenticate --scopes=\"https://www.googleapis.com/auth/earthengine,https://www.googleapis.com/auth/cloud-platform\" --force` e defina GEE_PROJECT."
                ) from adc_exc

    @staticmethod
    def _detect_saved_project() -> Optional[str]:
        candidates = [
            os.path.expanduser("~/.config/earthengine/credentials"),
            os.path.join(os.environ.get("APPDATA", ""), "gcloud", "application_default_credentials.json"),
            os.path.expanduser("~/.config/gcloud/application_default_credentials.json"),
        ]
        for cred_path in candidates:
            if not cred_path or not os.path.exists(cred_path):
                continue
            try:
                with open(cred_path, "r", encoding="utf-8") as fh:
                    data = json.load(fh)
                proj = data.get("project") or data.get("project_id") or data.get("quota_project_id")
                if proj:
                    return proj
            except Exception:
                continue
        return None

    def _ensure_init(self, project: Optional[str] = None, access_token: Optional[str] = None) -> None:
        clean_token = (access_token or "").strip() or None
        if clean_token:
            target_project = (project or "").strip()
            auth_key = self._auth_cache_key(target_project, clean_token)
            if not self._initialized or self._active_auth_key != auth_key:
                self.initialize(project=target_project, access_token=clean_token)
            return

        if self.is_user_auth_required():
            raise GEEAuthError(
                "Faça login com sua conta Google Earth Engine para usar sua própria cota."
            )

        if (
            not self._initialized
            or self._active_auth_mode != "server"
            or (project and project != self._project)
        ):
            self.initialize(project=project)

    def get_year_bundle(
        self,
        ano: int = 2020,
        project: Optional[str] = None,
        on_progress: Optional[Callable[[str, str], None]] = None,
        access_token: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Load and cache mosaic, featureMap, harmonics, and base tile layers for a year."""
        with self._ee_context(project=project, access_token=access_token):
            cache_key = (self._active_auth_key or "default", ano)
            if cache_key in self._year_cache:
                return self._year_cache[cache_key]

            return self._load_year_bundle_locked(ano=ano, cache_key=cache_key, on_progress=on_progress)

    def _load_year_bundle_locked(
        self,
        ano: int,
        cache_key: Tuple[str, int],
        on_progress: Optional[Callable[[str, str], None]] = None,
    ) -> Dict[str, Any]:
        if on_progress:
            on_progress("Lendo metadados do Mosaico, Feature Map e Harmônicos…", "Earth Engine")

        proj = ee.Projection("EPSG:4326").atScale(30)

        mosaic_raw = ee.Image(
            f"projects/mapbiomas-workspace/TRANSVERSAIS/ZONACOSTEIRA6/mosaic_{ano}"
        ).select("swir2", "swir1", "nir", "red", "green", "NDVI", "MNDWI", "NDWI", "NDSI")

        feature_map = ee.Image.loadGeoTIFF(
            f"gs://mapbiomas-featuremaps/v3/{ano}/output_cog_{ano}.tif"
        ).unmask(0)

        fm = feature_map.updateMask(feature_map.reduce(ee.Reducer.max()).gt(0))
        mos = mosaic_raw.toFloat()

        harm_col = ee.ImageCollection(DEFAULT_CONFIG["harm_colecao"]).filter(
            ee.Filter.eq("ano", ano)
        )
        harm_img = harm_col.mosaic().setDefaultProjection(proj)

        # Read metadata cleanly — try all 3 sources in one getInfo() call,
        # falling back gracefully if Feature Map bucket or Harmonics asset lacks permission.
        harm_meta = None
        n_harm = 0
        fm_bandas: List[str] = []
        mos_bandas: List[str] = []
        fm_warning: Optional[str] = None
        try:
            meta_dict = ee.Dictionary(
                {
                    "fmBandas": fm.bandNames(),
                    "mosBandas": mos.bandNames(),
                    "nHarm": harm_col.size(),
                    "harm": ee.Algorithms.If(
                        harm_col.size().gt(0),
                        ee.Image(harm_col.first()).toDictionary(),
                        None,
                    ),
                }
            ).getInfo()
            fm_bandas = meta_dict["fmBandas"]
            mos_bandas = meta_dict["mosBandas"]
            n_harm = meta_dict.get("nHarm") or 0
            raw_harm = meta_dict.get("harm")
            if raw_harm and raw_harm.get("codificacao"):
                harm_meta = raw_harm
        except Exception:
            # Independent fallbacks per source
            mos_bandas = mos.bandNames().getInfo()
            try:
                fm_bandas = fm.bandNames().getInfo()
            except Exception as fm_exc:
                fm_bandas = []
                fm_warning = f"Feature Map indisponível para esta conta ({fm_exc})"
            try:
                h_info = ee.Dictionary(
                    {
                        "nHarm": harm_col.size(),
                        "harm": ee.Algorithms.If(
                            harm_col.size().gt(0),
                            ee.Image(harm_col.first()).toDictionary(),
                            None,
                        ),
                    }
                ).getInfo()
                n_harm = h_info.get("nHarm") or 0
                raw_harm = h_info.get("harm")
                if raw_harm and raw_harm.get("codificacao"):
                    harm_meta = raw_harm
            except Exception:
                harm_meta = None

        fm_n = fm.select(fm_bandas).divide(255).float() if fm_bandas else None

        nomes_h: List[str] = []
        harm_decoded = None
        n_harm_terms = 0
        indices_h: List[str] = []

        if harm_meta:
            cod = json.loads(harm_meta["codificacao"])
            n_harm_terms = int(harm_meta["n_harm"])
            avail_indices = str(harm_meta.get("indices", "")).split(",")
            indices_h = [i for i in DEFAULT_CONFIG["indices_dist"] if i in avail_indices]
            for idx in indices_h:
                nomes_h.append(f"constante_{idx}")
                for k in range(1, n_harm_terms + 1):
                    nomes_h.append(f"cos{k}_{idx}")
                    nomes_h.append(f"sin{k}_{idx}")
            if nomes_h:
                harm_decoded = ee.Image.cat(
                    [
                        harm_img.select(b).multiply(cod[b][0]).add(cod[b][1]).rename(b)
                        for b in nomes_h
                    ]
                )

        # Determine initial map region bounds
        regiao_inicial = (
            harm_col.geometry().bounds()
            if harm_meta
            else (fm.geometry().bounds() if fm_n is not None else mos.geometry().bounds())
        )
        try:
            bounds_coords = regiao_inicial.coordinates().get(0).getInfo()
            lons = [pt[0] for pt in bounds_coords]
            lats = [pt[1] for pt in bounds_coords]
            initial_bounds = [min(lons), min(lats), max(lons), max(lats)]
            initial_center = [
                (initial_bounds[1] + initial_bounds[3]) / 2.0,
                (initial_bounds[0] + initial_bounds[2]) / 2.0,
            ]
        except Exception:
            # Default to Brazilian coast (Pará / Maranhão mangroves)
            initial_bounds = [-48.9, -2.2, -44.0, -0.5]
            initial_center = [-1.2, -46.5]

        # Build base mosaic tile URL (swir1, nir, red) with p2-p98 stretch
        if on_progress:
            on_progress("Gerando camadas base do mapa…", "Earth Engine")

        cor_mos = [b for b in ["swir1", "nir", "red"] if b in mos_bandas]
        mosaic_vis: Dict[str, Any] = {"min": [0, 0, 0], "max": [3000, 3000, 3000]}
        mosaic_tile_url = None
        if len(cor_mos) == 3:
            try:
                stats = (
                    mos.select(cor_mos)
                    .reduceRegion(
                        reducer=ee.Reducer.percentile([2, 98]),
                        geometry=regiao_inicial,
                        scale=300,
                        bestEffort=True,
                        maxPixels=int(1e6),
                    )
                    .getInfo()
                )
                if stats and all(stats.get(f"{b}_p2") is not None for b in cor_mos):
                    mosaic_vis = {
                        "min": [stats[f"{b}_p2"] for b in cor_mos],
                        "max": [stats[f"{b}_p98"] for b in cor_mos],
                    }
            except Exception:
                pass
            mosaic_tile_url = mos.select(cor_mos).getMapId(mosaic_vis)["tile_fetcher"].url_format

        fm_tile_url = (
            fm_n.select([0, 1, 2]).getMapId({"min": 0, "max": 1})["tile_fetcher"].url_format
            if fm_n is not None and len(fm_bandas) >= 3
            else None
        )

        harm_tile_url = None
        harm_vis_bands: List[str] = []
        if harm_decoded is not None and nomes_h:
            try:
                if len(nomes_h) >= 3:
                    harm_vis_bands = nomes_h[:3]
                    harm_vis: Dict[str, Any] = {"min": [0, -0.3, -0.3], "max": [0.8, 0.3, 0.3]}
                    try:
                        h_stats = (
                            harm_decoded.select(harm_vis_bands)
                            .reduceRegion(
                                reducer=ee.Reducer.percentile([2, 98]),
                                geometry=regiao_inicial,
                                scale=300,
                                bestEffort=True,
                                maxPixels=int(1e6),
                            )
                            .getInfo()
                        )
                        if h_stats and all(
                            h_stats.get(f"{b}_p2") is not None and h_stats.get(f"{b}_p98") is not None
                            for b in harm_vis_bands
                        ):
                            harm_vis = {
                                "min": [h_stats[f"{b}_p2"] for b in harm_vis_bands],
                                "max": [
                                    max(h_stats[f"{b}_p98"], h_stats[f"{b}_p2"] + 1e-4)
                                    for b in harm_vis_bands
                                ],
                            }
                    except Exception:
                        pass
                    harm_tile_url = harm_decoded.select(harm_vis_bands).getMapId(harm_vis)["tile_fetcher"].url_format
                else:
                    harm_vis_bands = [nomes_h[0]]
                    harm_tile_url = harm_decoded.select(harm_vis_bands).getMapId(
                        {"min": -0.5, "max": 0.8, "palette": PALETA_DIST}
                    )["tile_fetcher"].url_format
            except Exception:
                harm_tile_url = None
                harm_vis_bands = []

        bundle = {
            "ano": ano,
            "fm": fm if fm_n is not None else None,
            "fm_n": fm_n,
            "mos": mos,
            "harm": harm_decoded,
            "fm_bandas": fm_bandas,
            "mos_bandas": mos_bandas,
            "nomes_h": nomes_h,
            "indices_h": indices_h,
            "n_harm_terms": n_harm_terms,
            "n_harm_assets": n_harm,
            "has_fm": fm_n is not None,
            "fm_warning": fm_warning,
            "has_harm": harm_decoded is not None,
            "cor_mos": cor_mos,
            "mosaic_vis": mosaic_vis,
            "mosaic_tile_url": mosaic_tile_url,
            "fm_tile_url": fm_tile_url,
            "harm_tile_url": harm_tile_url,
            "harm_vis_bands": harm_vis_bands,
            "initial_bounds": initial_bounds,
            "initial_center": initial_center,
        }

        if len(self._year_cache) >= 24:
            oldest_key = next(iter(self._year_cache))
            self._year_cache.pop(oldest_key, None)
        self._year_cache[cache_key] = bundle
        return bundle

    @staticmethod
    def janela(lon: float, lat: float, lado: int) -> Any:
        """Exact port of `janela(lon, lat)` from minimalDistance.js."""
        cx = (math.floor(lon / GRAU) + 0.5) * GRAU
        cy = (math.floor(lat / GRAU) + 0.5) * GRAU
        h = lado * GRAU / 2.0
        return ee.Geometry.Rectangle([cx - h, cy - h, cx + h, cy + h], None, False)

    @staticmethod
    def _media(img: Any, area: Any) -> Any:
        return img.reduceRegion(
            reducer=ee.Reducer.mean(),
            geometry=area,
            crs="EPSG:4326",
            crsTransform=GRADE,
        )

    @staticmethod
    def compute_scale_from_viewport(bounds: List[float], zoom: Optional[int] = None) -> int:
        """Compute scale (meters) analogous to `Math.max(30, Map.getScale() * 4)`."""
        west, south, east, north = bounds
        center_lat = (south + north) / 2.0
        if zoom is not None:
            meters_per_px = 156543.03392 * math.cos(math.radians(center_lat)) / (2 ** zoom)
            return max(30, int(round(meters_per_px * 4)))
        # Fallback based on bounding box span (~1000px screen width)
        lon_span_m = abs(east - west) * 111319.49 * max(0.2, math.cos(math.radians(center_lat)))
        return max(30, int(round((lon_span_m / 1000.0) * 4)))

    @staticmethod
    def _hex_clean(color: str, fallback: str = "a855f7") -> str:
        c = (color or "").strip().lstrip("#")
        if len(c) == 6 and all(ch in "0123456789abcdefABCDEF" for ch in c):
            return c.lower()
        return fallback

    @classmethod
    def _hex_to_rgba(cls, color: str, alpha: int = 235) -> Tuple[int, int, int, int]:
        c = cls._hex_clean(color)
        return (int(c[0:2], 16), int(c[2:4], 16), int(c[4:6], 16), alpha)

    @classmethod
    def _contrast_text_color(cls, color: str) -> str:
        r, g, b, _ = cls._hex_to_rgba(color, 255)
        lum = 0.299 * r + 0.587 * g + 0.114 * b
        return "#090d16" if lum > 155 else "#ffffff"

    def compute_target_similarity(
        self,
        session_id: str,
        target_id: str,
        label: str,
        color: str,
        lon: float,
        lat: float,
        bounds: List[float],
        zoom: Optional[int] = None,
        params: Optional[Dict[str, Any]] = None,
        analysis_scope: Optional[Dict[str, Any]] = None,
        project: Optional[str] = None,
        on_progress: Optional[Callable[[str, str], None]] = None,
        samples: Optional[List[Dict[str, Any]]] = None,
        access_token: Optional[str] = None,
    ) -> Dict[str, Any]:
        """
        Port of `leAlvo` + `desenha` from minimalDistance.js with multi-prototype HITL support.
        Reads target vectors for one or more positive (`+`) and negative (`-`) samples,
        calculates multi-prototype minimalDistance across `bounds`/`analysis_scope`,
        excludes pixels closer to negative prototypes, generates GEE tile URLs, and caches
        the target images in `session_id` for downstream multi-target spatial operations.
        """
        with self._ee_context(project=project, access_token=access_token):
            return self._compute_target_similarity_locked(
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
                on_progress=on_progress,
                samples=samples,
                access_token=access_token,
            )

    def _compute_target_similarity_locked(
        self,
        session_id: str,
        target_id: str,
        label: str,
        color: str,
        lon: float,
        lat: float,
        bounds: List[float],
        zoom: Optional[int] = None,
        params: Optional[Dict[str, Any]] = None,
        analysis_scope: Optional[Dict[str, Any]] = None,
        project: Optional[str] = None,
        on_progress: Optional[Callable[[str, str], None]] = None,
        samples: Optional[List[Dict[str, Any]]] = None,
        access_token: Optional[str] = None,
    ) -> Dict[str, Any]:
        cfg = {**DEFAULT_CONFIG, **(params or {})}
        ano = int(cfg["ano"])
        default_lado = int(cfg["lado"])
        suavizar = bool(cfg["suavizar"])
        debug = bool(cfg.get("debug", False))
        metrica = str(cfg["metrica"])
        normalizacao = str(cfg["normalizacao"])
        regra = str(cfg["regra"])
        perc = max(1, min(50, int(cfg["perc"])))

        norm_samples: List[Dict[str, Any]] = []
        if isinstance(samples, list) and len(samples) > 0:
            for s in samples:
                if not isinstance(s, dict) or s.get("lon") is None or s.get("lat") is None:
                    continue
                raw_kind = str(s.get("kind") or "positive").strip().lower()
                kind = "negative" if raw_kind in ("negative", "neg", "-") else "positive"
                norm_samples.append(
                    {
                        "lon": float(s["lon"]),
                        "lat": float(s["lat"]),
                        "lado": int(s.get("lado") or default_lado),
                        "kind": kind,
                    }
                )
        if not norm_samples:
            norm_samples = [
                {
                    "lon": float(lon),
                    "lat": float(lat),
                    "lado": default_lado,
                    "kind": "positive",
                }
            ]

        pos_sample_defs = [s for s in norm_samples if s["kind"] == "positive"]
        if not pos_sample_defs:
            raise ValueError("É necessário ao menos uma amostra positiva (+ Classe) para definir o alvo.")

        first_pos = pos_sample_defs[0]
        lon = first_pos["lon"]
        lat = first_pos["lat"]
        lado = first_pos["lado"]

        bundle = self.get_year_bundle(
            ano=ano, project=project, on_progress=on_progress, access_token=access_token
        )
        fm_n = bundle["fm_n"]
        mos = bundle["mos"]
        harm = bundle["harm"]
        fm_bandas = bundle["fm_bandas"]
        mos_bandas = bundle["mos_bandas"]
        nomes_h = bundle["nomes_h"]
        indices_h = bundle["indices_h"]
        n_harm_terms = bundle["n_harm_terms"]

        area = self.janela(lon, lat, lado)

        # 1. Read all sample signatures in a single getInfo() call
        if on_progress:
            if len(norm_samples) > 1:
                on_progress(
                    f'Lendo {len(norm_samples)} amostras de "{label}" no Earth Engine…',
                    "Earth Engine",
                )
            else:
                on_progress(f'Lendo assinatura de "{label}" no Earth Engine…', "Earth Engine")

        req_dict: Dict[str, Any] = {}
        serialized_samples: List[Dict[str, Any]] = []
        for idx, s in enumerate(norm_samples):
            s_area = self.janela(s["lon"], s["lat"], s["lado"])
            req_dict[f"mos_{idx}"] = self._media(mos, s_area)
            if fm_n is not None:
                req_dict[f"fm_{idx}"] = self._media(fm_n, s_area)
            if harm is not None:
                req_dict[f"h_{idx}"] = self._media(harm, s_area)
            cx = (math.floor(s["lon"] / GRAU) + 0.5) * GRAU
            cy = (math.floor(s["lat"] / GRAU) + 0.5) * GRAU
            hh = s["lado"] * GRAU / 2.0
            serialized_samples.append(
                {
                    "lon": s["lon"],
                    "lat": s["lat"],
                    "lado": s["lado"],
                    "kind": s["kind"],
                    "box": [[cy - hh, cx - hh], [cy + hh, cx + hh]],
                }
            )

        vals = ee.Dictionary(req_dict).getInfo()

        def extract_vec(d: Optional[Dict[str, Any]], names: List[str]) -> Optional[List[float]]:
            if not d or not names:
                return None
            vec = [d.get(b) for b in names]
            return [float(x) for x in vec] if all(x is not None for x in vec) else None

        pos_sigs: List[Dict[str, Any]] = []
        neg_sigs: List[Dict[str, Any]] = []
        for idx, s in enumerate(norm_samples):
            s_fm = extract_vec(vals.get(f"fm_{idx}"), fm_bandas)
            s_mos = extract_vec(vals.get(f"mos_{idx}"), mos_bandas)
            s_h_raw = vals.get(f"h_{idx}") if harm is not None else None
            s_h = s_h_raw if (harm is not None and extract_vec(s_h_raw, nomes_h) is not None) else None
            if not s_fm and not s_mos and not s_h:
                raise ValueError(
                    "A amostra clicada não possui dados válidos em nenhuma fonte (feature map, mosaico ou harmônicos). "
                    "Clique em outro ponto sobre o mosaico."
                )
            sig = {"fm": s_fm, "mos": s_mos, "h": s_h}
            if s["kind"] == "negative":
                neg_sigs.append(sig)
            else:
                pos_sigs.append(sig)

        if not pos_sigs:
            raise ValueError(
                "Nenhuma amostra positiva válida encontrada. Clique em um exemplo da classe sobre o mosaico."
            )

        pos_fm_vecs = [s["fm"] for s in pos_sigs if s["fm"] is not None]
        pos_mos_vecs = [s["mos"] for s in pos_sigs if s["mos"] is not None]
        pos_h_dicts = [s["h"] for s in pos_sigs if s["h"] is not None]
        neg_fm_vecs = [s["fm"] for s in neg_sigs if s["fm"] is not None]
        neg_mos_vecs = [s["mos"] for s in neg_sigs if s["mos"] is not None]
        neg_h_dicts = [s["h"] for s in neg_sigs if s["h"] is not None]

        fm_vec = pos_fm_vecs[0] if pos_fm_vecs else None
        mos_vec = pos_mos_vecs[0] if pos_mos_vecs else None
        h_dict = pos_h_dicts[0] if pos_h_dicts else None

        faltam: List[str] = []
        if not pos_fm_vecs:
            faltam.append("feature map")
        if not pos_mos_vecs:
            faltam.append("mosaico")
        if harm is not None and not pos_h_dicts:
            faltam.append("harmônicos")

        # 2. Optional neighborhood smoothing
        def suave(img: Any) -> Any:
            if img is None or not suavizar or lado <= 1:
                return img
            return img.reduceNeighborhood(
                reducer=ee.Reducer.mean(),
                kernel=ee.Kernel.square(radius=(lado - 1) / 2.0 * 30.0, units="meters"),
            ).rename(img.bandNames())

        fm_uso = suave(fm_n)
        mos_uso = suave(mos)
        harm_uso = suave(harm)

        scope_bounds, vista, _scope_label = self.resolve_analysis_scope(analysis_scope, bounds)
        # When an explicit broad analysis_scope is active, ignore zoomed-in click zoom for scale!
        eff_zoom = None if (isinstance(analysis_scope, dict) and analysis_scope.get("mode") in ("radius", "bbox")) else zoom
        escala = self.compute_scale_from_viewport(scope_bounds, eff_zoom)

        # 3. Weights division
        p_fm = float(cfg["peso_fm"])
        p_mos = float(cfg["peso_mos"])
        p_harm = float(cfg["peso_harm"]) if harm is not None else 0.0
        tot = (p_fm + p_mos + p_harm) or 1.0
        dv = {"fm": p_fm / tot, "mos": p_mos / tot, "harm": p_harm / tot}

        # 4. Single-prototype & multi-prototype distance builders
        def _min_dist(imgs: List[Any]) -> Any:
            if len(imgs) == 1:
                return imgs[0]
            return ee.ImageCollection(imgs).min().rename("d")

        def distancia_fm_for(vec: List[float]) -> Any:
            t = ee.Image.constant(vec).rename(fm_bandas)
            if metrica == "cosseno":
                nt = math.sqrt(sum(x * x for x in vec)) or 1e-6
                dot = fm_uso.multiply(t).reduce(ee.Reducer.sum())
                nx = fm_uso.pow(2).reduce(ee.Reducer.sum()).sqrt().max(1e-6)
                return ee.Image(1).subtract(dot.divide(nx.multiply(nt))).rename("d")
            return fm_uso.subtract(t).pow(2).reduce(ee.Reducer.mean()).sqrt().rename("d")

        dp_mos_img = None
        if (pos_mos_vecs or neg_mos_vecs) and dv["mos"] > 0:
            dp = mos_uso.reduceRegion(
                reducer=ee.Reducer.stdDev(),
                geometry=vista,
                scale=escala,
                bestEffort=True,
                maxPixels=int(1e6),
            )
            dp_list = ee.List([ee.Algorithms.If(dp.get(b), dp.get(b), 1e-6) for b in mos_bandas])
            dp_mos_img = ee.Image.constant(dp_list).rename(mos_bandas).max(1e-6)

        def distancia_mos_for(vec: List[float]) -> Any:
            t = ee.Image.constant(vec).rename(mos_bandas)
            return mos_uso.subtract(t).divide(dp_mos_img).pow(2).reduce(ee.Reducer.mean()).sqrt().rename("d")

        def distancia_harm_for(hd: Dict[str, float]) -> Any:
            per_idx = []
            for idx in indices_h:
                d2 = harm_uso.select(f"constante_{idx}").subtract(hd[f"constante_{idx}"]).pow(2)
                for k in range(1, n_harm_terms + 1):
                    for fn_name in ("cos", "sin"):
                        b = f"{fn_name}{k}_{idx}"
                        d2 = d2.add(harm_uso.select(b).subtract(hd[b]).pow(2).multiply(0.5))
                per_idx.append(d2.rename("d2"))
            return ee.ImageCollection(per_idx).mean().sqrt().rename("d")

        fontes: List[Dict[str, Any]] = []
        if pos_fm_vecs and dv["fm"] > 0:
            fontes.append(
                {
                    "key": "fm",
                    "short": "Contexto Espacial",
                    "nome": f"Contexto Espacial (FM · {metrica})",
                    "d": _min_dist([distancia_fm_for(v) for v in pos_fm_vecs]),
                    "d_neg": _min_dist([distancia_fm_for(v) for v in neg_fm_vecs]) if neg_fm_vecs else None,
                    "w": dv["fm"],
                    "max": 0.3 if metrica == "cosseno" else 0.25,
                }
            )
        if pos_mos_vecs and dv["mos"] > 0:
            fontes.append(
                {
                    "key": "mos",
                    "short": "Espectro",
                    "nome": "Espectro (mosaico)",
                    "d": _min_dist([distancia_mos_for(v) for v in pos_mos_vecs]),
                    "d_neg": _min_dist([distancia_mos_for(v) for v in neg_mos_vecs]) if neg_mos_vecs else None,
                    "w": dv["mos"],
                    "max": 2.0,
                }
            )
        if pos_h_dicts and dv["harm"] > 0:
            fontes.append(
                {
                    "key": "harm",
                    "short": "Contexto Temporal",
                    "nome": "Contexto Temporal (harmônicos)",
                    "d": _min_dist([distancia_harm_for(hd) for hd in pos_h_dicts]),
                    "d_neg": _min_dist([distancia_harm_for(hd) for hd in neg_h_dicts]) if neg_h_dicts else None,
                    "w": dv["harm"],
                    "max": 0.3,
                }
            )

        if not fontes:
            raise ValueError("Todos os pesos estão em zero ou o alvo não tem dados nas fontes ativas.")

        # 5. Normalization ('posto' or 'mediana') — ALWAYS fitted on positive distance so D+ and D- stay comparable
        pcts = list(range(0, 102, 2))

        def fit_posto_params(img: Any) -> Tuple[Any, List[float]]:
            tab = img.reduceRegion(
                reducer=ee.Reducer.percentile(pcts),
                geometry=vista,
                scale=escala,
                bestEffort=True,
                maxPixels=int(1e6),
            )
            xs = ee.List(
                [ee.Number(tab.get(f"d_p{q}")).add(i * 1e-7) for i, q in enumerate(pcts)]
            )
            ys = [q / 100.0 for q in pcts]
            return xs, ys

        def mediana(img: Any) -> Any:
            med = img.reduceRegion(
                reducer=ee.Reducer.percentile([50]),
                geometry=vista,
                scale=escala,
                bestEffort=True,
                maxPixels=int(1e6),
            )
            return ee.Number(med.values().get(0)).max(1e-6)

        for f in fontes:
            if normalizacao == "posto":
                xs, ys = fit_posto_params(f["d"])
                f["n"] = f["d"].interpolate(xs, ys, "clamp").rename("d")
                f["n_neg"] = (
                    f["d_neg"].interpolate(xs, ys, "clamp").rename("d")
                    if f.get("d_neg") is not None
                    else None
                )
            else:
                med_val = mediana(f["d"])
                f["n"] = f["d"].divide(med_val).rename("d")
                f["n_neg"] = (
                    f["d_neg"].divide(med_val).rename("d")
                    if f.get("d_neg") is not None
                    else None
                )

        def combine_normalized(items: List[Tuple[Any, float]]) -> Any:
            if regra == "todas":
                return ee.ImageCollection([img for img, _ in items]).max().rename("d")
            wt = sum(w for _, w in items) or 1.0
            weighted = [img.multiply(w / wt) for img, w in items]
            out = weighted[0]
            for nxt in weighted[1:]:
                out = out.add(nxt)
            return out.rename("d")

        w_tot = sum(f["w"] for f in fontes)
        d_img = combine_normalized([(f["n"], f["w"]) for f in fontes])

        neg_items = [(f["n_neg"], f["w"]) for f in fontes if f.get("n_neg") is not None]
        d_neg_img = combine_normalized(neg_items) if neg_items else None

        # 6. Compute percentile threshold [perc, 50] over viewport on positive distance D+
        if on_progress:
            on_progress(f'Calculando similaridade (minimalDistance) para "{label}"…', "Earth Engine")
        stats = (
            d_img.reduceRegion(
                reducer=ee.Reducer.percentile([perc, 50]),
                geometry=vista,
                scale=escala,
                bestEffort=True,
                maxPixels=int(1e6),
            )
            .getInfo()
        )
        pk = stats.get(f"d_p{perc}")
        p50 = stats.get("d_p50")

        if pk is None or p50 is None:
            raise ValueError("Sem pixels válidos na área visível do mapa para calcular a similaridade.")

        pos_mask = d_img.lte(pk)
        excluded_mask = None
        if d_neg_img is not None:
            mask_img = pos_mask.And(d_img.lt(d_neg_img)).selfMask().rename("mask")
            excluded_mask = pos_mask.And(d_img.gte(d_neg_img)).selfMask().rename("excluded")
        else:
            mask_img = pos_mask.selfMask().rename("mask")
        hex_color = self._hex_clean(color)

        if on_progress:
            on_progress(
                f'Gerando camadas do mapa (modo DEBUG) para "{label}"…'
                if debug
                else f'Gerando camadas de visualização para "{label}"…',
                "Earth Engine",
            )

        tile_url_mask = mask_img.getMapId({"palette": [hex_color]})["tile_fetcher"].url_format
        tile_url_distance = d_img.getMapId(
            {"min": 0, "max": max(p50 * 1.2, 1e-4), "palette": PALETA_DIST}
        )["tile_fetcher"].url_format

        debug_layers: List[Dict[str, Any]] = []
        layer_errors: List[str] = []
        if debug:
            norm_label = "Percentil" if normalizacao == "posto" else "Norm. (÷ mediana)"
            norm_max = 0.5 if normalizacao == "posto" else 1.5
            for f in fontes:
                try:
                    raw_url = f["d"].getMapId(
                        {"min": 0, "max": f["max"], "palette": PALETA_DIST}
                    )["tile_fetcher"].url_format
                    debug_layers.append(
                        {
                            "id": f"target_src_dist_{target_id}_{f['key']}",
                            "name": f"[DEBUG] Distância · {f['nome']} ({label})",
                            "color": "#7ad151",
                            "opacity": 0.55,
                            "kind": "source_distance",
                            "source": f["key"],
                            "tile_url": raw_url,
                        }
                    )
                except Exception as exc:
                    layer_errors.append(f"distância {f['key']}: {exc}")

                try:
                    norm_url = f["n"].getMapId(
                        {"min": 0, "max": norm_max, "palette": PALETA_DIST}
                    )["tile_fetcher"].url_format
                    debug_layers.append(
                        {
                            "id": f"target_src_norm_{target_id}_{f['key']}",
                            "name": f"[DEBUG] {norm_label} · {f['short']} ({label})",
                            "color": "#22a884",
                            "opacity": 0.55,
                            "kind": "source_normalized",
                            "source": f["key"],
                            "tile_url": norm_url,
                        }
                    )
                except Exception as exc:
                    layer_errors.append(f"normalizada {f['key']}: {exc}")

            if d_neg_img is not None:
                try:
                    neg_dist_url = d_neg_img.getMapId(
                        {"min": 0, "max": max(p50 * 1.2, 1e-4), "palette": PALETA_DIST}
                    )["tile_fetcher"].url_format
                    debug_layers.append(
                        {
                            "id": f"target_neg_dist_{target_id}",
                            "name": f"[DEBUG] Distância negativa (−) · {label}",
                            "color": "#f43f5e",
                            "opacity": 0.55,
                            "kind": "negative_distance",
                            "tile_url": neg_dist_url,
                        }
                    )
                except Exception as exc:
                    layer_errors.append(f"distância negativa: {exc}")

            if excluded_mask is not None:
                try:
                    excl_url = excluded_mask.getMapId({"palette": ["ef4444"]})[
                        "tile_fetcher"
                    ].url_format
                    debug_layers.append(
                        {
                            "id": f"target_neg_excluded_{target_id}",
                            "name": f"[DEBUG] Excluídos por não-classe (−) · {label}",
                            "color": "#ef4444",
                            "opacity": 0.72,
                            "kind": "negative_excluded",
                            "tile_url": excl_url,
                        }
                    )
                except Exception as exc:
                    layer_errors.append(f"excluídos por não-classe: {exc}")

        debug_info: Dict[str, Any] = {
            "debug": debug,
            "metrica": metrica,
            "normalizacao": normalizacao,
            "regra": regra,
            "suavizar": suavizar,
            "lado": lado,
            "perc": perc,
            "scale_m": escala,
            "threshold_pk": round(float(pk), 4),
            "median_p50": round(float(p50), 4),
            "n_positive": len(pos_sigs),
            "n_negative": len(neg_sigs),
            "samples": serialized_samples,
            "sources": [
                {
                    "key": f["key"],
                    "label": f["short"],
                    "name": f["nome"],
                    "weight_pct": round(f["w"] / w_tot * 100),
                }
                for f in fontes
            ],
            "missing_sources": faltam,
        }
        if layer_errors:
            debug_info["layer_errors"] = layer_errors

        # Estimate area (ha) and main clusters inside viewport for grounded AI context
        if on_progress:
            on_progress(f'Identificando manchas principais de "{label}"…', "Earth Engine")
        clusters = self._extract_clusters(mask_img, vista, escala, max_clusters=6)

        sources_desc = " · ".join(
            f"{f['short']} {round(f['w'] / w_tot * 100)}%" for f in fontes
        )
        samples_desc = (
            f" [{len(pos_sigs)} +, {len(neg_sigs)} −]"
            if (len(pos_sigs) > 1 or len(neg_sigs) > 0)
            else ""
        )
        summary = (
            f"Alvo '{label}'{samples_desc} ({lado}×{lado} px em {lat:.5f}, {lon:.5f}). "
            f"Fontes: {sources_desc}. Limiar top {perc}%: ≤ {pk:.3f} (mediana {p50:.3f})."
        )

        result = TargetResult(
            target_id=target_id,
            label=label,
            color=f"#{hex_color}",
            lon=lon,
            lat=lat,
            lado=lado,
            perc=perc,
            area_geom=area,
            fm_vec=fm_vec,
            mos_vec=mos_vec,
            harm_dict=h_dict,
            distance_img=d_img,
            mask_img=mask_img,
            threshold_pk=float(pk),
            median_p50=float(p50),
            tile_url_mask=tile_url_mask,
            tile_url_distance=tile_url_distance,
            summary=summary,
            missing_sources=faltam,
            samples=serialized_samples,
            n_positive=len(pos_sigs),
            n_negative=len(neg_sigs),
            neg_distance_img=d_neg_img,
        )

        with self._lock:
            self._sessions.setdefault(session_id, {})[target_id] = result

        target_box = serialized_samples[0]["box"]

        return {
            "target_id": target_id,
            "label": label,
            "color": f"#{hex_color}",
            "lon": lon,
            "lat": lat,
            "lado": lado,
            "perc": perc,
            "scale_m": escala,
            "threshold_pk": round(float(pk), 4),
            "median_p50": round(float(p50), 4),
            "tile_url_mask": tile_url_mask,
            "tile_url_distance": tile_url_distance,
            "target_box": target_box,
            "samples": serialized_samples,
            "n_positive": len(pos_sigs),
            "n_negative": len(neg_sigs),
            "clusters": clusters,
            "summary": summary,
            "missing_sources": faltam,
            "debug_layers": debug_layers,
            "debug_info": debug_info,
        }

    @staticmethod
    def _viewport_diagonal_m(bounds: List[float]) -> float:
        west, south, east, north = bounds
        center_lat = (south + north) / 2.0
        dx = abs(east - west) * 111319.49 * max(0.2, math.cos(math.radians(center_lat)))
        dy = abs(north - south) * 111319.49
        return math.hypot(dx, dy)

    @staticmethod
    def resolve_analysis_scope(
        analysis_scope: Optional[Dict[str, Any]],
        fallback_bounds: List[float],
    ) -> Tuple[List[float], Any, str]:
        """
        Convert an `analysis_scope` dict ('viewport' | 'radius' | 'bbox') into:
        - `scope_bounds`: [west, south, east, north]
        - `scope_geom`: ee.Geometry (exact circle for radius, Rectangle otherwise)
        - `scope_label`: human-readable label
        """
        if isinstance(analysis_scope, dict):
            mode = analysis_scope.get("mode")
            if (
                mode == "radius"
                and analysis_scope.get("center_lat") is not None
                and analysis_scope.get("center_lon") is not None
            ):
                clat = float(analysis_scope["center_lat"])
                clon = float(analysis_scope["center_lon"])
                rkm = max(2.0, min(150.0, float(analysis_scope.get("radius_km") or 25.0)))
                dlat = rkm / 111.32
                dlon = rkm / (111.32 * max(0.2, math.cos(math.radians(clat))))
                s_bounds = [
                    round(clon - dlon, 5),
                    round(clat - dlat, 5),
                    round(clon + dlon, 5),
                    round(clat + dlat, 5),
                ]
                s_geom = ee.Geometry.Point([clon, clat]).buffer(rkm * 1000.0)
                s_label = str(analysis_scope.get("label") or f"Raio de {int(round(rkm))} km")
                return s_bounds, s_geom, s_label

            if mode == "bbox" and isinstance(analysis_scope.get("bounds"), list) and len(analysis_scope["bounds"]) == 4:
                s_bounds = [float(x) for x in analysis_scope["bounds"]]
                s_geom = ee.Geometry.Rectangle(s_bounds, None, False)
                s_label = str(analysis_scope.get("label") or "Região selecionada")
                return s_bounds, s_geom, s_label

        s_bounds = [float(x) for x in fallback_bounds]
        return s_bounds, ee.Geometry.Rectangle(s_bounds, None, False), "Área visível do mapa"

    def compute_island_count(
        self,
        session_id: str,
        bounds: List[float],
        analysis_scope: Optional[Dict[str, Any]] = None,
        reference_point: Optional[Dict[str, Any]] = None,
        ano: int = 2020,
        highlight_color: str = DEFAULT_HIGHLIGHT_COLOR,
        project: Optional[str] = None,
        debug: bool = False,
        access_token: Optional[str] = None,
    ) -> Dict[str, Any]:
        """
        High-resolution (30 m) topological island detector over a broad scope:
        1. Separates land vs. water using the 30 m coastal mosaic (MNDWI & NDWI).
        2. Vectorizes connected land components over a padded bounding box so the
           continental mainland touches the outer border ring.
        3. Removes continental landmasses touching the outer border -> every
           remaining land polygon inside `scope_geom` with area >= 0.18 ha is a true island!
        """
        with self._ee_context(project=project, access_token=access_token):
            return self._compute_island_count_locked(
                session_id=session_id,
                bounds=bounds,
                analysis_scope=analysis_scope,
                reference_point=reference_point,
                ano=ano,
                highlight_color=highlight_color,
                project=project,
                debug=debug,
                access_token=access_token,
            )

    def _compute_island_count_locked(
        self,
        session_id: str,
        bounds: List[float],
        analysis_scope: Optional[Dict[str, Any]] = None,
        reference_point: Optional[Dict[str, Any]] = None,
        ano: int = 2020,
        highlight_color: str = DEFAULT_HIGHLIGHT_COLOR,
        project: Optional[str] = None,
        debug: bool = False,
        access_token: Optional[str] = None,
    ) -> Dict[str, Any]:
        bundle = self.get_year_bundle(ano=ano, project=project, access_token=access_token)
        mos = bundle["mos"]

        scope_bounds, scope_geom, scope_label = self.resolve_analysis_scope(analysis_scope, bounds)
        west, south, east, north = scope_bounds
        diag_km = self._viewport_diagonal_m(scope_bounds) / 1000.0

        # Pad bounding box by ~18% (min 0.06 deg ~ 6.5 km) so mainland reliably touches the outer ring
        pad_lon = max((east - west) * 0.18, 0.06)
        pad_lat = max((north - south) * 0.18, 0.06)
        pw, ps, pe, pn = west - pad_lon, south - pad_lat, east + pad_lon, north + pad_lat
        padded_rect = ee.Geometry.Rectangle([pw, ps, pe, pn], None, False)

        # Thin outer boundary ring of padded_rect to identify continental mainland polygons
        outer_ring = ee.Geometry.MultiLineString(
            [
                [[pw, ps], [pe, ps]],
                [[pe, ps], [pe, pn]],
                [[pe, pn], [pw, pn]],
                [[pw, pn], [pw, ps]],
            ]
        ).buffer(180)

        # Separate true sea/bay water from mountain shadows using connected water body size (>= 120 px ~ 10.8 ha)
        raw_water = (
            mos.select("MNDWI")
            .gt(125)
            .And(mos.select("NDWI").gt(120))
            .And(mos.select("nir").lt(35))
        )
        sea_water = raw_water.selfMask().connectedPixelCount(128, True).gte(120).unmask(0)
        land_mask = sea_water.Not().selfMask().toInt().rename("land")

        # Keep fine 30 m resolution up to ~90 km diagonal; 60 m for huge regional scopes
        vec_scale = 30 if diag_km <= 90 else 60
        vectors = land_mask.reduceToVectors(
            geometry=padded_rect,
            scale=vec_scale,
            geometryType="polygon",
            eightConnected=True,
            bestEffort=True,
            maxPixels=int(2e7),
            tileScale=4,
        )

        has_ref = bool(
            isinstance(reference_point, dict)
            and reference_point.get("lat") is not None
            and reference_point.get("lon") is not None
        )
        ref_geom = (
            ee.Geometry.Point([float(reference_point["lon"]), float(reference_point["lat"])])
            if has_ref
            else scope_geom.centroid(maxError=100)
        )
        ref_label = str(reference_point.get("name") or "Referência") if has_ref else scope_label

        # Exclude polygons touching the outer border (mainland continent) & keep polygons inside scope
        min_area_ha = 0.18 if vec_scale == 30 else 0.72  # >= 2 pixels

        def annotate_island(feat: Any) -> Any:
            geom = feat.geometry()
            area_ha = geom.area(maxError=vec_scale).divide(10000.0)
            centroid = geom.centroid(maxError=vec_scale)
            coords = centroid.coordinates()
            bbox = geom.bounds(maxError=vec_scale).coordinates().get(0)
            dist_m = geom.distance(ref_geom, maxError=vec_scale)
            touches_border = geom.intersects(outer_ring, maxError=vec_scale)
            in_scope = centroid.intersects(scope_geom, maxError=vec_scale)
            return feat.set(
                {
                    "area_ha": area_ha,
                    "lon": coords.get(0),
                    "lat": coords.get(1),
                    "bbox_coords": bbox,
                    "min_dist_m": dist_m,
                    "touches_border": touches_border,
                    "in_scope": in_scope,
                }
            )

        islands_fc = (
            vectors.map(annotate_island)
            .filter(ee.Filter.eq("touches_border", False))
            .filter(ee.Filter.eq("in_scope", True))
            .filter(ee.Filter.gte("area_ha", min_area_ha))
        )

        # Single getInfo() fetching exact count, area totals, breakdown, and up to 150 island records
        props_list = (
            islands_fc.sort("min_dist_m", True)
            .limit(150)
            .toList(150)
            .map(lambda f: ee.Feature(f).toDictionary(["lon", "lat", "area_ha", "min_dist_m", "bbox_coords"]))
        )
        summary_dict = ee.Dictionary(
            {
                "total_count": islands_fc.size(),
                "total_area_ha": islands_fc.aggregate_sum("area_ha"),
                "small_lt_5ha": islands_fc.filter(ee.Filter.lt("area_ha", 5.0)).size(),
                "medium_5_50ha": islands_fc.filter(ee.Filter.gte("area_ha", 5.0))
                .filter(ee.Filter.lt("area_ha", 50.0))
                .size(),
                "large_gt_50ha": islands_fc.filter(ee.Filter.gte("area_ha", 50.0)).size(),
                "min_dist_m": islands_fc.aggregate_min("min_dist_m"),
                "median_dist_m": islands_fc.aggregate_mean("min_dist_m"),
                "items": props_list,
            }
        ).getInfo()

        total_count = int(summary_dict.get("total_count") or 0)
        total_area_ha = round(float(summary_dict.get("total_area_ha") or 0.0), 1)
        size_breakdown = {
            "pequenas (< 5 ha)": int(summary_dict.get("small_lt_5ha") or 0),
            "médias (5–50 ha)": int(summary_dict.get("medium_5_50ha") or 0),
            "grandes (> 50 ha)": int(summary_dict.get("large_gt_50ha") or 0),
        }

        raw_items = summary_dict.get("items") or []
        all_items: List[Dict[str, Any]] = []
        for idx, p in enumerate(raw_items, start=1):
            if not isinstance(p, dict) or p.get("lon") is None or p.get("lat") is None:
                continue
            coords = p.get("bbox_coords") or []
            bbox = None
            if coords:
                xs = [c[0] for c in coords]
                ys = [c[1] for c in coords]
                bbox = [round(min(xs), 5), round(min(ys), 5), round(max(xs), 5), round(max(ys), 5)]
            all_items.append(
                {
                    "rank": idx,
                    "lon": round(float(p["lon"]), 5),
                    "lat": round(float(p["lat"]), 5),
                    "area_ha": round(float(p.get("area_ha") or 0), 2),
                    "min_dist_m": round(float(p.get("min_dist_m") or 0), 1),
                    "bbox": bbox,
                }
            )

        # Paint ALL detected islands in chosen highlight color (default violet)
        hl_hex = self._hex_clean(highlight_color)
        islands_img = ee.Image().byte().paint(islands_fc, 1).selfMask().rename("mask")
        tile_url_result = islands_img.getMapId({"palette": [hl_hex]})["tile_fetcher"].url_format
        result_label = f"{total_count} ilhas detectadas em {scope_label} ({vec_scale} m)"

        debug_layers: List[Dict[str, Any]] = []
        if debug:
            try:
                water_url = sea_water.selfMask().clip(scope_geom).getMapId(
                    {"palette": ["0284c7"]}
                )["tile_fetcher"].url_format
                debug_layers.append(
                    {
                        "id": "debug_island_sea_water",
                        "name": "[DEBUG] Máscara de água (MNDWI/NDWI)",
                        "color": "#0284c7",
                        "opacity": 0.5,
                        "tile_url": water_url,
                    }
                )
            except Exception:
                pass
            try:
                land_url = land_mask.clip(scope_geom).getMapId(
                    {"palette": ["d97706"]}
                )["tile_fetcher"].url_format
                debug_layers.append(
                    {
                        "id": "debug_island_land_mask",
                        "name": "[DEBUG] Máscara de terra (30 m)",
                        "color": "#d97706",
                        "opacity": 0.45,
                        "tile_url": land_url,
                    }
                )
            except Exception:
                pass

        with self._lock:
            self._sessions.setdefault(session_id, {})["__spatial_result__"] = TargetResult(
                target_id="__spatial_result__",
                label=result_label,
                color=f"#{hl_hex}",
                lon=float(reference_point["lon"]) if has_ref else (west + east) / 2.0,
                lat=float(reference_point["lat"]) if has_ref else (south + north) / 2.0,
                lado=1,
                perc=100,
                area_geom=scope_geom,
                fm_vec=None,
                mos_vec=None,
                harm_dict=None,
                distance_img=None,
                mask_img=islands_img,
                tile_url_mask=tile_url_result,
                tile_url_distance=None,
            )

        return {
            "relation_type": "count_islands",
            "label": result_label,
            "color": f"#{hl_hex}",
            "primary_target": "Ilhas",
            "reference_target": ref_label,
            "reference_point": (
                {"name": ref_label, "lat": float(reference_point["lat"]), "lon": float(reference_point["lon"])}
                if has_ref
                else None
            ),
            "scope_bounds": scope_bounds,
            "scope_label": scope_label,
            "total_count": total_count,
            "total_area_ha": total_area_ha,
            "size_breakdown": size_breakdown,
            "tiles_scanned": f"Varredura topológica completa em {vec_scale} m",
            "min_dist_m": round(float(summary_dict["min_dist_m"]), 1) if summary_dict.get("min_dist_m") is not None else None,
            "median_dist_m": round(float(summary_dict["median_dist_m"]), 1) if summary_dict.get("median_dist_m") is not None else None,
            "threshold_m": None,
            "scale_m": vec_scale,
            "tile_url_result": tile_url_result,
            "tile_url_distance_gradient": None,
            "clusters": all_items[:10],
            "all_points": [
                {"lat": it["lat"], "lon": it["lon"], "area_ha": it["area_ha"], "min_dist_m": it["min_dist_m"]}
                for it in all_items
            ],
            "debug_layers": debug_layers,
        }

    def compute_broad_count(
        self,
        session_id: str,
        primary_target_id: str,
        bounds: List[float],
        analysis_scope: Optional[Dict[str, Any]] = None,
        reference_point: Optional[Dict[str, Any]] = None,
        highlight_color: str = DEFAULT_HIGHLIGHT_COLOR,
        project: Optional[str] = None,
        access_token: Optional[str] = None,
    ) -> Dict[str, Any]:
        """
        Multi-tile high-resolution object counter for ANY clicked target class over a broad scope.
        Splits wide scopes into a 2x2 or 3x3 grid of sub-tiles so GEE vectorizes at fine
        resolution (30m-60m) without losing small objects or hitting maxPixels limits.
        """
        with self._ee_context(project=project, access_token=access_token):
            return self._compute_broad_count_locked(
                session_id=session_id,
                primary_target_id=primary_target_id,
                bounds=bounds,
                analysis_scope=analysis_scope,
                reference_point=reference_point,
                highlight_color=highlight_color,
            )

    def _compute_broad_count_locked(
        self,
        session_id: str,
        primary_target_id: str,
        bounds: List[float],
        analysis_scope: Optional[Dict[str, Any]] = None,
        reference_point: Optional[Dict[str, Any]] = None,
        highlight_color: str = DEFAULT_HIGHLIGHT_COLOR,
    ) -> Dict[str, Any]:
        sess = self._sessions.get(session_id, {})
        primary = sess.get(primary_target_id)
        if not primary or primary.mask_img is None:
            raise ValueError(f"Alvo '{primary_target_id}' não encontrado na sessão.")

        scope_bounds, scope_geom, scope_label = self.resolve_analysis_scope(analysis_scope, bounds)
        west, south, east, north = scope_bounds
        diag_km = self._viewport_diagonal_m(scope_bounds) / 1000.0

        # Choose tile grid & fine resolution automatically based on scope size
        if diag_km <= 28:
            grid_n, vec_scale = 1, 30
        elif diag_km <= 70:
            grid_n, vec_scale = 2, 45
        else:
            grid_n, vec_scale = 3, 60

        has_ref = bool(
            isinstance(reference_point, dict)
            and reference_point.get("lat") is not None
            and reference_point.get("lon") is not None
        )
        ref_lat = float(reference_point["lat"]) if has_ref else (south + north) / 2.0
        ref_lon = float(reference_point["lon"]) if has_ref else (west + east) / 2.0
        ref_label = str(reference_point.get("name") or "Referência") if has_ref else scope_label
        ref_geom = ee.Geometry.Point([ref_lon, ref_lat])

        zones = primary.mask_img.gt(0).selfMask().toInt().clip(scope_geom)
        min_area_ha = max(0.25, (vec_scale * vec_scale * 2.0) / 10000.0)

        dx = (east - west) / grid_n
        dy = (north - south) / grid_n

        # Build tiled FeatureCollection and merge server-side in GEE
        sub_collections = []
        for gx in range(grid_n):
            for gy in range(grid_n):
                tile_rect = ee.Geometry.Rectangle(
                    [west + gx * dx, south + gy * dy, west + (gx + 1) * dx, south + (gy + 1) * dy],
                    None,
                    False,
                ).intersection(scope_geom, maxError=vec_scale)
                sub_vec = zones.reduceToVectors(
                    geometry=tile_rect,
                    scale=vec_scale,
                    geometryType="polygon",
                    eightConnected=True,
                    bestEffort=True,
                    maxPixels=int(5e6),
                    tileScale=4,
                )
                sub_collections.append(sub_vec)

        merged_fc = ee.FeatureCollection(sub_collections).flatten()

        def annotate_obj(feat: Any) -> Any:
            geom = feat.geometry()
            area_ha = geom.area(maxError=vec_scale).divide(10000.0)
            coords = geom.centroid(maxError=vec_scale).coordinates()
            bbox = geom.bounds(maxError=vec_scale).coordinates().get(0)
            dist_m = geom.distance(ref_geom, maxError=vec_scale)
            return feat.set(
                {
                    "area_ha": area_ha,
                    "lon": coords.get(0),
                    "lat": coords.get(1),
                    "bbox_coords": bbox,
                    "min_dist_m": dist_m,
                }
            )

        valid_fc = merged_fc.map(annotate_obj).filter(ee.Filter.gte("area_ha", min_area_ha))
        sort_prop = "min_dist_m" if has_ref else "area_ha"
        ascending = True if has_ref else False

        props_list = (
            valid_fc.sort(sort_prop, ascending)
            .limit(120)
            .toList(120)
            .map(lambda f: ee.Feature(f).toDictionary(["lon", "lat", "area_ha", "min_dist_m", "bbox_coords"]))
        )
        summary_dict = ee.Dictionary(
            {
                "total_count": valid_fc.size(),
                "total_area_ha": valid_fc.aggregate_sum("area_ha"),
                "small_lt_5ha": valid_fc.filter(ee.Filter.lt("area_ha", 5.0)).size(),
                "medium_5_50ha": valid_fc.filter(ee.Filter.gte("area_ha", 5.0))
                .filter(ee.Filter.lt("area_ha", 50.0))
                .size(),
                "large_gt_50ha": valid_fc.filter(ee.Filter.gte("area_ha", 50.0)).size(),
                "min_dist_m": valid_fc.aggregate_min("min_dist_m"),
                "median_dist_m": valid_fc.aggregate_mean("min_dist_m"),
                "items": props_list,
            }
        ).getInfo()

        total_count = int(summary_dict.get("total_count") or 0)
        total_area_ha = round(float(summary_dict.get("total_area_ha") or 0.0), 1)
        size_breakdown = {
            "pequenas (< 5 ha)": int(summary_dict.get("small_lt_5ha") or 0),
            "médias (5–50 ha)": int(summary_dict.get("medium_5_50ha") or 0),
            "grandes (> 50 ha)": int(summary_dict.get("large_gt_50ha") or 0),
        }

        raw_items = summary_dict.get("items") or []
        all_items: List[Dict[str, Any]] = []
        for idx, p in enumerate(raw_items, start=1):
            if not isinstance(p, dict) or p.get("lon") is None or p.get("lat") is None:
                continue
            coords = p.get("bbox_coords") or []
            bbox = None
            if coords:
                xs = [c[0] for c in coords]
                ys = [c[1] for c in coords]
                bbox = [round(min(xs), 5), round(min(ys), 5), round(max(xs), 5), round(max(ys), 5)]
            all_items.append(
                {
                    "rank": idx,
                    "lon": round(float(p["lon"]), 5),
                    "lat": round(float(p["lat"]), 5),
                    "area_ha": round(float(p.get("area_ha") or 0), 2),
                    "min_dist_m": round(float(p.get("min_dist_m") or 0), 1),
                    "bbox": bbox,
                }
            )

        hl_hex = self._hex_clean(highlight_color)
        result_img = zones.selfMask().rename("mask")
        tile_url_result = result_img.getMapId({"palette": [hl_hex]})["tile_fetcher"].url_format
        result_label = f"{total_count} manchas de {primary.label} em {scope_label}"

        with self._lock:
            self._sessions[session_id]["__spatial_result__"] = TargetResult(
                target_id="__spatial_result__",
                label=result_label,
                color=f"#{hl_hex}",
                lon=primary.lon,
                lat=primary.lat,
                lado=primary.lado,
                perc=primary.perc,
                area_geom=scope_geom,
                fm_vec=None,
                mos_vec=None,
                harm_dict=None,
                distance_img=None,
                mask_img=result_img,
                tile_url_mask=tile_url_result,
                tile_url_distance=None,
            )

        return {
            "relation_type": "count",
            "label": result_label,
            "color": f"#{hl_hex}",
            "primary_target": primary.label,
            "reference_target": ref_label,
            "reference_point": (
                {"name": ref_label, "lat": ref_lat, "lon": ref_lon} if has_ref else None
            ),
            "scope_bounds": scope_bounds,
            "scope_label": scope_label,
            "total_count": total_count,
            "total_area_ha": total_area_ha,
            "size_breakdown": size_breakdown,
            "tiles_scanned": f"{grid_n * grid_n} sub-janelas ({grid_n}×{grid_n}) em {vec_scale} m",
            "min_dist_m": round(float(summary_dict["min_dist_m"]), 1) if summary_dict.get("min_dist_m") is not None else None,
            "median_dist_m": round(float(summary_dict["median_dist_m"]), 1) if summary_dict.get("median_dist_m") is not None else None,
            "threshold_m": None,
            "scale_m": vec_scale,
            "tile_url_result": tile_url_result,
            "tile_url_distance_gradient": None,
            "clusters": all_items[:10],
            "all_points": [
                {"lat": it["lat"], "lon": it["lon"], "area_ha": it["area_ha"], "min_dist_m": it["min_dist_m"]}
                for it in all_items
            ],
            "debug_layers": [],
        }

    def compute_spatial_relation(
        self,
        session_id: str,
        relation_type: str,
        primary_target_id: str,
        reference_target_id: Optional[str],
        bounds: List[float],
        zoom: Optional[int] = None,
        max_distance_m: Optional[float] = None,
        proximity_pct: int = 20,
        reference_point: Optional[Dict[str, Any]] = None,
        analysis_scope: Optional[Dict[str, Any]] = None,
        highlight_color: str = DEFAULT_HIGHLIGHT_COLOR,
        project: Optional[str] = None,
        access_token: Optional[str] = None,
    ) -> Dict[str, Any]:
        """
        Compute exact GEE spatial relationship for a primary target mask relative to either:
        - a second computed target mask (`reference_target_id`, e.g., Cities), OR
        - a named geographic reference point (`reference_point`, e.g., São Luís).
        """
        with self._ee_context(project=project, access_token=access_token):
            return self._compute_spatial_relation_locked(
                session_id=session_id,
                relation_type=relation_type,
                primary_target_id=primary_target_id,
                reference_target_id=reference_target_id,
                bounds=bounds,
                zoom=zoom,
                max_distance_m=max_distance_m,
                proximity_pct=proximity_pct,
                reference_point=reference_point,
                analysis_scope=analysis_scope,
                highlight_color=highlight_color,
            )

    def _compute_spatial_relation_locked(
        self,
        session_id: str,
        relation_type: str,
        primary_target_id: str,
        reference_target_id: Optional[str],
        bounds: List[float],
        zoom: Optional[int] = None,
        max_distance_m: Optional[float] = None,
        proximity_pct: int = 20,
        reference_point: Optional[Dict[str, Any]] = None,
        analysis_scope: Optional[Dict[str, Any]] = None,
        highlight_color: str = DEFAULT_HIGHLIGHT_COLOR,
    ) -> Dict[str, Any]:
        sess = self._sessions.get(session_id, {})
        primary = sess.get(primary_target_id)
        reference = sess.get(reference_target_id) if reference_target_id else None

        has_ref_point = bool(
            isinstance(reference_point, dict)
            and reference_point.get("lat") is not None
            and reference_point.get("lon") is not None
        )

        if not primary:
            raise ValueError(f"Alvo principal '{primary_target_id}' não encontrado na sessão.")
        if not reference and not has_ref_point:
            raise ValueError(
                f"Referência espacial não encontrada (alvo '{reference_target_id}' ou ponto de referência)."
            )

        scope_bounds, vista, scope_label = self.resolve_analysis_scope(analysis_scope, bounds)
        eff_zoom = None if (isinstance(analysis_scope, dict) and analysis_scope.get("mode") in ("radius", "bbox")) else zoom
        escala = self.compute_scale_from_viewport(scope_bounds, eff_zoom)
        dist_scale = max(30, escala)

        if has_ref_point and not reference:
            ref_lat = float(reference_point["lat"])
            ref_lon = float(reference_point["lon"])
            ref_label = str(reference_point.get("name") or "Referência")
            diag_m = min(300000.0, max(25000.0, self._viewport_diagonal_m(scope_bounds) * 1.3))
            ref_fc = ee.FeatureCollection([ee.Feature(ee.Geometry.Point([ref_lon, ref_lat]))])
            dist_m = (
                ref_fc.distance(searchRadius=diag_m, maxError=dist_scale)
                .unmask(diag_m)
                .rename("dist_m")
            )
            norm_ref_point = {"name": ref_label, "lat": ref_lat, "lon": ref_lon}
        else:
            ref_label = reference.label
            ref_bin = reference.mask_img.unmask(0).gt(0).reproject("EPSG:3857", None, dist_scale)
            dist_m = (
                ref_bin.fastDistanceTransform(neighborhood=512, units="pixels", metric="squared_euclidean")
                .sqrt()
                .multiply(dist_scale)
                .unmask(512.0 * dist_scale)
                .rename("dist_m")
            )
            norm_ref_point = None

        prim_mask = primary.mask_img.gt(0)
        prim_dist = dist_m.updateMask(prim_mask)

        relation = (relation_type or "nearest").lower()
        result_label = f"{primary.label} ({relation}) {ref_label}"
        hl_hex = self._hex_clean(highlight_color)
        threshold_m: Optional[float] = None
        min_dist_m: Optional[float] = None
        median_dist_m: Optional[float] = None

        if relation == "overlap" and reference is not None:
            result_mask = prim_mask.And(reference.mask_img.unmask(0).gt(0)).selfMask().rename("mask")
            result_label = f"Sobreposição: {primary.label} ∩ {ref_label}"
            dist_grad_url = None
        elif relation == "compare":
            pct_stats = (
                prim_dist.reduceRegion(
                    reducer=ee.Reducer.percentile([10, 50, 90]),
                    geometry=vista,
                    scale=dist_scale,
                    bestEffort=True,
                    maxPixels=int(1e6),
                )
                .getInfo()
            )
            p10 = pct_stats.get("dist_m_p10") or 0
            p50 = pct_stats.get("dist_m_p50") or 500
            p90 = pct_stats.get("dist_m_p90") or 2000
            min_dist_m = float(p10)
            median_dist_m = float(p50)
            result_mask = prim_mask.selfMask().rename("mask")
            dist_grad_url = prim_dist.getMapId(
                {"min": p10, "max": max(p90, p10 + 100), "palette": ["00f5d4", "fee440", "f15bb5", "9b5de5"]}
            )["tile_fetcher"].url_format
        else:
            # 'nearest' or 'farthest'
            pct_list = [2, 5, proximity_pct, 50, 100 - proximity_pct, 95]
            pct_stats = (
                prim_dist.reduceRegion(
                    reducer=ee.Reducer.percentile(pct_list),
                    geometry=vista,
                    scale=dist_scale,
                    bestEffort=True,
                    maxPixels=int(1e6),
                )
                .getInfo()
            )
            p2 = pct_stats.get("dist_m_p2")
            p5 = pct_stats.get("dist_m_p5")
            p50 = pct_stats.get("dist_m_p50")
            p95 = pct_stats.get("dist_m_p95")

            if p50 is None:
                raise ValueError(
                    "Não foi possível calcular a proximidade espacial na área visível "
                    "(verifique se o alvo possui pixels válidos na tela)."
                )

            min_dist_m = float(p2) if p2 is not None else (float(p5) if p5 is not None else 0.0)
            median_dist_m = float(p50)

            if relation == "farthest":
                thresh = float(max_distance_m) if max_distance_m else float(pct_stats.get(f"dist_m_p{100 - proximity_pct}") or p50)
                threshold_m = thresh
                result_mask = prim_dist.gte(thresh).selfMask().rename("mask")
                result_label = f"{primary.label} mais distantes de {ref_label} (≥ {int(round(thresh))} m)"
            else:
                thresh = float(max_distance_m) if max_distance_m else float(pct_stats.get(f"dist_m_p{proximity_pct}") or p50)
                thresh = max(thresh, float(dist_scale))
                threshold_m = thresh
                result_mask = prim_dist.lte(thresh).selfMask().rename("mask")
                result_label = f"{primary.label} mais próximos de {ref_label} (≤ {int(round(thresh))} m)"

            dist_grad_url = prim_dist.getMapId(
                {
                    "min": max(0.0, min_dist_m),
                    "max": max(float(p95 or p50 * 2), min_dist_m + 100.0),
                    "palette": ["ffea00", "ff9f1c", "e71d36", "5a189a"],
                }
            )["tile_fetcher"].url_format

        tile_url_result = result_mask.getMapId({"palette": [hl_hex]})["tile_fetcher"].url_format

        # Extract top clusters from the spatial result mask sorted strictly by distance
        clusters = self._extract_clusters(
            result_mask,
            vista,
            dist_scale,
            distance_img=prim_dist,
            descending_dist=(relation == "farthest"),
            max_clusters=8,
        )

        # Store latest spatial result image on session for composite print rendering
        with self._lock:
            self._sessions[session_id]["__spatial_result__"] = TargetResult(
                target_id="__spatial_result__",
                label=result_label,
                color=f"#{hl_hex}",
                lon=primary.lon,
                lat=primary.lat,
                lado=primary.lado,
                perc=proximity_pct,
                area_geom=vista,
                fm_vec=None,
                mos_vec=None,
                harm_dict=None,
                distance_img=prim_dist,
                mask_img=result_mask,
                tile_url_mask=tile_url_result,
                tile_url_distance=dist_grad_url,
            )

        return {
            "relation_type": relation,
            "label": result_label,
            "color": f"#{hl_hex}",
            "primary_target": primary.label,
            "reference_target": ref_label,
            "reference_point": norm_ref_point,
            "scope_bounds": scope_bounds,
            "scope_label": scope_label,
            "threshold_m": round(threshold_m, 1) if threshold_m is not None else None,
            "min_dist_m": round(min_dist_m, 1) if min_dist_m is not None else None,
            "median_dist_m": round(median_dist_m, 1) if median_dist_m is not None else None,
            "scale_m": dist_scale,
            "tile_url_result": tile_url_result,
            "tile_url_distance_gradient": dist_grad_url,
            "clusters": clusters,
        }

    def _extract_clusters(
        self,
        mask_img: Any,
        vista: Any,
        escala: int,
        distance_img: Any = None,
        descending_dist: bool = False,
        max_clusters: int = 6,
    ) -> List[Dict[str, Any]]:
        """Vectorize the top patches in the viewport, filtering nulls & noise specks."""
        try:
            vec_scale = max(escala * 2, 90)
            zones = mask_img.gt(0).selfMask().toInt()
            vectors = zones.reduceToVectors(
                geometry=vista,
                scale=vec_scale,
                geometryType="polygon",
                eightConnected=True,
                bestEffort=True,
                maxPixels=int(1e6),
                tileScale=2,
            )

            def annotate_feat(feat: Any) -> Any:
                geom = feat.geometry()
                area_ha = geom.area(maxError=vec_scale).divide(10000.0)
                centroid = geom.centroid(maxError=vec_scale).coordinates()
                bbox = geom.bounds(maxError=vec_scale).coordinates().get(0)
                props: Dict[str, Any] = {
                    "area_ha": area_ha,
                    "lon": centroid.get(0),
                    "lat": centroid.get(1),
                    "bbox_coords": bbox,
                }
                if distance_img is not None:
                    d_stat = distance_img.reduceRegion(
                        reducer=ee.Reducer.min().combine(ee.Reducer.mean(), sharedInputs=True),
                        geometry=geom,
                        scale=vec_scale,
                        bestEffort=True,
                        maxPixels=int(1e5),
                    )
                    props["min_dist_m"] = d_stat.get("dist_m_min")
                    props["mean_dist_m"] = d_stat.get("dist_m_mean")
                return feat.set(props)

            annotated = vectors.map(annotate_feat)
            if distance_img is not None:
                annotated = annotated.filter(ee.Filter.notNull(["min_dist_m"]))
                # Filter single-pixel noise specks when computing distance rankings
                min_area_ha = max(0.5, (vec_scale * vec_scale * 2.0) / 10000.0)
                non_tiny = annotated.filter(ee.Filter.gte("area_ha", min_area_ha))
                annotated = ee.FeatureCollection(
                    ee.Algorithms.If(non_tiny.size().gt(0), non_tiny, annotated)
                )
                sort_prop = "min_dist_m"
                ascending = not descending_dist
            else:
                sort_prop = "area_ha"
                ascending = False

            top_feats = annotated.sort(sort_prop, ascending).limit(max_clusters).getInfo()

            clusters: List[Dict[str, Any]] = []
            for idx, feat in enumerate(top_feats.get("features", []), start=1):
                p = feat.get("properties", {})
                if p.get("lon") is None or p.get("lat") is None:
                    continue
                coords = p.get("bbox_coords") or []
                bbox = None
                if coords:
                    xs = [c[0] for c in coords]
                    ys = [c[1] for c in coords]
                    bbox = [round(min(xs), 5), round(min(ys), 5), round(max(xs), 5), round(max(ys), 5)]
                item: Dict[str, Any] = {
                    "rank": idx,
                    "lon": round(float(p["lon"]), 5),
                    "lat": round(float(p["lat"]), 5),
                    "area_ha": round(float(p.get("area_ha") or 0), 2),
                    "bbox": bbox,
                }
                if p.get("min_dist_m") is not None:
                    item["min_dist_m"] = round(float(p["min_dist_m"]), 1)
                if p.get("mean_dist_m") is not None:
                    item["mean_dist_m"] = round(float(p["mean_dist_m"]), 1)
                clusters.append(item)
            return clusters
        except Exception:
            return []

    def render_composite_print(
        self,
        session_id: str,
        bounds: List[float],
        ano: int = 2020,
        dimensions: int = 1024,
        reference_point: Optional[Dict[str, Any]] = None,
        clusters: Optional[List[Dict[str, Any]]] = None,
        all_points: Optional[List[Dict[str, Any]]] = None,
        analysis_scope: Optional[Dict[str, Any]] = None,
        highlight_color: str = DEFAULT_HIGHLIGHT_COLOR,
        project: Optional[str] = None,
        access_token: Optional[str] = None,
    ) -> bytes:
        """
        Render a crisp, CORS-free composite PNG print of the current map viewport
        directly from Google Earth Engine using proper alpha `.blend()` over the mosaic,
        annotated with target pins, named reference point + distance rings, numbered
        GEE cluster badges, legend, and cardinal orientation for Gemini Vision.
        """
        with self._ee_context(project=project, access_token=access_token):
            return self._render_composite_print_locked(
                session_id=session_id,
                bounds=bounds,
                ano=ano,
                dimensions=dimensions,
                reference_point=reference_point,
                clusters=clusters,
                all_points=all_points,
                analysis_scope=analysis_scope,
                highlight_color=highlight_color,
                project=project,
                access_token=access_token,
            )

    def _render_composite_print_locked(
        self,
        session_id: str,
        bounds: List[float],
        ano: int = 2020,
        dimensions: int = 1024,
        reference_point: Optional[Dict[str, Any]] = None,
        clusters: Optional[List[Dict[str, Any]]] = None,
        all_points: Optional[List[Dict[str, Any]]] = None,
        analysis_scope: Optional[Dict[str, Any]] = None,
        highlight_color: str = DEFAULT_HIGHLIGHT_COLOR,
        project: Optional[str] = None,
        access_token: Optional[str] = None,
    ) -> bytes:
        bundle = self.get_year_bundle(ano=ano, project=project, access_token=access_token)
        west, south, east, north = bounds
        region = ee.Geometry.Rectangle([west, south, east, north], None, False)

        # Base mosaic RGB
        cor_mos = bundle["cor_mos"]
        if len(cor_mos) == 3:
            composite = bundle["mos"].select(cor_mos).visualize(**bundle["mosaic_vis"])
        else:
            composite = bundle["fm_n"].select([0, 1, 2]).visualize(min=0, max=1)

        legend_items: List[Tuple[str, str]] = []
        target_pins: List[Tuple[float, float, str, str]] = []

        with self._lock:
            sess = dict(self._sessions.get(session_id, {}))

        # Properly alpha-blend each user target mask over mosaic
        for tid, tr in sess.items():
            if tid == "__spatial_result__":
                continue
            if tr.mask_img is not None:
                vis_mask = tr.mask_img.visualize(palette=[self._hex_clean(tr.color)], opacity=0.62)
                composite = composite.blend(vis_mask)
                legend_items.append((tr.label, tr.color))
                target_pins.append((tr.lon, tr.lat, tr.label, tr.color))

        # Properly alpha-blend spatial result mask on top (high contrast)
        spatial_tr = sess.get("__spatial_result__")
        if spatial_tr and spatial_tr.mask_img is not None:
            vis_res = spatial_tr.mask_img.visualize(
                palette=[self._hex_clean(spatial_tr.color)], opacity=0.88
            )
            composite = composite.blend(vis_res)
            legend_items.append((spatial_tr.label, spatial_tr.color))

        thumb_url = composite.getThumbURL(
            {
                "region": region,
                "dimensions": dimensions,
                "format": "png",
            }
        )

        resp = requests.get(thumb_url, timeout=60)
        resp.raise_for_status()

        img = Image.open(BytesIO(resp.content)).convert("RGBA")
        overlay = Image.new("RGBA", img.size, (0, 0, 0, 0))
        draw = ImageDraw.Draw(overlay)
        w, h = img.size

        # Load UTF-8 capable TrueType font (avoids missing-accent boxes on Portuguese text)
        font_sm = None
        font_badge = None
        for font_name in (
            "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
            "DejaVuSans.ttf",
            "segoeui.ttf",
            "arial.ttf",
        ):
            try:
                font_sm = ImageFont.truetype(font_name, 13)
                font_badge = ImageFont.truetype(font_name, 11)
                break
            except Exception:
                continue
        if font_sm is None:
            font_sm = ImageFont.load_default()
            font_badge = font_sm

        lon_span = max(east - west, 1e-6)
        lat_span = max(north - south, 1e-6)
        center_lat = (south + north) / 2.0
        m_per_lon = 111319.49 * max(0.2, math.cos(math.radians(center_lat)))
        m_per_lat = 111319.49

        def geo_to_px(lon_v: float, lat_v: float) -> Tuple[int, int]:
            return (
                int((lon_v - west) / lon_span * w),
                int((north - lat_v) / lat_span * h),
            )

        def draw_pill_text(x: int, y: int, text: str, fg: str = "#ffffff", bg=(15, 23, 42, 220)) -> None:
            tb = draw.textbbox((0, 0), text, font=font_sm)
            tw = (tb[2] - tb[0]) + 12
            th = (tb[3] - tb[1]) + 8
            x0 = max(4, min(w - tw - 4, x))
            y0 = max(4, min(h - th - 4, y))
            draw.rectangle((x0, y0, x0 + tw, y0 + th), fill=bg, outline=(148, 163, 184, 175))
            draw.text((x0 + 6, y0 + 3), text, fill=fg, font=font_sm)

        # Draw named reference point (e.g., São Luís) + concentric distance rings
        if (
            isinstance(reference_point, dict)
            and reference_point.get("lat") is not None
            and reference_point.get("lon") is not None
        ):
            rlon = float(reference_point["lon"])
            rlat = float(reference_point["lat"])
            rname = str(reference_point.get("name") or "Referência")
            rpx, rpy = geo_to_px(rlon, rlat)

            diag_km = self._viewport_diagonal_m(bounds) / 1000.0
            ring_kms = [2, 5, 10] if diag_km < 35 else ([5, 15, 30] if diag_km < 120 else [15, 40, 80])
            for rk in ring_kms:
                rx = int((rk * 1000.0 / m_per_lon) / lon_span * w)
                ry = int((rk * 1000.0 / m_per_lat) / lat_span * h)
                if 14 <= rx < w * 1.5 and 14 <= ry < h * 1.5:
                    draw.ellipse(
                        (rpx - rx, rpy - ry, rpx + rx, rpy + ry),
                        outline=(56, 189, 248, 175),
                        width=2,
                    )
                    if 0 <= rpx + rx - 18 < w - 35 and 0 <= rpy - 8 < h - 18:
                        draw_pill_text(rpx + rx - 14, rpy - 8, f"{rk} km", fg="#7dd3fc")

            if 0 <= rpx < w and 0 <= rpy < h:
                r = 11
                draw.ellipse((rpx - r, rpy - r, rpx + r, rpy + r), fill="#ef4444", outline="#ffffff", width=3)
                draw.line((rpx - 17, rpy, rpx + 17, rpy), fill="#ffffff", width=2)
                draw.line((rpx, rpy - 17, rpx, rpy + 17), fill="#ffffff", width=2)
                draw_pill_text(rpx + 15, rpy - 11, f"REF: {rname}", fg="#fecaca")
            legend_items.append((f"Referência: {rname}", "#ef4444"))

        # Draw user target sample pins
        for lon, lat, label, color in target_pins:
            px, py = geo_to_px(lon, lat)
            if 0 <= px < w and 0 <= py < h:
                r = 8
                draw.ellipse((px - r, py - r, px + r, py + r), outline="#ffffff", width=3, fill=color)
                draw_pill_text(px + 12, py - 10, f"Amostra: {label}")

        # Draw subtle cyan boundary circle when analysis_scope is radial
        if (
            isinstance(analysis_scope, dict)
            and analysis_scope.get("mode") == "radius"
            and analysis_scope.get("center_lat") is not None
            and analysis_scope.get("center_lon") is not None
        ):
            sclon = float(analysis_scope["center_lon"])
            sclat = float(analysis_scope["center_lat"])
            srkm = float(analysis_scope.get("radius_km") or 25.0)
            scpx, scpy = geo_to_px(sclon, sclat)
            srx = int((srkm * 1000.0 / m_per_lon) / lon_span * w)
            sry = int((srkm * 1000.0 / m_per_lat) / lat_span * h)
            draw.ellipse(
                (scpx - srx, scpy - sry, scpx + srx, scpy + sry),
                outline=(0, 229, 160, 220),
                width=3,
            )

        # Draw small dots for all counted objects (e.g., all 56 islands) before top #1..#8 badges
        hl_dot_rgba = self._hex_to_rgba(highlight_color, 225)
        hl_badge_rgba = self._hex_to_rgba(highlight_color, 245)
        hl_text_fg = self._contrast_text_color(highlight_color)

        if all_points:
            for pt in all_points[:150]:
                ppx, ppy = geo_to_px(float(pt["lon"]), float(pt["lat"]))
                if 0 <= ppx < w and 0 <= ppy < h:
                    draw.ellipse(
                        (ppx - 4, ppy - 4, ppx + 4, ppy + 4),
                        fill=hl_dot_rgba,
                        outline=(15, 23, 42, 230),
                        width=1,
                    )

        # Draw numbered GEE cluster badges (#1, #2, #3...) so Gemini Vision sees exact rankings
        if clusters:
            for cl in clusters[:8]:
                clon, clat = float(cl["lon"]), float(cl["lat"])
                rank = cl.get("rank", "")
                cpx, cpy = geo_to_px(clon, clat)
                if 0 <= cpx < w and 0 <= cpy < h:
                    r = 12
                    draw.ellipse(
                        (cpx - r, cpy - r, cpx + r, cpy + r),
                        fill=hl_badge_rgba,
                        outline=(255, 255, 255, 255),
                        width=2,
                    )
                    tag = f"#{rank}"
                    tb = draw.textbbox((0, 0), tag, font=font_badge)
                    draw.text(
                        (cpx - (tb[2] - tb[0]) // 2, cpy - (tb[3] - tb[1]) // 2 - 1),
                        tag,
                        fill=hl_text_fg,
                        font=font_badge,
                    )

        # Draw Legend box (top-left)
        if legend_items:
            box_h = 30 + len(legend_items) * 22
            draw.rectangle((10, 10, 410, 10 + box_h), fill=(15, 23, 42, 220), outline=(148, 163, 184, 180))
            draw.text((18, 16), "Legenda das Camadas (GEE):", fill="#f8fafc", font=font_sm)
            for i, (lbl, col) in enumerate(legend_items):
                y = 40 + i * 22
                draw.rectangle((18, y + 2, 30, y + 14), fill=col, outline="#ffffff")
                draw.text((38, y), lbl[:52], fill="#e2e8f0", font=font_sm)

        # Subtle compass labels for unambiguous cardinal reasoning
        draw_pill_text(w // 2 - 12, 8, "N", fg="#e2e8f0")
        draw_pill_text(w // 2 - 12, h - 28, "S", fg="#e2e8f0")
        draw_pill_text(w - 30, h // 2 - 10, "L", fg="#e2e8f0")
        draw_pill_text(8, h // 2 - 10, "O", fg="#e2e8f0")

        composed = Image.alpha_composite(img, overlay).convert("RGB")
        out = BytesIO()
        composed.save(out, format="PNG")
        return out.getvalue()

    def clear_session(self, session_id: str) -> None:
        with self._lock:
            self._sessions.pop(session_id, None)

    def remove_session_target(self, session_id: str, target_id: str) -> None:
        with self._lock:
            sess = self._sessions.get(session_id)
            if sess is not None:
                sess.pop(target_id, None)

    def clear_spatial_result(self, session_id: str) -> None:
        with self._lock:
            sess = self._sessions.get(session_id)
            if sess is not None:
                sess.pop("__spatial_result__", None)

    def get_session_target_ids(self, session_id: str) -> List[str]:
        with self._lock:
            sess = self._sessions.get(session_id, {})
            return [tid for tid in sess.keys() if tid != "__spatial_result__"]

    def get_session_targets_info(self, session_id: str) -> List[Dict[str, Any]]:
        with self._lock:
            sess = self._sessions.get(session_id, {})
            return [
                {
                    "target_id": tr.target_id,
                    "label": tr.label,
                    "color": tr.color,
                    "lon": tr.lon,
                    "lat": tr.lat,
                    "lado": tr.lado,
                    "perc": tr.perc,
                    "summary": tr.summary,
                }
                for tid, tr in sess.items()
                if tid != "__spatial_result__"
            ]
