/* Ask to the Map Anything — Frontend Controller */

(() => {
  const SESSION_ID = `sess_${Math.random().toString(36).slice(2, 10)}`;

  // State
  const state = {
    geeReady: false,
    currentQuestion: "",
    plan: null,
    analysisScope: null,     // { mode: 'viewport'|'radius'|'bbox', center_lat, center_lon, radius_km, label }
    questionBounds: null,    // Locked [w, s, e, n] for the active question so panning away never breaks prints/recompute
    questionZoom: null,
    targetIndex: 0,
    markingActive: false,
    markedTargets: [],       // [{ target_id, label, color, lon, lat, lado, perc, clusters, summary }]
    lastPrintPreview: null,
    lastAnalysisResponse: null,
    chatHistory: [],         // [{ role: 'user'|'assistant', text, focus }]
    currentSavedId: null,
    savedItems: [],
    layersRegistry: [],      // [{ id, name, color, leafletLayer, visible, opacity, isTile }]
    aiHighlightMarkers: [],  // [{ rank, lat, lon, marker }]
    config: {
      geminiApiKey: localStorage.getItem("atma_gemini_key") || "",
      geeProject: localStorage.getItem("atma_gee_project") || "",
      ano: 2020,
      perc: 5,
      peso_fm: 1.0,
      peso_mos: 0.5,
      peso_harm: 1.0,
      metrica: "euclidiana",
      normalizacao: "posto",
      regra: "media",
      suavizar: false,
      proximity_pct: 20,
      highlight_color: localStorage.getItem("atma_highlight_color") || "#a855f7",
      target1_color: localStorage.getItem("atma_target1_color") || "#00e5a0",
      target2_color: localStorage.getItem("atma_target2_color") || "#ff6b35",
      debug: localStorage.getItem("atma_debug_mode") === "true",
    },
  };

  // DOM References
  const $ = (id) => document.getElementById(id);
  const mapEl = $("map");
  const askForm = $("ask-form");
  const askInput = $("ask-input");
  const askSubmit = $("ask-submit");
  const exampleChips = $("example-chips");
  const markingBanner = $("marking-banner");
  const markingDot = $("marking-dot");
  const markingStep = $("marking-step");
  const markingPrompt = $("marking-prompt");
  const markingColor = $("marking-color");
  const markingScope = $("marking-scope");
  const markingWindow = $("marking-window");
  const busyPill = $("busy-pill");
  const busyStage = $("busy-stage");
  const busyText = $("busy-text");
  const busyTimer = $("busy-timer");
  const answerCard = $("answer-card");
  const answerQuestion = $("answer-question");
  const answerText = $("answer-text");
  const answerMetrics = $("answer-metrics");
  const answerScroll = $("answer-scroll");
  const highlightsWrap = $("highlights-wrap");
  const highlightsList = $("highlights-list");
  const discussionPrompts = $("discussion-prompts");
  const discussionMessages = $("discussion-messages");
  const discussForm = $("discuss-form");
  const discussInput = $("discuss-input");
  const discussSubmit = $("discuss-submit");
  const btnShowPrint = $("btn-show-print");
  const btnReopenAnswer = $("btn-reopen-answer");
  const reopenQuestionText = $("reopen-question-text");
  const reopenChatBadge = $("reopen-chat-badge");
  const btnRecomputeHere = $("btn-recompute-here");
  const btnSaveAnalysis = $("btn-save-analysis");
  const savedPopover = $("saved-popover");
  const savedList = $("saved-list");
  const savedCountBadge = $("saved-count-badge");
  const layersPopover = $("layers-popover");
  const layersList = $("layers-list");
  const settingsModal = $("settings-modal");
  const printModal = $("print-modal");
  const printPreviewImg = $("print-preview-img");
  const geeDot = $("gee-dot");
  const geeStatusText = $("gee-status-text");
  const btnDebugBadge = $("btn-debug-badge");
  const toastEl = $("toast");

  // Initialize Leaflet Map (clean fullscreen satellite view)
  const map = L.map("map", {
    center: [-1.45, -46.8],
    zoom: 10,
    zoomControl: false,
    preferCanvas: true,
  });

  L.control.zoom({ position: "bottomright" }).addTo(map);

  const satelliteBase = L.tileLayer(
    "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
    {
      attribution: "Tiles &copy; Esri &middot; Google Earth Engine",
      maxZoom: 18,
      crossOrigin: true,
    }
  ).addTo(map);

  // Subtle place labels overlay (off by default or lightweight)
  const labelsOverlay = L.tileLayer(
    "https://services.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}",
    {
      maxZoom: 18,
      opacity: 0.7,
      crossOrigin: true,
    }
  ).addTo(map);

  // Dedicated layer groups for dynamic query outputs
  const queryTileGroup = L.layerGroup().addTo(map);
  const scopeOverlayGroup = L.layerGroup().addTo(map);
  const targetMarkersGroup = L.layerGroup().addTo(map);
  const aiGeoJsonGroup = L.layerGroup().addTo(map);

  function getHighlightColor() {
    return state.config.highlight_color || "#a855f7";
  }

  function applyHighlightTheme(hexColor) {
    const hex = /^#[0-9a-fA-F]{6}$/.test(hexColor || "") ? hexColor : "#a855f7";
    const r = parseInt(hex.slice(1, 3), 16);
    const g = parseInt(hex.slice(3, 5), 16);
    const b = parseInt(hex.slice(5, 7), 16);
    const lum = 0.299 * r + 0.587 * g + 0.114 * b;
    document.documentElement.style.setProperty("--highlight", hex);
    document.documentElement.style.setProperty("--highlight-fg", lum > 155 ? "#090d16" : "#ffffff");
  }

  applyHighlightTheme(getHighlightColor());

  // Utility helpers
  let toastTimer = null;
  function showToast(msg, isError = false) {
    toastEl.textContent = msg;
    toastEl.className = `toast ${isError ? "error" : ""}`;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.add("hidden"), 4500);
  }

  let isBusy = false;
  let busyStartedAt = 0;
  let busyTimerId = null;

  function applyBusyStage(stage = "") {
    const clean = String(stage || "").trim();
    busyStage.className = "busy-stage";
    if (!clean) {
      busyStage.textContent = "";
      busyStage.classList.add("hidden");
      return;
    }
    const lower = clean.toLowerCase();
    if (lower.includes("gemini")) busyStage.classList.add("stage-gemini");
    else if (lower.includes("earth engine") || lower.includes("gee")) busyStage.classList.add("stage-gee");
    else if (lower.includes("mapa")) busyStage.classList.add("stage-map");
    busyStage.textContent = clean;
  }

  function updateBusyElapsed() {
    if (!isBusy) return;
    const secs = Math.max(0, Math.floor((Date.now() - busyStartedAt) / 1000));
    busyTimer.textContent = `${secs}s`;
  }

  function setBusy(active, message = "Processando…", { stage = "" } = {}) {
    if (active) {
      busyText.textContent = message;
      applyBusyStage(stage);
      if (!isBusy) {
        isBusy = true;
        busyStartedAt = Date.now();
        busyTimer.textContent = "0s";
        clearInterval(busyTimerId);
        busyTimerId = setInterval(updateBusyElapsed, 1000);
      }
      busyPill.classList.remove("hidden");
      askSubmit.disabled = true;
    } else {
      isBusy = false;
      clearInterval(busyTimerId);
      busyTimerId = null;
      busyPill.classList.add("hidden");
      askSubmit.disabled = false;
    }
  }

  function getHeaders() {
    const h = { "Content-Type": "application/json" };
    if (state.config.geminiApiKey) h["X-Gemini-Api-Key"] = state.config.geminiApiKey;
    if (state.config.geeProject) h["X-Gee-Project"] = state.config.geeProject;
    return h;
  }

  async function apiPost(url, body = {}) {
    const resp = await fetch(url, {
      method: "POST",
      headers: getHeaders(),
      body: JSON.stringify(body),
    });
    const data = await resp.json().catch(() => ({ ok: false, error: `HTTP ${resp.status}` }));
    if (!resp.ok || data.ok === false) {
      throw new Error(data.error || `Erro HTTP ${resp.status}`);
    }
    return data;
  }

  async function apiPostStream(url, body = {}, onStatus = null) {
    const resp = await fetch(url, {
      method: "POST",
      headers: getHeaders(),
      body: JSON.stringify({ ...body, stream: true }),
    });

    const ct = (resp.headers.get("content-type") || "").toLowerCase();
    if (!ct.includes("application/x-ndjson") || !resp.body) {
      const data = await resp.json().catch(() => ({ ok: false, error: `HTTP ${resp.status}` }));
      if (!resp.ok || data.ok === false) {
        throw new Error(data.error || `Erro HTTP ${resp.status}`);
      }
      return data;
    }

    if (!resp.ok) {
      const errText = await resp.text().catch(() => "");
      throw new Error(errText || `Erro HTTP ${resp.status}`);
    }

    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let finalResult = null;

    const handleLine = (rawLine) => {
      const line = rawLine.trim();
      if (!line) return;
      const evt = JSON.parse(line);
      if (evt.type === "status") {
        if (typeof onStatus === "function" && evt.message) {
          onStatus(evt.message, evt.stage || "");
        }
      } else if (evt.type === "error") {
        throw new Error(evt.error || "Erro durante o processamento.");
      } else if (evt.type === "result") {
        finalResult = evt;
      }
    };

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() || "";
      for (const line of lines) {
        handleLine(line);
      }
    }

    buffer += decoder.decode();
    if (buffer.trim()) {
      handleLine(buffer);
    }

    if (!finalResult) {
      throw new Error("Resposta incompleta do servidor.");
    }
    if (finalResult.ok === false) {
      throw new Error(finalResult.error || "Erro durante o processamento.");
    }
    return finalResult;
  }

  function getViewportBounds() {
    const b = map.getBounds();
    return [
      Number(b.getWest().toFixed(6)),
      Number(b.getSouth().toFixed(6)),
      Number(b.getEast().toFixed(6)),
      Number(b.getNorth().toFixed(6)),
    ];
  }

  function getViewportInfo() {
    const c = map.getCenter();
    return {
      center_lat: Number(c.lat.toFixed(5)),
      center_lon: Number(c.lng.toFixed(5)),
      zoom: map.getZoom(),
      bounds: getViewportBounds(),
    };
  }

  // Layer registry management
  function registerLayer({ id, name, color, leafletLayer, visible = true, opacity = 0.85, isTile = true, group = null, isDebug = false }) {
    // Replace existing layer with same id
    const existingIdx = state.layersRegistry.findIndex((l) => l.id === id);
    if (existingIdx >= 0) {
      const old = state.layersRegistry[existingIdx];
      if (old.group) old.group.removeLayer(old.leafletLayer);
      else map.removeLayer(old.leafletLayer);
      state.layersRegistry.splice(existingIdx, 1);
    }

    if (visible) {
      if (group) leafletLayer.addTo(group);
      else leafletLayer.addTo(map);
    }
    if (isTile && typeof leafletLayer.setOpacity === "function") {
      leafletLayer.setOpacity(opacity);
    }

    state.layersRegistry.push({ id, name, color, leafletLayer, visible, opacity, isTile, group, isDebug });
    renderLayersList();
  }

  function applyDebugMode(enabled) {
    const active = Boolean(enabled);
    btnDebugBadge.classList.toggle("hidden", !active);

    for (const item of state.layersRegistry) {
      if (!item.isDebug) continue;
      item.visible = active;
      const targetContainer = item.group || map;
      const onMap = targetContainer.hasLayer(item.leafletLayer);
      if (active && !onMap) item.leafletLayer.addTo(targetContainer);
      else if (!active && onMap) targetContainer.removeLayer(item.leafletLayer);
    }
    renderLayersList();
  }

  function clearDynamicLayers() {
    queryTileGroup.clearLayers();
    scopeOverlayGroup.clearLayers();
    targetMarkersGroup.clearLayers();
    aiGeoJsonGroup.clearLayers();
    state.aiHighlightMarkers = [];
    state.layersRegistry = state.layersRegistry.filter((l) => l.id.startsWith("base_"));
    renderLayersList();
  }

  function drawScopeOverlay(scope) {
    scopeOverlayGroup.clearLayers();
    if (!scope || scope.mode === "viewport") return;
    if (scope.mode === "radius" && scope.center_lat != null && scope.center_lon != null) {
      L.circle([scope.center_lat, scope.center_lon], {
        radius: (scope.radius_km || 25) * 1000,
        color: "#00e5a0",
        weight: 2,
        dashArray: "7 6",
        fillColor: "#00e5a0",
        fillOpacity: 0.04,
        interactive: false,
      }).addTo(scopeOverlayGroup);
    } else if (scope.mode === "bbox" && Array.isArray(scope.bounds) && scope.bounds.length === 4) {
      const [w, s, e, n] = scope.bounds;
      L.rectangle([[s, w], [n, e]], {
        color: "#00e5a0",
        weight: 2,
        dashArray: "7 6",
        fillOpacity: 0.04,
        interactive: false,
      }).addTo(scopeOverlayGroup);
    }
  }

  function syncScopeSelector(scope) {
    // Remove any previously injected custom option
    Array.from(markingScope.options).forEach((opt) => {
      if (opt.dataset.custom === "1") opt.remove();
    });
    if (!scope || scope.mode !== "radius" || !scope.radius_km) {
      markingScope.value = "viewport";
      return;
    }
    const rStr = String(Math.round(scope.radius_km));
    const existing = Array.from(markingScope.options).find((o) => o.value === rStr);
    if (!existing) {
      const opt = document.createElement("option");
      opt.value = rStr;
      opt.textContent = `Raio ${rStr} km`;
      opt.dataset.custom = "1";
      markingScope.appendChild(opt);
    }
    markingScope.value = rStr;
  }

  function renderLayersList() {
    layersList.innerHTML = "";
    const ordered = [...state.layersRegistry].reverse();
    for (const item of ordered) {
      const row = document.createElement("div");
      row.className = item.isDebug ? "layer-item is-debug" : "layer-item";

      const top = document.createElement("div");
      top.className = "layer-item-top";

      const labelWrap = document.createElement("label");
      labelWrap.className = "layer-label-wrap";

      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.checked = item.visible;
      cb.addEventListener("change", () => {
        item.visible = cb.checked;
        const targetContainer = item.group || map;
        if (item.visible) item.leafletLayer.addTo(targetContainer);
        else targetContainer.removeLayer(item.leafletLayer);
      });

      const swatch = document.createElement("span");
      swatch.className = "layer-swatch";
      swatch.style.background = item.color;

      const text = document.createElement("span");
      text.textContent = item.name;
      text.title = item.name;

      labelWrap.append(cb, swatch, text);
      if (item.isDebug && !String(item.name || "").startsWith("[DEBUG]")) {
        const tag = document.createElement("span");
        tag.className = "layer-debug-tag";
        tag.textContent = "DEBUG";
        labelWrap.appendChild(tag);
      }
      top.appendChild(labelWrap);
      row.appendChild(top);

      if (item.isTile && typeof item.leafletLayer.setOpacity === "function") {
        const slider = document.createElement("input");
        slider.type = "range";
        slider.className = "layer-opacity";
        slider.min = "0.1";
        slider.max = "1";
        slider.step = "0.05";
        slider.value = String(item.opacity);
        slider.addEventListener("input", () => {
          item.opacity = Number(slider.value);
          item.leafletLayer.setOpacity(item.opacity);
        });
        row.appendChild(slider);
      }

      layersList.appendChild(row);
    }
  }

  // Register base satellite & labels
  registerLayer({
    id: "base_sat",
    name: "Satélite (Esri)",
    color: "#334155",
    leafletLayer: satelliteBase,
    visible: true,
    opacity: 1,
    isTile: true,
  });
  registerLayer({
    id: "base_labels",
    name: "Nomes e Fronteiras",
    color: "#94a3b8",
    leafletLayer: labelsOverlay,
    visible: true,
    opacity: 0.7,
    isTile: true,
  });

  // Initialize GEE and load MapBiomas Mosaic + FeatureMap layers
  async function initGEE() {
    geeDot.className = "status-dot connecting";
    geeStatusText.textContent = "Conectando GEE…";
    setBusy(true, "Conectando ao Google Earth Engine…", { stage: "Earth Engine" });

    try {
      const res = await apiPostStream(
        "/api/init",
        { ano: state.config.ano },
        (msg, stage) => setBusy(true, msg, { stage: stage || "Earth Engine" })
      );
      state.geeReady = true;
      geeDot.className = "status-dot ok";
      geeStatusText.textContent = res.project ? `GEE · ${res.project}` : `GEE ${res.ano} pronto`;

      if (res.mosaic_tile_url) {
        const mosLayer = L.tileLayer(res.mosaic_tile_url, {
          maxZoom: 18,
          crossOrigin: true,
          opacity: 0.9,
        });
        registerLayer({
          id: "base_mosaic",
          name: `Mosaico MapBiomas ${res.ano}`,
          color: "#16a34a",
          leafletLayer: mosLayer,
          visible: true,
          opacity: 0.9,
          isTile: true,
        });
      }

      if (res.fm_tile_url) {
        const fmLayer = L.tileLayer(res.fm_tile_url, {
          maxZoom: 18,
          crossOrigin: true,
          opacity: 0.75,
        });
        registerLayer({
          id: "base_fm",
          name: `Feature Map ${res.ano} (3 canais)`,
          color: "#8b5cf6",
          leafletLayer: fmLayer,
          visible: state.config.debug,
          opacity: 0.75,
          isTile: true,
          isDebug: true,
        });
      }

      if (res.harm_tile_url) {
        const harmBandsSuffix =
          Array.isArray(res.harm_vis_bands) && res.harm_vis_bands.length
            ? ` (${res.harm_vis_bands.join(", ")})`
            : "";
        const harmLayer = L.tileLayer(res.harm_tile_url, {
          maxZoom: 18,
          crossOrigin: true,
          opacity: 0.75,
        });
        registerLayer({
          id: "base_harm",
          name: `Harmônicos ${res.ano}${harmBandsSuffix}`,
          color: "#06b6d4",
          leafletLayer: harmLayer,
          visible: state.config.debug,
          opacity: 0.75,
          isTile: true,
          isDebug: true,
        });
      }

      if (res.initial_bounds && res.initial_bounds.length === 4) {
        const [w, s, e, n] = res.initial_bounds;
        map.fitBounds([[s, w], [n, e]], { maxZoom: 11, padding: [20, 20] });
      }
      showToast(
        res.has_harm
          ? `Earth Engine pronto (${res.n_harm_assets} harmônicos carregados).`
          : "Earth Engine pronto (Feature Map + Mosaico)."
      );
    } catch (err) {
      state.geeReady = false;
      geeDot.className = "status-dot error";
      geeStatusText.textContent = "Configurar GEE";
      showToast(err.message, true);
    } finally {
      setBusy(false);
    }
  }

  // Target marking workflow
  function enterMarkingStep(index) {
    const targets = state.plan?.targets || [];
    if (index >= targets.length) {
      exitMarkingMode();
      runFinalAnalysis();
      return;
    }

    state.targetIndex = index;
    state.markingActive = true;
    const t = targets[index];

    // Apply user's preferred default target color for Classe 1 / Classe 2 if available
    if (index === 0 && state.config.target1_color) t.color = state.config.target1_color;
    else if (index === 1 && state.config.target2_color) t.color = state.config.target2_color;

    const chosenColor = /^#[0-9a-fA-F]{6}$/.test(t.color || "") ? t.color : "#00e5a0";
    t.color = chosenColor;
    markingColor.value = chosenColor;
    markingDot.style.background = chosenColor;
    markingDot.style.boxShadow = `0 0 0 4px ${chosenColor}44`;
    markingStep.textContent = `Passo ${index + 1} de ${targets.length} · ${t.label}`;
    markingStep.style.color = chosenColor;
    markingPrompt.textContent = t.prompt;
    markingWindow.value = String(t.suggested_window || 3);

    markingBanner.classList.remove("hidden");
    mapEl.classList.add("marking-mode");
  }

  function exitMarkingMode() {
    state.markingActive = false;
    markingBanner.classList.add("hidden");
    mapEl.classList.remove("marking-mode");
  }

  // Step 1: User asks a question
  async function handleAsk(question) {
    const q = question.trim();
    if (!q) return;

    if (!state.geeReady) {
      showToast("Conecte o Google Earth Engine primeiro (clique em 'Configurar GEE').", true);
      openSettings();
      return;
    }

    state.currentQuestion = q;
    state.plan = null;
    state.questionBounds = null;
    state.questionZoom = null;
    state.markedTargets = [];
    state.lastPrintPreview = null;
    state.chatHistory = [];
    exampleChips.classList.add("hidden");
    answerCard.classList.add("hidden");
    btnReopenAnswer.classList.add("hidden");
    clearDynamicLayers();
    exitMarkingMode();

    setBusy(true, "Gemini está interpretando sua pergunta…", { stage: "Gemini" });
    try {
      const res = await apiPost("/api/ask", {
        question: q,
        session_id: SESSION_ID,
        viewport: getViewportInfo(),
      });

      state.plan = res.plan;
      state.analysisScope = res.plan.analysis_scope || { mode: "viewport", label: "Área visível do mapa" };
      syncScopeSelector(state.analysisScope);
      drawScopeOverlay(state.analysisScope);

      // Fly to suggested location if user explicitly named a region
      if (state.plan.suggested_location) {
        const loc = state.plan.suggested_location;
        if (typeof loc.lat === "number" && typeof loc.lon === "number") {
          map.flyTo([loc.lat, loc.lon], loc.zoom || 11, { duration: 1.0 });
        }
      }

      // Draw named reference point (e.g., São Luís) immediately on map
      const refPt = state.plan.spatial_operation?.reference_point;
      if (refPt && typeof refPt.lat === "number" && typeof refPt.lon === "number") {
        drawReferencePoint(refPt);
      }

      if (state.plan.summary) {
        showToast(state.plan.summary);
      }

      if ((state.plan.targets || []).length === 0) {
        exitMarkingMode();
        await runFinalAnalysis();
      } else {
        setBusy(false);
        enterMarkingStep(0);
      }
    } catch (err) {
      setBusy(false);
      showToast(err.message, true);
      if (err.message.toLowerCase().includes("gemini")) {
        openSettings();
      }
    }
  }

  function registerTargetLayers(r) {
    // Drop marker + exact sample window rectangle
    const pinIcon = L.divIcon({
      className: "",
      html: `<div class="target-pin" style="background:${r.color}"></div>`,
      iconSize: [18, 18],
      iconAnchor: [9, 9],
    });
    L.marker([r.lat, r.lon], { icon: pinIcon })
      .bindPopup(`<strong>Alvo: ${escapeHtml(r.label)}</strong><br>${escapeHtml(r.summary)}`)
      .addTo(targetMarkersGroup);

    if (r.target_box) {
      L.rectangle(r.target_box, {
        color: "#ffffff",
        weight: 2,
        fillColor: r.color,
        fillOpacity: 0.35,
      }).addTo(targetMarkersGroup);
    }

    // Per-source debug distance & normalized/percentile layers
    if (Array.isArray(r.debug_layers)) {
      for (const dl of r.debug_layers) {
        if (!dl || !dl.tile_url) continue;
        const dbgOpacity = dl.opacity ?? 0.55;
        const dbgLayer = L.tileLayer(dl.tile_url, {
          maxZoom: 18,
          crossOrigin: true,
          opacity: dbgOpacity,
        });
        registerLayer({
          id: dl.id,
          name: dl.name,
          color: dl.color || "#fde725",
          leafletLayer: dbgLayer,
          visible: state.config.debug,
          opacity: dbgOpacity,
          isTile: true,
          group: queryTileGroup,
          isDebug: true,
        });
      }
    }

    // Continuous combined distance heatmap (active automatically in DEBUG mode)
    if (r.tile_url_distance) {
      const distLayer = L.tileLayer(r.tile_url_distance, {
        maxZoom: 18,
        crossOrigin: true,
        opacity: 0.65,
      });
      registerLayer({
        id: `target_dist_${r.target_id}`,
        name: `Distância contínua · ${r.label}`,
        color: "#fde725",
        leafletLayer: distLayer,
        visible: state.config.debug,
        opacity: 0.65,
        isTile: true,
        group: queryTileGroup,
        isDebug: true,
      });
    }

    // Final target similarity mask tile layer
    if (r.tile_url_mask) {
      const maskLayer = L.tileLayer(r.tile_url_mask, {
        maxZoom: 18,
        crossOrigin: true,
        opacity: 0.78,
      });
      registerLayer({
        id: `target_mask_${r.target_id}`,
        name: `${r.label} (${r.perc}% mais parecidos)`,
        color: r.color,
        leafletLayer: maskLayer,
        visible: true,
        opacity: 0.78,
        isTile: true,
        group: queryTileGroup,
        isDebug: false,
      });
    }

    if (state.config.debug && r.debug_info) {
      console.debug(`[SymbolicMap DEBUG] Alvo "${r.label}" (${r.target_id}):`, r.debug_info);
    }
  }

  // Step 2: User clicks a point on the map to mark the current target
  map.on("click", async (evt) => {
    if (!state.markingActive || !state.plan) return;

    const target = state.plan.targets[state.targetIndex];
    if (!target) return;

    const lat = evt.latlng.lat;
    const lon = evt.latlng.lng;
    const lado = Number(markingWindow.value) || target.suggested_window || 3;
    const perc = target.suggested_percentile || state.config.perc;
    target.color = markingColor.value || target.color || "#00e5a0";

    // Pause marking while computing
    state.markingActive = false;
    mapEl.classList.remove("marking-mode");
    markingBanner.classList.add("hidden");
    setBusy(true, `Calculando minimalDistance para "${target.label}" no Earth Engine…`, {
      stage: "Earth Engine",
    });

    // Lock the question's initial bounds on the first target click (when in viewport mode)
    if (!state.questionBounds) {
      state.questionBounds = getViewportBounds();
      state.questionZoom = map.getZoom();
    }

    try {
      const res = await apiPostStream(
        "/api/target/compute",
        {
          session_id: SESSION_ID,
          target_id: target.id,
          label: target.label,
          color: target.color,
          lon,
          lat,
          bounds: state.questionBounds,
          zoom: state.questionZoom ?? map.getZoom(),
          analysis_scope: state.analysisScope,
          params: {
            ano: state.config.ano,
            lado,
            perc,
            peso_fm: state.config.peso_fm,
            peso_mos: state.config.peso_mos,
            peso_harm: state.config.peso_harm,
            metrica: state.config.metrica,
            normalizacao: state.config.normalizacao,
            regra: state.config.regra,
            suavizar: state.config.suavizar,
            debug: state.config.debug,
          },
        },
        (msg, stage) => setBusy(true, msg, { stage: stage || "Earth Engine" })
      );

      const r = res.result;
      registerTargetLayers(r);

      // Save target info (replace if recomputing same target)
      const idxExisting = state.markedTargets.findIndex((t) => t.target_id === r.target_id);
      const targetRecord = {
        target_id: r.target_id,
        label: r.label,
        color: r.color,
        lon: r.lon,
        lat: r.lat,
        lado: r.lado,
        perc: r.perc,
        clusters: r.clusters,
        summary: r.summary,
        debug_info: r.debug_info || null,
      };
      if (idxExisting >= 0) state.markedTargets[idxExisting] = targetRecord;
      else state.markedTargets.push(targetRecord);

      showToast(`${r.label} mapeado! (${r.clusters?.length || 0} manchas principais)`);

      // Proceed to next target or final analysis
      const nextIdx = state.targetIndex + 1;
      if (nextIdx >= (state.plan?.targets || []).length) {
        exitMarkingMode();
        await runFinalAnalysis();
      } else {
        setBusy(false);
        enterMarkingStep(nextIdx);
      }
    } catch (err) {
      setBusy(false);
      showToast(err.message, true);
      // Let user click again on a valid pixel
      enterMarkingStep(state.targetIndex);
    }
  });

  // Step 3: Hybrid GEE Spatial Analysis + Print + Gemini Vision -> Final Layer
  async function runFinalAnalysis() {
    const opType = state.plan?.spatial_operation?.type || "";
    const isCount = opType === "count" || opType === "count_islands";
    const isMulti = Boolean(state.plan?.spatial_operation);
    setBusy(
      true,
      isCount
        ? "Varrendo escopo amplo em alta resolução (30 m) no Earth Engine…"
        : isMulti
          ? "Calculando proximidade espacial no Earth Engine…"
          : "Preparando visualização das camadas no mapa…",
      { stage: isCount || isMulti ? "Earth Engine" : "Mapa" }
    );

    try {
      const activeBounds = state.questionBounds || getViewportBounds();
      const activeZoom = state.questionZoom ?? map.getZoom();
      const res = await apiPostStream(
        "/api/analyze",
        {
          session_id: SESSION_ID,
          question: state.currentQuestion,
          plan: state.plan,
          targets_info: state.markedTargets,
          bounds: activeBounds,
          zoom: activeZoom,
          ano: state.config.ano,
          proximity_pct: state.config.proximity_pct,
          analysis_scope: state.analysisScope,
          highlight_color: getHighlightColor(),
          debug: state.config.debug,
        },
        (msg, stage) => setBusy(true, msg, { stage: stage || "Processando" })
      );

      // Lock effective_bounds returned by backend and always center back on the question's area
      if (res.effective_bounds && res.effective_bounds.length === 4) {
        state.questionBounds = res.effective_bounds;
        const [ew, es, ee, en] = res.effective_bounds;
        const currentView = map.getBounds();
        const targetRect = L.latLngBounds([[es, ew], [en, ee]]);
        const shouldRefit =
          (state.analysisScope && state.analysisScope.mode !== "viewport") ||
          !currentView.intersects(targetRect);
        if (shouldRefit) {
          map.fitBounds(targetRect, { padding: [36, 36], maxZoom: 12 });
        }
      }

      // 1. Add GEE spatial result layer (e.g., Mangroves nearest to Cities OR all counted islands)
      if (res.spatial_result) {
        const sr = res.spatial_result;
        if (Array.isArray(sr.debug_layers)) {
          for (const dl of sr.debug_layers) {
            if (!dl || !dl.tile_url) continue;
            const dbgOpacity = dl.opacity ?? 0.5;
            const dbgLayer = L.tileLayer(dl.tile_url, {
              maxZoom: 18,
              crossOrigin: true,
              opacity: dbgOpacity,
            });
            registerLayer({
              id: dl.id,
              name: dl.name,
              color: dl.color || "#38bdf8",
              leafletLayer: dbgLayer,
              visible: state.config.debug,
              opacity: dbgOpacity,
              isTile: true,
              group: queryTileGroup,
              isDebug: true,
            });
          }
        }

        if (sr.tile_url_distance_gradient) {
          const gradLayer = L.tileLayer(sr.tile_url_distance_gradient, {
            maxZoom: 18,
            crossOrigin: true,
            opacity: 0.72,
          });
          registerLayer({
            id: "spatial_gradient",
            name: `Gradiente de distância (${sr.primary_target} → ${sr.reference_target})`,
            color: "#ff9f1c",
            leafletLayer: gradLayer,
            visible: state.config.debug,
            opacity: 0.72,
            isTile: true,
            group: queryTileGroup,
            isDebug: true,
          });
        }

        if (sr.tile_url_result) {
          const resLayer = L.tileLayer(sr.tile_url_result, {
            maxZoom: 18,
            crossOrigin: true,
            opacity: 0.95,
          });
          registerLayer({
            id: "spatial_result",
            name: sr.label,
            color: sr.color || getHighlightColor(),
            leafletLayer: resLayer,
            visible: true,
            opacity: 0.95,
            isTile: true,
            group: queryTileGroup,
          });
        }
      }

      if (state.config.debug) {
        console.debug("[SymbolicMap DEBUG] Análise final:", {
          effective_bounds: res.effective_bounds,
          spatial_result: res.spatial_result,
          marked_targets: state.markedTargets,
        });
      }

      // 2. Render counted points + Gemini Vision GeoJSON highlights as interactive map layers
      aiGeoJsonGroup.clearLayers();
      renderCountedPointsLayer(res.spatial_result, res.spatial_result?.color || getHighlightColor());
      renderAiHighlightsLayer(res.analysis?.geojson, res.spatial_result?.color || getHighlightColor());

      // 3. Populate sleek Answer Card
      state.lastPrintPreview = res.print_preview || null;
      state.lastAnalysisResponse = res;
      state.chatHistory = [];
      state.currentSavedId = null;
      btnSaveAnalysis.textContent = "Salvar";
      renderAnswerCard(res);
    } catch (err) {
      showToast(err.message, true);
    } finally {
      setBusy(false);
    }
  }

  function renderAnswerCard(res) {
    answerQuestion.textContent = state.currentQuestion;
    answerText.textContent = res.analysis?.answer || "Análise finalizada.";

    // Metrics badges
    answerMetrics.innerHTML = "";
    const chips = [];
    if (res.spatial_result) {
      const sr = res.spatial_result;
      if (sr.total_count != null) chips.push(`Total: ${sr.total_count} ${sr.primary_target.toLowerCase()}`);
      if (sr.total_area_ha != null) chips.push(`Área total: ${sr.total_area_ha} ha`);
      if (sr.tiles_scanned) chips.push(sr.tiles_scanned);
      if (sr.size_breakdown) {
        Object.entries(sr.size_breakdown).forEach(([k, v]) => chips.push(`${k}: ${v}`));
      }
      if (sr.min_dist_m != null) chips.push(`Mais próximo: ${formatDist(sr.min_dist_m)}`);
      if (sr.threshold_m != null) chips.push(`Limiar destaque: ${formatDist(sr.threshold_m)}`);
      if (sr.median_dist_m != null && sr.total_count == null) chips.push(`Mediana: ${formatDist(sr.median_dist_m)}`);
    } else if (state.markedTargets[0]) {
      chips.push(`Alvo: ${state.markedTargets[0].label} (${state.markedTargets[0].perc}%)`);
    }

    if (state.config.debug && state.markedTargets.length) {
      for (const mt of state.markedTargets) {
        const di = mt.debug_info;
        if (!di) continue;
        const srcTxt = Array.isArray(di.sources)
          ? di.sources.map((s) => `${s.key.toUpperCase()} ${s.weight_pct}%`).join(" · ")
          : "";
        chips.push(
          `DEBUG ${mt.label}: esc=${di.scale_m}m · pk≤${di.threshold_pk} · p50=${di.median_p50}${srcTxt ? ` · ${srcTxt}` : ""}`
        );
        if (Array.isArray(di.missing_sources) && di.missing_sources.length) {
          chips.push(`DEBUG sem dados (${mt.label}): ${di.missing_sources.join(", ")}`);
        }
      }
    }

    if (chips.length) {
      chips.forEach((txt) => {
        const el = document.createElement("span");
        el.className = "metric-chip";
        el.textContent = txt;
        answerMetrics.appendChild(el);
      });
      answerMetrics.classList.remove("hidden");
    } else {
      answerMetrics.classList.add("hidden");
    }

    // Clickable AI Highlights
    highlightsList.innerHTML = "";
    if (state.aiHighlightMarkers.length > 0) {
      for (const h of state.aiHighlightMarkers) {
        const btn = document.createElement("button");
        btn.className = "highlight-item";
        const distBadge =
          h.props.distance_m != null
            ? `<span class="highlight-dist">${formatDist(h.props.distance_m)}</span>`
            : "";
        btn.innerHTML =
          `<div class="highlight-item-title"><span>#${h.rank} ${escapeHtml(h.props.title)}</span>${distBadge}</div>` +
          `<div class="highlight-item-desc">${escapeHtml(h.props.description)}</div>`;
        btn.addEventListener("click", () => {
          map.flyTo([h.lat, h.lon], Math.max(map.getZoom(), 12), { duration: 0.7 });
          h.marker.openPopup();
        });
        highlightsList.appendChild(btn);
      }
      highlightsWrap.classList.remove("hidden");
    } else {
      highlightsWrap.classList.add("hidden");
    }

    if (state.lastPrintPreview) btnShowPrint.classList.remove("hidden");
    else btnShowPrint.classList.add("hidden");

    // Show "Nesta tela" only when the question isn't anchored to a specific named place (e.g. Paraty/São Luís)
    const isAnchoredToPlace = Boolean(
      (state.analysisScope && state.analysisScope.mode !== "viewport") ||
        state.plan?.spatial_operation?.reference_point
    );
    if (isAnchoredToPlace) btnRecomputeHere.classList.add("hidden");
    else btnRecomputeHere.classList.remove("hidden");

    renderDiscussionThread();
    btnReopenAnswer.classList.add("hidden");
    answerCard.classList.remove("hidden");
  }

  function collapseAnswerCard() {
    answerCard.classList.add("hidden");
    if (state.lastAnalysisResponse) {
      reopenQuestionText.textContent = state.currentQuestion || "Ver resposta e chat";
      const count = state.chatHistory.length;
      if (count > 0) {
        reopenChatBadge.textContent = String(count);
        reopenChatBadge.classList.remove("hidden");
      } else {
        reopenChatBadge.classList.add("hidden");
      }
      btnReopenAnswer.classList.remove("hidden");
    }
  }

  function reopenAnswerCard() {
    btnReopenAnswer.classList.add("hidden");
    answerCard.classList.remove("hidden");
    answerScroll.scrollTop = answerScroll.scrollHeight;
  }

  function renderDiscussionThread(thinking = false) {
    discussionMessages.innerHTML = "";
    if (state.chatHistory.length > 0 || thinking) {
      discussionPrompts.classList.add("hidden");
    } else {
      discussionPrompts.classList.remove("hidden");
    }

    for (const msg of state.chatHistory) {
      const bubble = document.createElement("div");
      bubble.className = `chat-bubble ${msg.role === "user" ? "user" : "assistant"}`;
      bubble.textContent = msg.text || "";

      if (msg.role === "assistant" && msg.focus && msg.focus.lat != null && msg.focus.lon != null) {
        const focusBtn = document.createElement("button");
        focusBtn.type = "button";
        focusBtn.className = "chat-focus-btn";
        focusBtn.textContent = `📍 Ver no mapa: ${msg.focus.label || "local citado"}`;
        focusBtn.addEventListener("click", () => {
          map.flyTo([msg.focus.lat, msg.focus.lon], msg.focus.zoom || 13, { duration: 0.75 });
        });
        bubble.appendChild(document.createElement("br"));
        bubble.appendChild(focusBtn);
      }

      discussionMessages.appendChild(bubble);
    }

    if (thinking) {
      const t = document.createElement("div");
      t.className = "chat-bubble assistant thinking";
      t.textContent = "Gemini está gerando insights…";
      discussionMessages.appendChild(t);
    }

    answerScroll.scrollTop = answerScroll.scrollHeight;
  }

  async function handleDiscuss(rawMsg) {
    const msg = rawMsg.trim();
    if (!msg || !state.lastAnalysisResponse) return;

    const prevHistory = [...state.chatHistory];
    state.chatHistory.push({ role: "user", text: msg });
    discussInput.value = "";
    discussSubmit.disabled = true;
    discussInput.disabled = true;
    renderDiscussionThread(true);
    setBusy(true, "Gemini está gerando insights sobre sua pergunta…", { stage: "Gemini" });

    try {
      const aiHighlights = state.aiHighlightMarkers.map((h) => ({
        rank: h.rank,
        title: h.props.title,
        description: h.props.description,
        distance_m: h.props.distance_m,
        lat: h.lat,
        lon: h.lon,
      }));

      const res = await apiPost("/api/discuss", {
        message: msg,
        history: prevHistory,
        saved_id: state.currentSavedId,
        question: state.currentQuestion,
        initial_answer: state.lastAnalysisResponse.analysis?.answer || "",
        spatial_result: state.lastAnalysisResponse.spatial_result || null,
        targets_info: state.markedTargets,
        ai_highlights: aiHighlights,
        scope_label:
          state.lastAnalysisResponse.spatial_result?.scope_label ||
          state.analysisScope?.label ||
          "Área visível do mapa",
        print_preview: state.lastPrintPreview,
      });

      state.chatHistory.push({
        role: "assistant",
        text: res.reply,
        focus: res.focus || null,
      });
      renderDiscussionThread(false);

      // Smoothly fly to the specific feature if the AI highlighted a focus point
      if (res.focus && res.focus.lat != null && res.focus.lon != null) {
        map.flyTo([res.focus.lat, res.focus.lon], res.focus.zoom || 13, { duration: 0.8 });
      }
    } catch (err) {
      // Remove the failed optimistic user message so user can retry cleanly
      state.chatHistory.pop();
      discussInput.value = msg;
      renderDiscussionThread(false);
      showToast(err.message, true);
    } finally {
      setBusy(false);
      discussSubmit.disabled = false;
      discussInput.disabled = false;
      discussInput.focus();
    }
  }

  function drawReferencePoint(refPt) {
    const refIcon = L.divIcon({
      className: "",
      html: `<div class="ref-pin" title="${escapeHtml(refPt.name || "Referência")}">★</div>`,
      iconSize: [28, 28],
      iconAnchor: [14, 14],
    });
    L.marker([refPt.lat, refPt.lon], { icon: refIcon })
      .bindPopup(`<strong>Referência: ${escapeHtml(refPt.name || "Local")}</strong><br>${refPt.lat.toFixed(4)}, ${refPt.lon.toFixed(4)}`)
      .addTo(targetMarkersGroup);
  }

  // Recompute existing marked targets:
  // - useCurrentViewport=false (default "Recalcular"): ALWAYS keeps the question's anchored scope/bounds
  //   so panning away never breaks the print or loses the question's region!
  // - useCurrentViewport=true ("Nesta tela"): explicitly applies the same learned targets to the new screen
  async function recomputeAnalysis(useCurrentViewport = false) {
    if (!state.plan || !state.markedTargets.length) return;

    const savedTargets = [...state.markedTargets];
    if (useCurrentViewport) {
      state.analysisScope = { mode: "viewport", label: "Área visível do mapa" };
      state.questionBounds = getViewportBounds();
      state.questionZoom = map.getZoom();
    } else if (!state.questionBounds) {
      state.questionBounds = getViewportBounds();
      state.questionZoom = map.getZoom();
    }

    clearDynamicLayers();
    drawScopeOverlay(state.analysisScope);
    const refPt = state.plan.spatial_operation?.reference_point;
    if (refPt && typeof refPt.lat === "number" && typeof refPt.lon === "number") {
      drawReferencePoint(refPt);
    }

    const scopeDesc = state.analysisScope?.label || "área da pergunta";
    setBusy(
      true,
      useCurrentViewport
        ? "Aplicando alvos na tela atual…"
        : `Recalculando em ${scopeDesc}…`,
      { stage: "Earth Engine" }
    );

    try {
      const updated = [];
      for (let i = 0; i < savedTargets.length; i++) {
        const t = savedTargets[i];
        setBusy(
          true,
          `Recalculando alvo ${i + 1}/${savedTargets.length} ("${t.label}")…`,
          { stage: "Earth Engine" }
        );
        const res = await apiPostStream(
          "/api/target/compute",
          {
            session_id: SESSION_ID,
            target_id: t.target_id,
            label: t.label,
            color: t.color,
            lon: t.lon,
            lat: t.lat,
            bounds: state.questionBounds,
            zoom: state.questionZoom ?? map.getZoom(),
            analysis_scope: state.analysisScope,
            params: {
              ano: state.config.ano,
              lado: t.lado,
              perc: t.perc,
              peso_fm: state.config.peso_fm,
              peso_mos: state.config.peso_mos,
              peso_harm: state.config.peso_harm,
              metrica: state.config.metrica,
              normalizacao: state.config.normalizacao,
              regra: state.config.regra,
              suavizar: state.config.suavizar,
              debug: state.config.debug,
            },
          },
          (msg, stage) => setBusy(true, msg, { stage: stage || "Earth Engine" })
        );
        const r = res.result;
        registerTargetLayers(r);

        updated.push({
          ...t,
          clusters: r.clusters,
          summary: r.summary,
          debug_info: r.debug_info || null,
        });
      }
      state.markedTargets = updated;
      await runFinalAnalysis();
    } catch (err) {
      showToast(err.message, true);
      setBusy(false);
    }
  }

  function formatDist(meters) {
    if (meters == null || Number.isNaN(Number(meters))) return "";
    const m = Number(meters);
    if (m >= 1000) return `${(m / 1000).toFixed(2)} km`;
    return `${Math.round(m)} m`;
  }

  function escapeHtml(str) {
    return String(str || "")
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;");
  }

  function renderAiHighlightsLayer(geojson, colorOverride = null) {
    state.aiHighlightMarkers = [];
    if (!geojson || !geojson.features || geojson.features.length === 0) return;
    const hl = colorOverride || getHighlightColor();

    const aiLayer = L.geoJSON(geojson, {
      style: (feat) => {
        const high = feat.properties?.priority === "high";
        return {
          color: high ? hl : "#38bdf8",
          weight: high ? 2.5 : 1.8,
          dashArray: high ? null : "5 5",
          fillColor: high ? hl : "#38bdf8",
          fillOpacity: high ? 0.16 : 0.08,
        };
      },
      pointToLayer: (feat, latlng) => {
        const p = feat.properties || {};
        const icon = L.divIcon({
          className: "",
          html: `<div class="ai-pin">${p.rank || "★"}</div>`,
          iconSize: [26, 26],
          iconAnchor: [13, 13],
        });
        const marker = L.marker(latlng, { icon });
        const distText =
          p.distance_m != null
            ? `<div style="color:${hl};margin-top:4px;font-weight:600;">Distância: ${formatDist(p.distance_m)}</div>`
            : "";
        marker.bindPopup(
          `<strong>${escapeHtml(p.title || "Destaque")}</strong>` +
            `<div style="margin-top:4px;color:#cbd5e1;font-size:12px;">${escapeHtml(p.description || "")}</div>` +
            distText
        );
        state.aiHighlightMarkers.push({
          rank: p.rank,
          lat: latlng.lat,
          lon: latlng.lng,
          marker,
          props: p,
        });
        return marker;
      },
    });

    registerLayer({
      id: "ai_highlights",
      name: "Destaques da IA (Layer)",
      color: hl,
      leafletLayer: aiLayer,
      visible: true,
      opacity: 1,
      isTile: false,
      group: aiGeoJsonGroup,
    });
  }

  function renderCountedPointsLayer(sr, colorOverride = null) {
    if (!sr || !Array.isArray(sr.all_points) || sr.all_points.length === 0) return;
    const hl = colorOverride || sr.color || getHighlightColor();
    const dots = sr.all_points.map((pt, i) =>
      L.circleMarker([pt.lat, pt.lon], {
        radius: 4.5,
        color: "#ffffff",
        weight: 1.4,
        fillColor: hl,
        fillOpacity: 0.92,
      }).bindPopup(
        `<strong>${escapeHtml(sr.primary_target || "Item")} #${i + 1}</strong>` +
          `<br>Área: ${pt.area_ha} ha` +
          (pt.min_dist_m != null ? `<br>Distância: ${formatDist(pt.min_dist_m)}` : "")
      )
    );
    registerLayer({
      id: "counted_points",
      name: `Todos os itens contados (${sr.total_count ?? sr.all_points.length})`,
      color: hl,
      leafletLayer: L.layerGroup(dots),
      visible: true,
      opacity: 1,
      isTile: false,
      group: aiGeoJsonGroup,
    });
  }

  // Save, List, Restore & Export Analyses
  async function saveCurrentAnalysis() {
    if (!state.currentQuestion || !state.lastAnalysisResponse) {
      showToast("Faça uma pergunta primeiro para salvar a análise.", true);
      return null;
    }
    if (state.currentSavedId) {
      showToast("Esta análise já está salva.");
      return state.currentSavedId;
    }

    btnSaveAnalysis.disabled = true;
    btnSaveAnalysis.textContent = "Salvando…";
    setBusy(true, "Salvando análise e imagem do mapa…", { stage: "Salvando" });
    try {
      const payload = {
        question: state.currentQuestion,
        plan: state.plan,
        analysis_scope: state.analysisScope,
        marked_targets: state.markedTargets,
        spatial_result: state.lastAnalysisResponse.spatial_result || null,
        analysis: state.lastAnalysisResponse.analysis || {},
        effective_bounds: state.lastAnalysisResponse.effective_bounds || getViewportBounds(),
        viewport: getViewportInfo(),
        print_preview: state.lastPrintPreview,
        chat_history: state.chatHistory,
        config: {
          ano: state.config.ano,
          perc: state.config.perc,
          peso_fm: state.config.peso_fm,
          peso_mos: state.config.peso_mos,
          peso_harm: state.config.peso_harm,
          metrica: state.config.metrica,
          normalizacao: state.config.normalizacao,
          regra: state.config.regra,
          suavizar: state.config.suavizar,
          proximity_pct: state.config.proximity_pct,
          highlight_color: getHighlightColor(),
          debug: state.config.debug,
        },
      };

      const res = await apiPost("/api/saved", payload);
      state.currentSavedId = res.item.id;
      btnSaveAnalysis.textContent = "Salvo ✓";
      showToast("Pergunta, resposta e visualização salvas!");
      await refreshSavedList();
      return state.currentSavedId;
    } catch (err) {
      btnSaveAnalysis.textContent = "Salvar";
      showToast(err.message, true);
      return null;
    } finally {
      btnSaveAnalysis.disabled = false;
      setBusy(false);
    }
  }

  async function ensureSavedAndDownload(kind) {
    const id = state.currentSavedId || (await saveCurrentAnalysis());
    if (!id) return;
    triggerExportDownload(id, kind);
  }

  function triggerExportDownload(id, kind) {
    let url = `/api/saved/${encodeURIComponent(id)}/export/html`;
    if (kind === "geojson") url = `/api/saved/${encodeURIComponent(id)}/export/geojson`;
    else if (kind === "png") url = `/api/saved/${encodeURIComponent(id)}/print.png?download=1`;
    const a = document.createElement("a");
    a.href = url;
    a.download = "";
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  async function refreshSavedList() {
    try {
      const resp = await fetch("/api/saved");
      const data = await resp.json();
      if (!data.ok) return;
      state.savedItems = data.items || [];
      if (state.savedItems.length > 0) {
        savedCountBadge.textContent = String(state.savedItems.length);
        savedCountBadge.classList.remove("hidden");
      } else {
        savedCountBadge.classList.add("hidden");
      }
      renderSavedList();
    } catch (_) {}
  }

  function renderSavedList() {
    savedList.innerHTML = "";
    if (!state.savedItems.length) {
      savedList.innerHTML =
        `<div class="saved-empty">Nenhuma análise salva ainda.<br>Responda uma pergunta no mapa e clique em <strong>Salvar</strong>.</div>`;
      return;
    }

    for (const item of state.savedItems) {
      const card = document.createElement("div");
      card.className = "saved-item";

      const top = document.createElement("div");
      top.className = "saved-item-top";

      if (item.print_url) {
        const img = document.createElement("img");
        img.className = "saved-thumb";
        img.src = item.print_url;
        img.alt = "Miniatura da visualização";
        img.addEventListener("click", () => restoreSavedAnalysis(item.id));
        top.appendChild(img);
      }

      const meta = document.createElement("div");
      meta.className = "saved-meta";

      const title = document.createElement("div");
      title.className = "saved-title";
      title.textContent = item.question;
      title.addEventListener("click", () => restoreSavedAnalysis(item.id));

      const subParts = [item.created_label];
      if (item.scope_label) subParts.push(item.scope_label);
      if (item.total_count != null) subParts.push(`${item.total_count} itens`);
      const sub = document.createElement("div");
      sub.className = "saved-sub";
      sub.textContent = subParts.filter(Boolean).join(" · ");

      meta.append(title, sub);
      top.appendChild(meta);

      const actions = document.createElement("div");
      actions.className = "saved-actions";

      const btnOpen = document.createElement("button");
      btnOpen.className = "secondary-btn";
      btnOpen.textContent = "Abrir";
      btnOpen.addEventListener("click", () => restoreSavedAnalysis(item.id));

      const btnHtml = document.createElement("button");
      btnHtml.className = "ghost-btn";
      btnHtml.textContent = "HTML";
      btnHtml.title = "Baixar relatório completo em HTML";
      btnHtml.addEventListener("click", () => triggerExportDownload(item.id, "html"));

      const btnGj = document.createElement("button");
      btnGj.className = "ghost-btn";
      btnGj.textContent = "GeoJSON";
      btnGj.title = "Baixar camadas em GeoJSON";
      btnGj.addEventListener("click", () => triggerExportDownload(item.id, "geojson"));

      const btnPng = document.createElement("button");
      btnPng.className = "ghost-btn";
      btnPng.textContent = "PNG";
      btnPng.title = "Baixar imagem do mapa";
      btnPng.addEventListener("click", () => triggerExportDownload(item.id, "png"));

      const btnDel = document.createElement("button");
      btnDel.className = "ghost-btn danger-btn";
      btnDel.textContent = "✕";
      btnDel.title = "Excluir análise salva";
      btnDel.addEventListener("click", async () => {
        setBusy(true, "Excluindo análise salva…", { stage: "Salvos" });
        try {
          await fetch(`/api/saved/${encodeURIComponent(item.id)}`, { method: "DELETE" });
          if (state.currentSavedId === item.id) {
            state.currentSavedId = null;
            btnSaveAnalysis.textContent = "Salvar";
          }
          await refreshSavedList();
          showToast("Análise removida.");
        } catch (err) {
          showToast("Erro ao excluir análise.", true);
        } finally {
          setBusy(false);
        }
      });

      actions.append(btnOpen, btnHtml, btnGj, btnPng, btnDel);
      card.append(top, actions);
      savedList.appendChild(card);
    }
  }

  async function restoreSavedAnalysis(id) {
    setBusy(true, "Restaurando análise salva…", { stage: "Carregando" });
    try {
      const resp = await fetch(`/api/saved/${encodeURIComponent(id)}`);
      const data = await resp.json();
      if (!resp.ok || !data.ok) throw new Error(data.error || "Falha ao carregar análise.");

      const rec = data.record;
      savedPopover.classList.add("hidden");
      exampleChips.classList.add("hidden");
      exitMarkingMode();
      clearDynamicLayers();

      state.currentQuestion = rec.question || "";
      state.plan = rec.plan || null;
      state.analysisScope = rec.analysis_scope || { mode: "viewport", label: "Área visível do mapa" };
      state.questionBounds = rec.effective_bounds || rec.viewport?.bounds || null;
      state.questionZoom = rec.viewport?.zoom ?? null;
      state.markedTargets = rec.marked_targets || [];
      state.lastPrintPreview = rec.print_url || null;
      state.chatHistory = Array.isArray(rec.chat_history) ? rec.chat_history : [];
      state.currentSavedId = rec.id;
      state.lastAnalysisResponse = {
        spatial_result: rec.spatial_result || null,
        analysis: rec.analysis || {},
        effective_bounds: rec.effective_bounds || null,
        print_preview: rec.print_url || null,
      };
      askInput.value = state.currentQuestion;
      btnSaveAnalysis.textContent = "Salvo ✓";

      // 1. Restore map position / bounds
      const b = rec.effective_bounds || rec.viewport?.bounds;
      if (Array.isArray(b) && b.length === 4) {
        const [w, s, e, n] = b;
        map.fitBounds([[s, w], [n, e]], { padding: [36, 36], maxZoom: 13 });

        // 2. Mount saved georeferenced map print as a crisp toggleable ImageOverlay!
        if (rec.print_url) {
          const snapOverlay = L.imageOverlay(rec.print_url, [[s, w], [n, e]], {
            opacity: 0.88,
            interactive: false,
          });
          registerLayer({
            id: "saved_snapshot",
            name: "Visualização salva (snapshot)",
            color: "#00e5a0",
            leafletLayer: snapOverlay,
            visible: true,
            opacity: 0.88,
            isTile: true,
            group: queryTileGroup,
          });
        }
      }

      // 3. Restore scope overlay, reference point, and sample target pins
      drawScopeOverlay(state.analysisScope);
      const refPt =
        rec.spatial_result?.reference_point || rec.plan?.spatial_operation?.reference_point;
      if (refPt && refPt.lat != null && refPt.lon != null) {
        drawReferencePoint(refPt);
      }
      for (const t of state.markedTargets) {
        if (t.lat == null || t.lon == null) continue;
        const pinIcon = L.divIcon({
          className: "",
          html: `<div class="target-pin" style="background:${t.color || "#00e5a0"}"></div>`,
          iconSize: [18, 18],
          iconAnchor: [9, 9],
        });
        L.marker([t.lat, t.lon], { icon: pinIcon })
          .bindPopup(`<strong>Alvo: ${escapeHtml(t.label)}</strong><br>${escapeHtml(t.summary || "")}`)
          .addTo(targetMarkersGroup);
      }

      // 4. Restore interactive vector layers (counted points + AI highlights GeoJSON)
      const savedHl = rec.config?.highlight_color || rec.spatial_result?.color || getHighlightColor();
      applyHighlightTheme(savedHl);
      renderCountedPointsLayer(rec.spatial_result, savedHl);
      renderAiHighlightsLayer(rec.analysis?.geojson, savedHl);

      // 5. Open Answer Card
      renderAnswerCard(state.lastAnalysisResponse);
      showToast(`Análise restaurada (${rec.created_label || ""}).`);
    } catch (err) {
      showToast(err.message, true);
    } finally {
      setBusy(false);
    }
  }

  // Settings Modal helpers
  function openSettings() {
    $("cfg-gemini-key").value = state.config.geminiApiKey;
    $("cfg-gee-project").value = state.config.geeProject;
    $("cfg-ano").value = state.config.ano;
    $("cfg-perc").value = state.config.perc;
    $("lbl-perc").textContent = `${state.config.perc}%`;
    $("cfg-peso-fm").value = state.config.peso_fm;
    $("lbl-fm").textContent = state.config.peso_fm.toFixed(2);
    $("cfg-peso-mos").value = state.config.peso_mos;
    $("lbl-mos").textContent = state.config.peso_mos.toFixed(2);
    $("cfg-peso-harm").value = state.config.peso_harm;
    $("lbl-harm").textContent = state.config.peso_harm.toFixed(2);
    $("cfg-metrica").value = state.config.metrica;
    $("cfg-norm").value = state.config.normalizacao;
    $("cfg-regra").value = state.config.regra;
    $("cfg-suavizar").checked = state.config.suavizar;
    $("cfg-prox-pct").value = state.config.proximity_pct;
    $("lbl-prox").textContent = `${state.config.proximity_pct}%`;
    const hl = getHighlightColor();
    $("cfg-highlight-color").value = hl;
    $("lbl-highlight-hex").textContent = hl;
    $("cfg-target1-color").value = state.config.target1_color;
    $("lbl-target1-hex").textContent = state.config.target1_color;
    $("cfg-target2-color").value = state.config.target2_color;
    $("lbl-target2-hex").textContent = state.config.target2_color;
    $("cfg-debug").checked = Boolean(state.config.debug);
    syncSwatchHighlight(hl);
    settingsModal.classList.remove("hidden");
  }

  function syncSwatchHighlight(hex) {
    document.querySelectorAll("#highlight-swatches .swatch-btn").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.color.toLowerCase() === (hex || "").toLowerCase());
    });
  }

  function saveSettings() {
    const prevAno = state.config.ano;
    const prevProj = state.config.geeProject;
    const prevDebug = state.config.debug;

    state.config.geminiApiKey = $("cfg-gemini-key").value.trim();
    state.config.geeProject = $("cfg-gee-project").value.trim();
    state.config.ano = Number($("cfg-ano").value) || 2020;
    state.config.perc = Number($("cfg-perc").value) || 5;
    state.config.peso_fm = Number($("cfg-peso-fm").value);
    state.config.peso_mos = Number($("cfg-peso-mos").value);
    state.config.peso_harm = Number($("cfg-peso-harm").value);
    state.config.metrica = $("cfg-metrica").value;
    state.config.normalizacao = $("cfg-norm").value;
    state.config.regra = $("cfg-regra").value;
    state.config.suavizar = $("cfg-suavizar").checked;
    state.config.proximity_pct = Number($("cfg-prox-pct").value) || 20;
    state.config.highlight_color = $("cfg-highlight-color").value || "#a855f7";
    state.config.target1_color = $("cfg-target1-color").value || "#00e5a0";
    state.config.target2_color = $("cfg-target2-color").value || "#ff6b35";
    state.config.debug = $("cfg-debug").checked;

    localStorage.setItem("atma_gemini_key", state.config.geminiApiKey);
    localStorage.setItem("atma_gee_project", state.config.geeProject);
    localStorage.setItem("atma_highlight_color", state.config.highlight_color);
    localStorage.setItem("atma_target1_color", state.config.target1_color);
    localStorage.setItem("atma_target2_color", state.config.target2_color);
    localStorage.setItem("atma_debug_mode", state.config.debug ? "true" : "false");
    applyHighlightTheme(state.config.highlight_color);
    applyDebugMode(state.config.debug);

    // Update marked targets colors so clicking "Recalcular" immediately uses the new class colors
    if (state.markedTargets[0]) state.markedTargets[0].color = state.config.target1_color;
    if (state.markedTargets[1]) state.markedTargets[1].color = state.config.target2_color;

    settingsModal.classList.add("hidden");
    if (prevDebug !== state.config.debug) {
      if (state.config.debug) {
        showToast(
          state.markedTargets.length
            ? "Modo DEBUG ativado! Clique em 'Recalcular' para gerar as camadas por fonte dos alvos atuais."
            : "Modo DEBUG ativado: todas as camadas de seleção do alvo ficarão ativas."
        );
      } else {
        showToast("Modo DEBUG desativado.");
      }
    } else {
      showToast("Configurações salvas.");
    }

    if (prevAno !== state.config.ano || prevProj !== state.config.geeProject || !state.geeReady) {
      initGEE();
    }
  }

  // Event Wiring
  askForm.addEventListener("submit", (e) => {
    e.preventDefault();
    handleAsk(askInput.value);
  });

  document.querySelectorAll(".chip").forEach((chip) => {
    chip.addEventListener("click", () => {
      askInput.value = chip.dataset.q;
      handleAsk(chip.dataset.q);
    });
  });

  $("btn-cancel-flow").addEventListener("click", () => {
    exitMarkingMode();
    showToast("Marcação cancelada.");
  });

  markingColor.addEventListener("input", () => {
    const c = markingColor.value;
    markingDot.style.background = c;
    markingDot.style.boxShadow = `0 0 0 4px ${c}44`;
    markingStep.style.color = c;
    const curTarget = state.plan?.targets?.[state.targetIndex];
    if (curTarget) curTarget.color = c;
  });

  markingScope.addEventListener("change", () => {
    const val = markingScope.value;
    if (val === "viewport") {
      state.analysisScope = { mode: "viewport", label: "Área visível do mapa" };
    } else {
      const rkm = Number(val) || 25;
      const refPt = state.plan?.spatial_operation?.reference_point || state.plan?.suggested_location;
      const c = map.getCenter();
      const clat = refPt?.lat != null ? refPt.lat : c.lat;
      const clon = refPt?.lon != null ? refPt.lon : c.lng;
      const name = refPt?.name || "centro do mapa";
      state.analysisScope = {
        mode: "radius",
        center_lat: clat,
        center_lon: clon,
        radius_km: rkm,
        label: `${name} (raio ${rkm} km)`,
      };
    }
    drawScopeOverlay(state.analysisScope);
  });

  $("btn-saved").addEventListener("click", () => {
    layersPopover.classList.add("hidden");
    savedPopover.classList.toggle("hidden");
    if (!savedPopover.classList.contains("hidden")) refreshSavedList();
  });
  $("close-saved").addEventListener("click", () => savedPopover.classList.add("hidden"));

  $("btn-layers").addEventListener("click", () => {
    savedPopover.classList.add("hidden");
    layersPopover.classList.toggle("hidden");
  });
  $("close-layers").addEventListener("click", () => layersPopover.classList.add("hidden"));

  btnSaveAnalysis.addEventListener("click", saveCurrentAnalysis);
  $("btn-export-html").addEventListener("click", () => ensureSavedAndDownload("html"));
  $("btn-export-geojson").addEventListener("click", () => ensureSavedAndDownload("geojson"));
  $("btn-download-print").addEventListener("click", () => {
    if (state.currentSavedId) {
      triggerExportDownload(state.currentSavedId, "png");
    } else if (state.lastPrintPreview) {
      const a = document.createElement("a");
      a.href = state.lastPrintPreview;
      a.download = "mapa_analise.png";
      document.body.appendChild(a);
      a.click();
      a.remove();
    }
  });

  $("btn-settings").addEventListener("click", openSettings);
  $("btn-gee-status").addEventListener("click", openSettings);
  btnDebugBadge.addEventListener("click", openSettings);
  $("close-settings").addEventListener("click", () => settingsModal.classList.add("hidden"));
  $("btn-save-settings").addEventListener("click", saveSettings);
  $("btn-reconnect-gee").addEventListener("click", () => {
    state.config.geeProject = $("cfg-gee-project").value.trim();
    localStorage.setItem("atma_gee_project", state.config.geeProject);
    initGEE();
  });

  $("close-answer").addEventListener("click", collapseAnswerCard);
  btnReopenAnswer.addEventListener("click", reopenAnswerCard);
  discussForm.addEventListener("submit", (e) => {
    e.preventDefault();
    handleDiscuss(discussInput.value);
  });
  document.querySelectorAll("#discussion-prompts .mini-chip").forEach((btn) => {
    btn.addEventListener("click", () => handleDiscuss(btn.dataset.msg));
  });
  $("btn-recompute").addEventListener("click", () => recomputeAnalysis(false));
  btnRecomputeHere.addEventListener("click", () => recomputeAnalysis(true));
  $("btn-clear-all").addEventListener("click", async () => {
    clearDynamicLayers();
    exitMarkingMode();
    answerCard.classList.add("hidden");
    btnReopenAnswer.classList.add("hidden");
    exampleChips.classList.remove("hidden");
    state.plan = null;
    state.analysisScope = null;
    state.questionBounds = null;
    state.questionZoom = null;
    state.markedTargets = [];
    state.lastAnalysisResponse = null;
    state.chatHistory = [];
    state.currentSavedId = null;
    btnSaveAnalysis.textContent = "Salvar";
    askInput.value = "";
    try {
      await apiPost("/api/session/clear", { session_id: SESSION_ID });
    } catch (_) {}
  });

  btnShowPrint.addEventListener("click", () => {
    if (!state.lastPrintPreview) return;
    printPreviewImg.src = state.lastPrintPreview;
    printModal.classList.remove("hidden");
  });
  $("close-print").addEventListener("click", () => printModal.classList.add("hidden"));
  printModal.addEventListener("click", (e) => {
    if (e.target === printModal) printModal.classList.add("hidden");
  });
  settingsModal.addEventListener("click", (e) => {
    if (e.target === settingsModal) settingsModal.classList.add("hidden");
  });

  // Live range labels in settings
  $("cfg-perc").addEventListener("input", (e) => ($("lbl-perc").textContent = `${e.target.value}%`));
  $("cfg-peso-fm").addEventListener("input", (e) => ($("lbl-fm").textContent = Number(e.target.value).toFixed(2)));
  $("cfg-peso-mos").addEventListener("input", (e) => ($("lbl-mos").textContent = Number(e.target.value).toFixed(2)));
  $("cfg-peso-harm").addEventListener("input", (e) => ($("lbl-harm").textContent = Number(e.target.value).toFixed(2)));
  $("cfg-prox-pct").addEventListener("input", (e) => ($("lbl-prox").textContent = `${e.target.value}%`));
  $("cfg-highlight-color").addEventListener("input", (e) => {
    $("lbl-highlight-hex").textContent = e.target.value;
    syncSwatchHighlight(e.target.value);
  });
  $("cfg-target1-color").addEventListener("input", (e) => ($("lbl-target1-hex").textContent = e.target.value));
  $("cfg-target2-color").addEventListener("input", (e) => ($("lbl-target2-hex").textContent = e.target.value));
  document.querySelectorAll("#highlight-swatches .swatch-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const c = btn.dataset.color;
      $("cfg-highlight-color").value = c;
      $("lbl-highlight-hex").textContent = c;
      syncSwatchHighlight(c);
    });
  });

  // Boot
  (async function boot() {
    try {
      const resp = await fetch("/api/health");
      const h = await resp.json();
      if (h.gee_project && !state.config.geeProject) {
        state.config.geeProject = h.gee_project;
      }
      if (localStorage.getItem("atma_debug_mode") === null && typeof h.debug_mode === "boolean") {
        state.config.debug = h.debug_mode;
      }
    } catch (_) {}
    applyDebugMode(state.config.debug);
    await Promise.all([initGEE(), refreshSavedList()]);
  })();
})();
