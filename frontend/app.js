/* Ask to the Map Anything — Frontend Controller */

(() => {
  const SESSION_ID =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? `sess_${crypto.randomUUID()}`
      : `sess_${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36)}`;

  const OAUTH_STORAGE_KEY = "atma_gee_oauth";
  const GEE_OAUTH_SCOPES = [
    "openid",
    "email",
    "profile",
    "https://www.googleapis.com/auth/earthengine",
    "https://www.googleapis.com/auth/devstorage.read_only",
    "https://www.googleapis.com/auth/cloudplatformprojects.readonly",
  ].join(" ");

  function loadStoredUserAuth() {
    try {
      const raw = sessionStorage.getItem(OAUTH_STORAGE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || !parsed.accessToken || !parsed.expiresAt) return null;
      if (Date.now() >= Number(parsed.expiresAt) - 30000) {
        sessionStorage.removeItem(OAUTH_STORAGE_KEY);
        return null;
      }
      return parsed;
    } catch (_) {
      return null;
    }
  }

  const storedAuth = loadStoredUserAuth();

  // State
  const state = {
    geeReady: false,
    serverAuth: {
      oauthClientId: "",
      requireUserGeeAuth: false,
      serverHasGeminiKey: false,
    },
    userAuth: {
      accessToken: storedAuth?.accessToken || "",
      expiresAt: storedAuth?.expiresAt || 0,
      email: storedAuth?.email || "",
      name: storedAuth?.name || "",
    },
    userProjects: [],
    userProjectsLoaded: false,
    currentQuestion: "",
    plan: null,
    analysisScope: null,     // { mode: 'viewport'|'radius'|'bbox', center_lat, center_lon, radius_km, label }
    questionBounds: null,    // Locked [w, s, e, n] for the active question so panning away never breaks prints/recompute
    questionZoom: null,
    targetIndex: 0,
    markingActive: false,
    markingPhase: null,      // 'pick_initial' | 'review' | null
    sampleMode: "positive",  // 'positive' | 'negative'
    refiningAfterAnswer: false,
    draftTarget: null,       // { target_id, label, color, perc, samples: [{ lon, lat, lado, kind }] }
    markedTargets: [],       // [{ target_id, label, color, lon, lat, lado, perc, samples, n_positive, n_negative, clusters, summary }]
    sessionTargetIds: new Set(),
    addingClassContext: null,// { previousPlan, newTargetId, newTargetLabel, followupQuestion, sourceAction }
    lastPrintPreview: null,
    lastAnalysisResponse: null,
    chatHistory: [],         // [{ role: 'user'|'assistant', text, focus, action, addedClass }]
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
  const roundPesoMos = $("round-peso-mos");
  const roundPesoFm = $("round-peso-fm");
  const roundPesoHarm = $("round-peso-harm");
  const lblRoundMos = $("lbl-round-mos");
  const lblRoundFm = $("lbl-round-fm");
  const lblRoundHarm = $("lbl-round-harm");
  const reviewToolbar = $("review-toolbar");
  const reviewTargetTabs = $("review-target-tabs");
  const btnModePos = $("btn-mode-pos");
  const btnModeNeg = $("btn-mode-neg");
  const cntPos = $("cnt-pos");
  const cntNeg = $("cnt-neg");
  const reviewPerc = $("review-perc");
  const lblReviewPerc = $("lbl-review-perc");
  const btnUndoSample = $("btn-undo-sample");
  const btnResetSamples = $("btn-reset-samples");
  const btnConfirmTarget = $("btn-confirm-target");
  const btnRefineTargets = $("btn-refine-targets");
  const btnAddClass = $("btn-add-class");
  const addClassModal = $("add-class-modal");
  const addClassForm = $("add-class-form");
  const addClassLabel = $("add-class-label");
  const addClassRelation = $("add-class-relation");
  const addClassQuestion = $("add-class-question");
  const closeAddClass = $("close-add-class");
  const btnCancelAddClass = $("btn-cancel-add-class");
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
  const btnGoogleAuth = $("btn-google-auth");
  const googleAuthText = $("google-auth-text");
  const oauthSettingsBox = $("oauth-settings-box");
  const oauthAccountStatus = $("oauth-account-status");
  const btnSettingsGoogleLogin = $("btn-settings-google-login");
  const btnSettingsGoogleLogout = $("btn-settings-google-logout");
  const lblGeminiKeyHint = $("lbl-gemini-key-hint");
  const lblGeeProjectHint = $("lbl-gee-project-hint");
  const geeProjectPickerRow = $("gee-project-picker-row");
  const cfgGeeProjectSelect = $("cfg-gee-project-select");
  const btnRefreshProjects = $("btn-refresh-projects");
  const geeProjectsHint = $("gee-projects-hint");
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
  const targetMarkerGroups = new Map();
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

  function isUserTokenValid() {
    return Boolean(
      state.userAuth.accessToken &&
        state.userAuth.expiresAt &&
        Date.now() < Number(state.userAuth.expiresAt) - 30000
    );
  }

  function saveUserAuth(auth) {
    state.userAuth = {
      accessToken: auth.accessToken || "",
      expiresAt: Number(auth.expiresAt || 0),
      email: auth.email || "",
      name: auth.name || "",
    };
    try {
      sessionStorage.setItem(OAUTH_STORAGE_KEY, JSON.stringify(state.userAuth));
    } catch (_) {}
    syncUserAuthUI();
  }

  function clearUserAuth() {
    state.userAuth = { accessToken: "", expiresAt: 0, email: "", name: "" };
    try {
      sessionStorage.removeItem(OAUTH_STORAGE_KEY);
    } catch (_) {}
    syncUserAuthUI();
  }

  function syncUserAuthUI() {
    const hasOAuth = Boolean(state.serverAuth.oauthClientId);
    const loggedIn = isUserTokenValid();
    btnGoogleAuth.classList.toggle("hidden", !hasOAuth);
    oauthSettingsBox.classList.toggle("hidden", !hasOAuth);

    if (hasOAuth) {
      btnGoogleAuth.classList.toggle("signed-in", loggedIn);
      if (loggedIn) {
        googleAuthText.textContent = state.userAuth.email || state.userAuth.name || "Conta Google conectada";
        oauthAccountStatus.textContent = `Conectado como ${state.userAuth.email || state.userAuth.name || "usuário Google"} (usando sua própria cota do Earth Engine).`;
        btnSettingsGoogleLogin.textContent = "Trocar conta";
        btnSettingsGoogleLogout.classList.remove("hidden");
      } else {
        googleAuthText.textContent = "Entrar com Google";
        oauthAccountStatus.textContent = state.serverAuth.requireUserGeeAuth
          ? "Login obrigatório: entre com sua conta Google Earth Engine para usar sua própria cota."
          : "Opcional: entre com sua conta Google para usar sua própria cota e assets privados no GEE.";
        btnSettingsGoogleLogin.textContent = "Entrar com Google";
        btnSettingsGoogleLogout.classList.add("hidden");
      }
    }

    if (lblGeminiKeyHint) {
      lblGeminiKeyHint.textContent = state.serverAuth.serverHasGeminiKey
        ? "(opcional se já estiver no .env)"
        : "(obrigatória — sua chave paga pelo seu uso da Gemini)";
    }
    if (lblGeeProjectHint) {
      lblGeeProjectHint.textContent = state.serverAuth.requireUserGeeAuth
        ? "(obrigatório — projeto GCP da sua conta para faturamento/cota GEE)"
        : "(opcional se já estiver no .env)";
    }
  }

  function handleAuthError(errObj, statusCode = 0) {
    if (statusCode !== 401 && !errObj?.auth_required && !errObj?.auth_expired) return;
    if (errObj?.auth_expired) {
      clearUserAuth();
    } else {
      syncUserAuthUI();
    }
    state.geeReady = false;
    geeDot.className = "status-dot error";
    geeStatusText.textContent = state.serverAuth.requireUserGeeAuth ? "Entrar no GEE" : "Configurar GEE";
  }

  function renderUserProjectsPicker(warning = "") {
    if (!geeProjectPickerRow || !cfgGeeProjectSelect || !geeProjectsHint) return;
    const projects = state.userProjects || [];
    if (!isUserTokenValid()) {
      geeProjectPickerRow.classList.add("hidden");
      geeProjectsHint.classList.add("hidden");
      return;
    }

    if (projects.length > 0) {
      cfgGeeProjectSelect.innerHTML = "";
      const placeholder = document.createElement("option");
      placeholder.value = "";
      placeholder.textContent = "Selecione um projeto da sua conta…";
      cfgGeeProjectSelect.appendChild(placeholder);

      for (const p of projects) {
        const opt = document.createElement("option");
        opt.value = p.projectId;
        opt.textContent =
          p.name && p.name !== p.projectId ? `${p.projectId} — ${p.name}` : p.projectId;
        cfgGeeProjectSelect.appendChild(opt);
      }

      if (state.config.geeProject && projects.some((p) => p.projectId === state.config.geeProject)) {
        cfgGeeProjectSelect.value = state.config.geeProject;
      } else {
        cfgGeeProjectSelect.value = "";
      }

      geeProjectPickerRow.classList.remove("hidden");
      geeProjectsHint.textContent = `${projects.length} projeto(s) encontrado(s) na sua conta Google. Selecione um acima ou digite outro ID abaixo.`;
      geeProjectsHint.classList.remove("hidden");
    } else {
      geeProjectPickerRow.classList.add("hidden");
      if (warning) {
        geeProjectsHint.textContent = warning;
        geeProjectsHint.classList.remove("hidden");
      } else {
        geeProjectsHint.classList.add("hidden");
      }
    }
  }

  async function fetchUserGeeProjects({ force = false } = {}) {
    if (!isUserTokenValid()) return [];
    if (state.userProjectsLoaded && !force) {
      renderUserProjectsPicker();
      return state.userProjects;
    }

    if (geeProjectsHint) {
      geeProjectsHint.textContent = "Buscando projetos GCP na sua conta Google…";
      geeProjectsHint.classList.remove("hidden");
    }

    try {
      const resp = await fetch("/api/gee/projects", { headers: getHeaders() });
      const data = await resp.json().catch(() => ({ ok: false, projects: [] }));
      if (!resp.ok || data.ok === false) {
        handleAuthError(data, resp.status);
        state.userProjects = [];
        state.userProjectsLoaded = false;
        renderUserProjectsPicker(data.error || "");
        return [];
      }
      state.userProjects = Array.isArray(data.projects) ? data.projects : [];
      state.userProjectsLoaded = true;
      renderUserProjectsPicker(data.warning || "");
      return state.userProjects;
    } catch (_) {
      state.userProjects = [];
      state.userProjectsLoaded = true;
      renderUserProjectsPicker(
        "Não foi possível listar automaticamente seus projetos GCP — digite o Project ID abaixo."
      );
      return [];
    }
  }

  let gisTokenClient = null;

  async function signInWithGoogle() {
    if (!state.serverAuth.oauthClientId) {
      showToast("GOOGLE_OAUTH_CLIENT_ID não configurado no servidor.", true);
      return;
    }
    if (!window.google?.accounts?.oauth2) {
      showToast("Biblioteca Google Sign-In ainda carregando. Tente novamente em 1 segundo.", true);
      return;
    }

    if (!gisTokenClient) {
      gisTokenClient = window.google.accounts.oauth2.initTokenClient({
        client_id: state.serverAuth.oauthClientId,
        scope: GEE_OAUTH_SCOPES,
        callback: async (tokenResp) => {
          if (!tokenResp || tokenResp.error || !tokenResp.access_token) {
            showToast(
              tokenResp?.error_description || tokenResp?.error || "Login Google cancelado.",
              true
            );
            return;
          }
          const expiresInSec = Number(tokenResp.expires_in || 3600);
          const expiresAt = Date.now() + expiresInSec * 1000;
          let email = "";
          let name = "";
          try {
            const uiResp = await fetch("https://www.googleapis.com/oauth2/v3/userinfo", {
              headers: { Authorization: `Bearer ${tokenResp.access_token}` },
            });
            if (uiResp.ok) {
              const info = await uiResp.json();
              email = info.email || "";
              name = info.name || "";
            }
          } catch (_) {}

          state.userProjects = [];
          state.userProjectsLoaded = false;
          saveUserAuth({
            accessToken: tokenResp.access_token,
            expiresAt,
            email,
            name,
          });

          if (state.config.geeProject) {
            fetchUserGeeProjects({ force: true });
            settingsModal.classList.add("hidden");
            await initGEE();
            return;
          }

          const projects = await fetchUserGeeProjects({ force: true });
          if (projects.length === 1) {
            const onlyId = projects[0].projectId;
            state.config.geeProject = onlyId;
            localStorage.setItem("atma_gee_project", onlyId);
            showToast(`Conta conectada! Projeto ${onlyId} selecionado automaticamente.`);
            settingsModal.classList.add("hidden");
            await initGEE();
            return;
          }

          openSettings();
          if (projects.length > 1) {
            $("cfg-gee-project").value = projects[0].projectId;
            cfgGeeProjectSelect.value = projects[0].projectId;
            cfgGeeProjectSelect?.focus();
            showToast("Conta conectada! Escolha seu projeto GEE na lista e clique em Conectar.");
          } else {
            $("cfg-gee-project")?.focus();
            showToast("Conta Google conectada! Informe seu GEE Cloud Project ID e clique em Conectar.");
          }
        },
      });
    }

    gisTokenClient.requestAccessToken({ prompt: isUserTokenValid() ? "select_account" : "consent" });
  }

  function signOutGoogle() {
    const tok = state.userAuth.accessToken;
    state.userProjects = [];
    state.userProjectsLoaded = false;
    clearUserAuth();
    renderUserProjectsPicker();
    clearDynamicLayers();
    state.geeReady = false;
    geeDot.className = "status-dot error";
    geeStatusText.textContent = state.serverAuth.requireUserGeeAuth ? "Entrar no GEE" : "Configurar GEE";
    if (tok && window.google?.accounts?.oauth2?.revoke) {
      try {
        window.google.accounts.oauth2.revoke(tok, () => {});
      } catch (_) {}
    }
    showToast("Sessão Google Earth Engine encerrada.");
  }

  function getHeaders() {
    const h = { "Content-Type": "application/json" };
    if (state.config.geminiApiKey) h["X-Gemini-Api-Key"] = state.config.geminiApiKey;
    if (state.config.geeProject) h["X-Gee-Project"] = state.config.geeProject;
    if (isUserTokenValid()) h["X-Gee-Access-Token"] = state.userAuth.accessToken;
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
      handleAuthError(data, resp.status);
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
        handleAuthError(data, resp.status);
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
        handleAuthError(evt, evt.auth_required ? 401 : 0);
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
  function registerLayer({ id, name, color, leafletLayer, visible = true, opacity = 0.85, isTile = true, group = null, isDebug = false, targetId = null }) {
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

    state.layersRegistry.push({ id, name, color, leafletLayer, visible, opacity, isTile, group, isDebug, targetId });
    renderLayersList();
  }

  function clearTargetLayers(targetId) {
    if (!targetId) return;
    const grp = targetMarkerGroups.get(targetId);
    if (grp) {
      targetMarkersGroup.removeLayer(grp);
      targetMarkerGroups.delete(targetId);
    }
    const remaining = [];
    for (const l of state.layersRegistry) {
      if (l.targetId === targetId) {
        if (l.group) l.group.removeLayer(l.leafletLayer);
        else map.removeLayer(l.leafletLayer);
      } else {
        remaining.push(l);
      }
    }
    state.layersRegistry = remaining;
    renderLayersList();
  }

  function clearAnalysisOverlayLayers() {
    aiGeoJsonGroup.clearLayers();
    state.aiHighlightMarkers = [];
    const overlayIds = new Set(["spatial_result", "spatial_gradient", "saved_snapshot", "ai_highlights", "counted_points"]);
    const remaining = [];
    for (const l of state.layersRegistry) {
      if (overlayIds.has(l.id) || l.id.startsWith("debug_island_")) {
        if (l.group) l.group.removeLayer(l.leafletLayer);
        else map.removeLayer(l.leafletLayer);
      } else {
        remaining.push(l);
      }
    }
    state.layersRegistry = remaining;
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
    targetMarkerGroups.clear();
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
      geeStatusText.textContent =
        state.serverAuth.requireUserGeeAuth && !isUserTokenValid() ? "Entrar no GEE" : "Configurar GEE";
      showToast(err.message, true);
    } finally {
      setBusy(false);
    }
  }

  // Target marking & Human-in-the-Loop (HITL) review workflow
  function getDefaultRoundWeights() {
    return {
      peso_mos: Number(state.config.peso_mos),
      peso_fm: Number(state.config.peso_fm),
      peso_harm: Number(state.config.peso_harm),
    };
  }

  function syncRoundWeightsUI(weights) {
    const w = weights || getDefaultRoundWeights();
    const wMos = Math.max(0, Number(w.peso_mos ?? 0));
    const wFm = Math.max(0, Number(w.peso_fm ?? 0));
    const wHarm = Math.max(0, Number(w.peso_harm ?? 0));
    roundPesoMos.value = String(wMos);
    roundPesoFm.value = String(wFm);
    roundPesoHarm.value = String(wHarm);
    const total = wMos + wFm + wHarm;
    lblRoundMos.textContent = total > 0 ? `${Math.round((wMos / total) * 100)}%` : "0%";
    lblRoundFm.textContent = total > 0 ? `${Math.round((wFm / total) * 100)}%` : "0%";
    lblRoundHarm.textContent = total > 0 ? `${Math.round((wHarm / total) * 100)}%` : "0%";
  }

  function syncMarkingBannerUI() {
    const targets = state.plan?.targets || [];
    const t = targets[state.targetIndex];
    const draft = state.draftTarget;
    const isReview = state.markingPhase === "review" && draft;
    const isNegMode = isReview && state.sampleMode === "negative";

    markingBanner.classList.toggle("negative-mode", isNegMode);
    mapEl.classList.toggle("negative-mode", isNegMode);
    reviewToolbar.classList.toggle("hidden", !isReview);

    if (!t || !draft) return;

    syncRoundWeightsUI(draft.weights);

    const samples = draft.samples || [];
    const posCount = samples.filter((s) => s.kind !== "negative").length;
    const negCount = samples.filter((s) => s.kind === "negative").length;

    cntPos.textContent = String(posCount);
    cntNeg.textContent = String(negCount);
    btnModePos.classList.toggle("active", state.sampleMode === "positive");
    btnModeNeg.classList.toggle("active", state.sampleMode === "negative");

    const curPerc = Number(draft.perc) || state.config.perc;
    reviewPerc.value = String(curPerc);
    lblReviewPerc.textContent = `${curPerc}%`;

    if (state.markingPhase === "pick_initial") {
      markingStep.textContent = state.addingClassContext
        ? `Nova classe · ${t.label}`
        : `Passo ${state.targetIndex + 1} de ${targets.length} · ${t.label}`;
      markingPrompt.textContent = t.prompt;
    } else if (isReview) {
      markingStep.textContent = state.refiningAfterAnswer
        ? `Refinar alvo · ${t.label}`
        : state.addingClassContext
          ? `Nova classe · Revisar ${t.label}`
          : `Passo ${state.targetIndex + 1} de ${targets.length} · Revisar ${t.label}`;
      markingPrompt.textContent =
        state.sampleMode === "negative"
          ? "Clique sobre falsos positivos no mapa para EXCLUIR (− Não-classe) ou confirme quando estiver bom."
          : "Confira os pixels selecionados. Clique para adicionar amostras (+ Classe), troque para − Não-classe ou ajuste o Top %.";
      btnResetSamples.textContent = samples.length > 1 ? "Limpar extras" : "Reescolher";
      btnUndoSample.disabled = samples.length === 0;
      btnConfirmTarget.disabled = posCount === 0;
      btnConfirmTarget.textContent = state.addingClassContext
        ? "Confirmar e responder no chat"
        : state.refiningAfterAnswer
          ? "Reanalisar com IA"
          : state.targetIndex + 1 < targets.length
            ? "Confirmar e próximo alvo"
            : "Confirmar e analisar com IA";
    }

    // Target switcher tabs when refining a multi-target question after AI answer
    reviewTargetTabs.innerHTML = "";
    if (isReview && state.refiningAfterAnswer && targets.length > 1) {
      targets.forEach((tgt, idx) => {
        const tab = document.createElement("button");
        tab.type = "button";
        tab.className = `review-target-tab${idx === state.targetIndex ? " active" : ""}`;
        const savedT = state.markedTargets.find((m) => m.target_id === tgt.id);
        const nPos = savedT?.n_positive ?? (savedT?.samples ? savedT.samples.filter((s) => s.kind !== "negative").length : 1);
        const nNeg = savedT?.n_negative ?? (savedT?.samples ? savedT.samples.filter((s) => s.kind === "negative").length : 0);
        tab.innerHTML = `<span class="layer-swatch" style="background:${tgt.color || "#00e5a0"}"></span><span>${escapeHtml(tgt.label)} (${nPos}+${nNeg ? `, ${nNeg}−` : ""})</span>`;
        tab.addEventListener("click", () => enterMarkingStep(idx, { forceReview: true }));
        reviewTargetTabs.appendChild(tab);
      });
      reviewTargetTabs.classList.remove("hidden");
    } else {
      reviewTargetTabs.classList.add("hidden");
    }
  }

  function enterMarkingStep(index, { forceReview = false } = {}) {
    const targets = state.plan?.targets || [];
    if (index >= targets.length) {
      exitMarkingMode();
      runFinalAnalysis();
      return;
    }

    state.targetIndex = index;
    state.markingActive = true;
    state.sampleMode = "positive";
    const t = targets[index];

    // Apply user's preferred default target color for Classe 1 / Classe 2 on initial flow
    if (!state.addingClassContext) {
      if (index === 0 && state.config.target1_color) t.color = state.config.target1_color;
      else if (index === 1 && state.config.target2_color) t.color = state.config.target2_color;
    }

    const chosenColor = /^#[0-9a-fA-F]{6}$/.test(t.color || "") ? t.color : "#00e5a0";
    t.color = chosenColor;

    const existing = state.markedTargets.find((m) => m.target_id === t.id);
    if ((forceReview || state.refiningAfterAnswer) && existing) {
      const existingSamples =
        Array.isArray(existing.samples) && existing.samples.length
          ? existing.samples.map((s) => ({
              lon: s.lon,
              lat: s.lat,
              lado: s.lado || existing.lado || t.suggested_window || 3,
              kind: s.kind || "positive",
            }))
          : [{ lon: existing.lon, lat: existing.lat, lado: existing.lado || 3, kind: "positive" }];
      state.draftTarget = {
        target_id: existing.target_id,
        label: existing.label,
        color: existing.color || chosenColor,
        perc: existing.perc || t.suggested_percentile || state.config.perc,
        weights: existing.weights ? { ...existing.weights } : getDefaultRoundWeights(),
        samples: existingSamples,
      };
      state.markingPhase = "review";
    } else {
      state.draftTarget = {
        target_id: t.id,
        label: t.label,
        color: chosenColor,
        perc: t.suggested_percentile || state.config.perc,
        weights: getDefaultRoundWeights(),
        samples: [],
      };
      state.markingPhase = "pick_initial";
    }

    markingColor.value = state.draftTarget.color;
    markingDot.style.background = state.draftTarget.color;
    markingDot.style.boxShadow = `0 0 0 4px ${state.draftTarget.color}44`;
    markingStep.style.color = state.draftTarget.color;
    markingWindow.value = String(t.suggested_window || 3);

    syncMarkingBannerUI();
    markingBanner.classList.remove("hidden");
    mapEl.classList.add("marking-mode");
  }

  function exitMarkingMode() {
    state.markingActive = false;
    state.markingPhase = null;
    state.sampleMode = "positive";
    markingBanner.classList.add("hidden");
    markingBanner.classList.remove("negative-mode");
    mapEl.classList.remove("marking-mode");
    mapEl.classList.remove("negative-mode");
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
    state.sessionTargetIds.clear();
    state.addingClassContext = null;
    state.draftTarget = null;
    state.refiningAfterAnswer = false;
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
    clearTargetLayers(r.target_id);
    const markerGroup = L.layerGroup().addTo(targetMarkersGroup);
    targetMarkerGroups.set(r.target_id, markerGroup);

    const samples =
      Array.isArray(r.samples) && r.samples.length
        ? r.samples
        : [{ lon: r.lon, lat: r.lat, lado: r.lado, kind: "positive", box: r.target_box }];

    samples.forEach((s, idx) => {
      const isNeg = s.kind === "negative";
      const pinIcon = L.divIcon({
        className: "",
        html: `<div class="target-pin ${isNeg ? "neg" : "pos"}" style="background:${isNeg ? "#ef4444" : r.color}">${isNeg ? "&minus;" : "+"}</div>`,
        iconSize: [20, 20],
        iconAnchor: [10, 10],
      });
      L.marker([s.lat, s.lon], { icon: pinIcon })
        .bindPopup(
          `<strong>${isNeg ? "Não-classe (−)" : "Alvo (+)"}: ${escapeHtml(r.label)}</strong>` +
            `<br>Amostra #${idx + 1} (${s.lado || r.lado}×${s.lado || r.lado} px)` +
            `<br>${escapeHtml(r.summary)}`
        )
        .addTo(markerGroup);

      const box = s.box || (idx === 0 ? r.target_box : null);
      if (box) {
        L.rectangle(
          box,
          isNeg
            ? {
                color: "#fecdd3",
                weight: 1.8,
                dashArray: "4 3",
                fillColor: "#ef4444",
                fillOpacity: 0.25,
              }
            : {
                color: "#ffffff",
                weight: 2,
                fillColor: r.color,
                fillOpacity: 0.35,
              }
        ).addTo(markerGroup);
      }
    });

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
          targetId: r.target_id,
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
        targetId: r.target_id,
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
        targetId: r.target_id,
      });
    }

    if (state.config.debug && r.debug_info) {
      console.debug(`[SymbolicMap DEBUG] Alvo "${r.label}" (${r.target_id}):`, r.debug_info);
    }
  }

  async function computeAndPreviewDraftTarget(draft, prevSamples = null) {
    if (!draft || !draft.samples || !draft.samples.length) return false;
    const roundWeights = draft.weights || getDefaultRoundWeights();
    const wSum =
      Number(roundWeights.peso_mos ?? 0) +
      Number(roundWeights.peso_fm ?? 0) +
      Number(roundWeights.peso_harm ?? 0);
    if (wSum <= 0) {
      if (prevSamples) draft.samples = prevSamples;
      showToast("Defina ao menos um peso maior que zero (Espectro, Contexto Espacial ou Contexto Temporal).", true);
      return false;
    }
    const firstPos = draft.samples.find((s) => s.kind !== "negative") || draft.samples[0];

    // Lock the question's initial bounds on the first target click (when in viewport mode)
    if (!state.questionBounds) {
      state.questionBounds = getViewportBounds();
      state.questionZoom = map.getZoom();
    }

    state.markingActive = false;
    mapEl.classList.remove("marking-mode", "negative-mode");
    markingBanner.classList.add("hidden");
    setBusy(true, `Calculando minimalDistance para "${draft.label}" no Earth Engine…`, {
      stage: "Earth Engine",
    });

    try {
      const res = await apiPostStream(
        "/api/target/compute",
        {
          session_id: SESSION_ID,
          target_id: draft.target_id,
          label: draft.label,
          color: draft.color,
          lon: firstPos.lon,
          lat: firstPos.lat,
          samples: draft.samples,
          bounds: state.questionBounds,
          zoom: state.questionZoom ?? map.getZoom(),
          analysis_scope: state.analysisScope,
          params: {
            ano: state.config.ano,
            lado: firstPos.lado || Number(markingWindow.value) || 3,
            perc: draft.perc || state.config.perc,
            peso_fm: roundWeights.peso_fm,
            peso_mos: roundWeights.peso_mos,
            peso_harm: roundWeights.peso_harm,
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
      if (Array.isArray(res.session_target_ids)) {
        state.sessionTargetIds = new Set(res.session_target_ids);
      } else {
        state.sessionTargetIds.add(r.target_id);
      }
      registerTargetLayers(r);

      draft.samples = (r.samples || []).map((s) => ({
        lon: s.lon,
        lat: s.lat,
        lado: s.lado,
        kind: s.kind,
      }));
      draft.perc = r.perc;
      draft.color = r.color;
      draft.weights = { ...roundWeights };

      // Save or update target record
      const idxExisting = state.markedTargets.findIndex((t) => t.target_id === r.target_id);
      const targetRecord = {
        target_id: r.target_id,
        label: r.label,
        color: r.color,
        lon: r.lon,
        lat: r.lat,
        lado: r.lado,
        perc: r.perc,
        weights: { ...roundWeights },
        samples: draft.samples,
        n_positive: r.n_positive ?? draft.samples.filter((s) => s.kind !== "negative").length,
        n_negative: r.n_negative ?? draft.samples.filter((s) => s.kind === "negative").length,
        clusters: r.clusters,
        summary: r.summary,
        debug_info: r.debug_info || null,
      };
      if (idxExisting >= 0) state.markedTargets[idxExisting] = targetRecord;
      else state.markedTargets.push(targetRecord);

      state.markingPhase = "review";
      state.markingActive = true;

      if ((r.clusters?.length || 0) === 0 && (r.n_negative || 0) > 0) {
        showToast(
          "Atenção: 0 manchas restantes após exclusões — ajuste o Top % ou clique em Desfazer.",
          true
        );
      } else {
        const sampleTag =
          r.n_positive > 1 || r.n_negative > 0
            ? `${r.n_positive} +, ${r.n_negative} − · `
            : "";
        showToast(
          `${r.label} atualizado (${sampleTag}${r.clusters?.length || 0} manchas). Valide no mapa e clique em Confirmar.`
        );
      }

      syncMarkingBannerUI();
      markingBanner.classList.remove("hidden");
      mapEl.classList.add("marking-mode");
      return true;
    } catch (err) {
      if (prevSamples) {
        draft.samples = prevSamples;
      }
      showToast(err.message, true);
      state.markingActive = true;
      syncMarkingBannerUI();
      markingBanner.classList.remove("hidden");
      mapEl.classList.add("marking-mode");
      return false;
    } finally {
      setBusy(false);
    }
  }

  // Step 2: User clicks a point on the map to add initial or HITL (+ / −) sample
  map.on("click", async (evt) => {
    if (!state.markingActive || !state.plan || !state.draftTarget) return;

    const lado = Number(markingWindow.value) || state.plan.targets[state.targetIndex]?.suggested_window || 3;
    const kind = state.markingPhase === "pick_initial" ? "positive" : state.sampleMode;
    const prevSamples = state.draftTarget.samples.map((s) => ({ ...s }));
    state.draftTarget.color = markingColor.value || state.draftTarget.color || "#00e5a0";
    state.draftTarget.samples.push({
      lon: evt.latlng.lng,
      lat: evt.latlng.lat,
      lado,
      kind,
    });

    await computeAndPreviewDraftTarget(state.draftTarget, prevSamples);
  });

  function slugifyTargetId(rawLabel) {
    const existing = new Set([
      ...state.markedTargets.map((t) => String(t.target_id || "")),
      ...((state.plan?.targets || []).map((t) => String(t.id || ""))),
    ]);
    const base =
      String(rawLabel || "")
        .normalize("NFKD")
        .replace(/[\u0300-\u036f]/g, "")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "_")
        .replace(/^_+|_+$/g, "") || "nova_classe";
    let candidate = base;
    let suffix = 2;
    while (existing.has(candidate)) {
      candidate = `${base}_${suffix}`;
      suffix += 1;
    }
    return candidate;
  }

  function pickDistinctTargetColor(preferred) {
    const used = new Set(
      state.markedTargets.map((t) => String(t.color || "").toLowerCase()).filter(Boolean)
    );
    if (preferred && /^#[0-9a-fA-F]{6}$/.test(preferred) && !used.has(preferred.toLowerCase())) {
      return preferred;
    }
    const palette = [
      state.config.target1_color,
      state.config.target2_color,
      "#38bdf8",
      "#facc15",
      "#e879f9",
      "#fb7185",
      "#2dd4bf",
    ].filter((c) => c && /^#[0-9a-fA-F]{6}$/.test(c));
    for (const c of palette) {
      if (!used.has(c.toLowerCase())) return c;
    }
    return "#38bdf8";
  }

  async function ensureSessionTargetsReady() {
    if (!state.markedTargets.length) return;
    const missing = state.markedTargets.filter(
      (t) => t && t.target_id && !state.sessionTargetIds.has(t.target_id)
    );
    if (!missing.length) return;

    const bounds = state.questionBounds || getViewportBounds();
    const zoom = state.questionZoom ?? map.getZoom();

    for (let i = 0; i < missing.length; i++) {
      const t = missing[i];
      const samples =
        Array.isArray(t.samples) && t.samples.length
          ? t.samples
          : t.lon != null && t.lat != null
            ? [{ lon: t.lon, lat: t.lat, lado: t.lado || 3, kind: "positive" }]
            : [];
      const firstPos = samples.find((s) => s.kind !== "negative") || samples[0];
      if (!firstPos || firstPos.lon == null || firstPos.lat == null) continue;

      setBusy(
        true,
        `Reconstruindo classe anterior "${t.label}" no Earth Engine (${i + 1}/${missing.length})…`,
        { stage: "Earth Engine" }
      );
      const res = await apiPostStream(
        "/api/target/compute",
        {
          session_id: SESSION_ID,
          target_id: t.target_id,
          label: t.label,
          color: t.color || "#00e5a0",
          lon: firstPos.lon,
          lat: firstPos.lat,
          samples,
          bounds,
          zoom,
          analysis_scope: state.analysisScope,
          params: {
            ano: state.config.ano,
            lado: t.lado || firstPos.lado || 3,
            perc: t.perc || state.config.perc,
            peso_fm: t.weights?.peso_fm ?? state.config.peso_fm,
            peso_mos: t.weights?.peso_mos ?? state.config.peso_mos,
            peso_harm: t.weights?.peso_harm ?? state.config.peso_harm,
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
      if (Array.isArray(res.session_target_ids)) {
        state.sessionTargetIds = new Set(res.session_target_ids);
      } else {
        state.sessionTargetIds.add(r.target_id);
      }
      registerTargetLayers(r);
      const idx = state.markedTargets.findIndex((m) => m.target_id === r.target_id);
      if (idx >= 0) {
        state.markedTargets[idx] = {
          ...state.markedTargets[idx],
          samples: r.samples || samples,
          n_positive: r.n_positive ?? samples.filter((s) => s.kind !== "negative").length,
          n_negative: r.n_negative ?? samples.filter((s) => s.kind === "negative").length,
          perc: r.perc,
          clusters: r.clusters,
          summary: r.summary,
          debug_info: r.debug_info || null,
        };
      }
    }
  }

  function startAddClassWorkflow({ target, spatialOperation = null, followupQuestion = "", sourceAction = null }) {
    if (!state.geeReady) {
      showToast("Conecte o Google Earth Engine primeiro (clique em 'Configurar GEE').", true);
      openSettings();
      return;
    }
    if (!target || !String(target.label || "").trim()) return;

    const previousPlan = state.plan ? JSON.parse(JSON.stringify(state.plan)) : null;
    if (!state.plan) {
      state.plan = {
        summary: state.currentQuestion || "Análise no mapa",
        targets: state.markedTargets.map((m) => ({
          id: m.target_id,
          label: m.label,
          prompt: `Clique em um exemplo de ${m.label} no mapa.`,
          color: m.color || "#00e5a0",
          suggested_window: m.lado || 3,
          suggested_percentile: m.perc || state.config.perc,
        })),
        spatial_operation: null,
      };
    } else if (!Array.isArray(state.plan.targets)) {
      state.plan.targets = [];
    }

    const rawId = String(target.id || "").trim();
    const cleanId = slugifyTargetId(rawId || target.label);
    const chosenColor = pickDistinctTargetColor(target.color);

    let normalizedOp = spatialOperation ? JSON.parse(JSON.stringify(spatialOperation)) : null;
    if (normalizedOp && rawId && rawId !== cleanId) {
      if (normalizedOp.primary_target_id === rawId) normalizedOp.primary_target_id = cleanId;
      if (normalizedOp.reference_target_id === rawId) normalizedOp.reference_target_id = cleanId;
    }

    state.plan.targets.push({
      id: cleanId,
      label: String(target.label).trim(),
      prompt: String(target.prompt || "").trim() || `Clique em um exemplo de ${target.label} no mapa.`,
      color: chosenColor,
      suggested_window: Number(target.suggested_window) || 3,
      suggested_percentile: Number(target.suggested_percentile) || state.config.perc,
    });
    state.plan.spatial_operation = normalizedOp;

    state.addingClassContext = {
      previousPlan,
      newTargetId: cleanId,
      newTargetLabel: String(target.label).trim(),
      followupQuestion: String(followupQuestion || "").trim(),
      sourceAction: sourceAction || null,
    };

    state.refiningAfterAnswer = false;
    answerCard.classList.add("hidden");
    btnReopenAnswer.classList.add("hidden");
    clearAnalysisOverlayLayers();
    enterMarkingStep(state.plan.targets.length - 1);
    showToast(`Clique em um exemplo de "${target.label}" no mapa (as classes anteriores serão mantidas).`);
  }

  function openAddClassModal() {
    if (!state.lastAnalysisResponse) return;
    addClassLabel.value = "";
    addClassQuestion.value = "";
    addClassRelation.innerHTML = "";

    const optNone = document.createElement("option");
    optNone.value = "none";
    optNone.textContent = "Apenas adicionar a nova classe ao mapa e à discussão";
    addClassRelation.appendChild(optNone);

    for (const t of state.markedTargets) {
      if (!t?.target_id) continue;
      const lbl = t.label || t.target_id;
      const pairs = [
        [`new_nearest:${t.target_id}`, `Nova classe mais próxima de "${lbl}"`],
        [`existing_nearest:${t.target_id}`, `"${lbl}" mais próximo da nova classe`],
        [`overlap:${t.target_id}`, `Sobreposição entre nova classe e "${lbl}"`],
        [`compare:${t.target_id}`, `Comparar distância até "${lbl}"`],
      ];
      for (const [val, txt] of pairs) {
        const opt = document.createElement("option");
        opt.value = val;
        opt.textContent = txt;
        addClassRelation.appendChild(opt);
      }
    }

    const optCount = document.createElement("option");
    optCount.value = "count";
    optCount.textContent = "Contar ocorrências da nova classe no escopo";
    addClassRelation.appendChild(optCount);

    if (state.markedTargets[0]?.target_id) {
      addClassRelation.value = `new_nearest:${state.markedTargets[0].target_id}`;
    }

    addClassModal.classList.remove("hidden");
    setTimeout(() => addClassLabel.focus(), 30);
  }

  // Step 3: Hybrid GEE Spatial Analysis + Print + Gemini Vision -> Final Layer
  async function runFinalAnalysis(options = {}) {
    const {
      preserveDiscussion = false,
      followupQuestion = "",
      addedTargetLabel = "",
      sourceAction = null,
    } = options;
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
      if (state.markedTargets.length > 0) {
        await ensureSessionTargetsReady();
      }

      const activeBounds = state.questionBounds || getViewportBounds();
      const activeZoom = state.questionZoom ?? map.getZoom();
      const payload = {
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
      };
      if (preserveDiscussion) {
        if (followupQuestion) payload.followup_question = followupQuestion;
        payload.discussion_history = state.chatHistory
          .slice(-10)
          .map((m) => ({ role: m.role, text: m.text || "" }));
      }

      const res = await apiPostStream(
        "/api/analyze",
        payload,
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

      // 3. Populate sleek Answer Card (preserving ongoing chat when adding a class mid-discussion)
      state.lastPrintPreview = res.print_preview || null;
      state.lastAnalysisResponse = res;
      state.currentSavedId = null;
      btnSaveAnalysis.textContent = "Salvar";

      if (preserveDiscussion) {
        if (sourceAction) sourceAction._completed = true;
        if (followupQuestion) {
          const lastUser = [...state.chatHistory].reverse().find((m) => m.role === "user");
          const lastMsg = state.chatHistory[state.chatHistory.length - 1];
          const alreadyAskedRecently =
            lastUser &&
            lastUser.text === followupQuestion &&
            lastMsg &&
            lastMsg.role === "assistant" &&
            lastMsg.action?.type === "add_target";
          if (!alreadyAskedRecently && (!lastMsg || lastMsg.role !== "user" || lastMsg.text !== followupQuestion)) {
            state.chatHistory.push({ role: "user", text: followupQuestion });
          }
        }
        const topHighlight = state.aiHighlightMarkers[0];
        const topFocus =
          topHighlight && topHighlight.lat != null && topHighlight.lon != null
            ? {
                lat: topHighlight.lat,
                lon: topHighlight.lon,
                zoom: Math.max(map.getZoom(), 12),
                label: topHighlight.props?.title || addedTargetLabel || "Destaque #1",
              }
            : null;
        state.chatHistory.push({
          role: "assistant",
          text: res.analysis?.answer || `Classe "${addedTargetLabel}" adicionada ao mapa.`,
          focus: topFocus,
          addedClass: addedTargetLabel || null,
        });
        renderAnswerCard(res, { preserveInitialAnswer: true });
        if (addedTargetLabel) {
          showToast(`Classe "${addedTargetLabel}" incorporada ao mapa e à discussão!`);
        }
      } else {
        state.chatHistory = [];
        renderAnswerCard(res);
      }
    } catch (err) {
      showToast(err.message, true);
    } finally {
      setBusy(false);
    }
  }

  function renderAnswerCard(res, { preserveInitialAnswer = false } = {}) {
    answerQuestion.textContent = state.currentQuestion;
    if (!preserveInitialAnswer || !answerText.textContent) {
      answerText.textContent = res.analysis?.answer || "Análise finalizada.";
    }

    // Metrics badges
    answerMetrics.innerHTML = "";
    const chips = [];
    if (state.markedTargets.length > 1) {
      chips.push(`Classes: ${state.markedTargets.map((t) => t.label).join(" · ")}`);
    }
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
    } else if (state.markedTargets.length > 0) {
      for (const mt of state.markedTargets) {
        chips.push(`Alvo: ${mt.label} (${mt.perc}%)`);
      }
    }

    if (state.config.debug && state.markedTargets.length) {
      for (const mt of state.markedTargets) {
        const di = mt.debug_info;
        if (!di) continue;
        const srcTxt = Array.isArray(di.sources)
          ? di.sources.map((s) => `${s.label || s.key.toUpperCase()} ${s.weight_pct}%`).join(" · ")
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

    if (state.plan && state.markedTargets.length > 0) btnRefineTargets.classList.remove("hidden");
    else btnRefineTargets.classList.add("hidden");

    if (state.lastAnalysisResponse) btnAddClass.classList.remove("hidden");
    else btnAddClass.classList.add("hidden");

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

      if (msg.addedClass) {
        const badge = document.createElement("div");
        badge.className = "chat-class-badge";
        badge.textContent = `+ Classe adicionada: ${msg.addedClass}`;
        bubble.appendChild(badge);
      }

      const bodySpan = document.createElement("div");
      bodySpan.textContent = msg.text || "";
      bubble.appendChild(bodySpan);

      if (msg.role === "assistant" && msg.focus && msg.focus.lat != null && msg.focus.lon != null) {
        const focusBtn = document.createElement("button");
        focusBtn.type = "button";
        focusBtn.className = "chat-focus-btn";
        focusBtn.textContent = `📍 Ver no mapa: ${msg.focus.label || "local citado"}`;
        focusBtn.addEventListener("click", () => {
          map.flyTo([msg.focus.lat, msg.focus.lon], msg.focus.zoom || 13, { duration: 0.75 });
        });
        bubble.appendChild(focusBtn);
      }

      if (
        msg.role === "assistant" &&
        msg.action &&
        msg.action.type === "add_target" &&
        msg.action.new_target &&
        msg.action.new_target.label
      ) {
        const nt = msg.action.new_target;
        const alreadyAdded =
          Boolean(msg.action._completed) ||
          state.markedTargets.some((m) => m.target_id === nt.id);
        const actionBtn = document.createElement("button");
        actionBtn.type = "button";
        actionBtn.className = `chat-action-btn${alreadyAdded ? " completed" : ""}`;
        if (alreadyAdded) {
          actionBtn.disabled = true;
          actionBtn.textContent = `✓ "${nt.label}" adicionada ao mapa`;
        } else {
          const opDesc = msg.action.spatial_operation?.description;
          actionBtn.textContent = opDesc
            ? `+ Mapear "${nt.label}" (${opDesc})`
            : `+ Mapear "${nt.label}" no mapa`;
          actionBtn.addEventListener("click", () => {
            startAddClassWorkflow({
              target: nt,
              spatialOperation: msg.action.spatial_operation || null,
              followupQuestion: msg.action.followup_question || "",
              sourceAction: msg.action,
            });
          });
        }
        bubble.appendChild(actionBtn);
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
        action: res.action || null,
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
        const samplesToSend =
          Array.isArray(t.samples) && t.samples.length
            ? t.samples
            : [{ lon: t.lon, lat: t.lat, lado: t.lado || 3, kind: "positive" }];
        const res = await apiPostStream(
          "/api/target/compute",
          {
            session_id: SESSION_ID,
            target_id: t.target_id,
            label: t.label,
            color: t.color,
            lon: t.lon,
            lat: t.lat,
            samples: samplesToSend,
            bounds: state.questionBounds,
            zoom: state.questionZoom ?? map.getZoom(),
            analysis_scope: state.analysisScope,
            params: {
              ano: state.config.ano,
              lado: t.lado,
              perc: t.perc,
              peso_fm: t.weights?.peso_fm ?? state.config.peso_fm,
              peso_mos: t.weights?.peso_mos ?? state.config.peso_mos,
              peso_harm: t.weights?.peso_harm ?? state.config.peso_harm,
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
        if (Array.isArray(res.session_target_ids)) {
          state.sessionTargetIds = new Set(res.session_target_ids);
        } else {
          state.sessionTargetIds.add(r.target_id);
        }
        registerTargetLayers(r);

        updated.push({
          ...t,
          samples: r.samples || samplesToSend,
          n_positive: r.n_positive ?? samplesToSend.filter((s) => s.kind !== "negative").length,
          n_negative: r.n_negative ?? samplesToSend.filter((s) => s.kind === "negative").length,
          perc: r.perc,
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
      state.sessionTargetIds.clear();
      state.addingClassContext = null;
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
        const samples =
          Array.isArray(t.samples) && t.samples.length
            ? t.samples
            : t.lat != null && t.lon != null
              ? [{ lon: t.lon, lat: t.lat, lado: t.lado || 3, kind: "positive" }]
              : [];
        if (!samples.length) continue;
        const grp = L.layerGroup().addTo(targetMarkersGroup);
        targetMarkerGroups.set(t.target_id, grp);
        samples.forEach((s, idx) => {
          const isNeg = s.kind === "negative";
          const pinIcon = L.divIcon({
            className: "",
            html: `<div class="target-pin ${isNeg ? "neg" : "pos"}" style="background:${isNeg ? "#ef4444" : t.color || "#00e5a0"}">${isNeg ? "&minus;" : "+"}</div>`,
            iconSize: [20, 20],
            iconAnchor: [10, 10],
          });
          L.marker([s.lat, s.lon], { icon: pinIcon })
            .bindPopup(
              `<strong>${isNeg ? "Não-classe (−)" : "Alvo (+)"}: ${escapeHtml(t.label)}</strong>` +
                `<br>Amostra #${idx + 1}<br>${escapeHtml(t.summary || "")}`
            )
            .addTo(grp);
        });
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
    syncUserAuthUI();
    renderUserProjectsPicker();
    settingsModal.classList.remove("hidden");
    if (isUserTokenValid() && !state.userProjectsLoaded) {
      fetchUserGeeProjects();
    }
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
    const addCtx = state.addingClassContext;
    if (addCtx) {
      state.addingClassContext = null;
      state.draftTarget = null;
      state.plan = addCtx.previousPlan || state.plan;
      state.markedTargets = state.markedTargets.filter((m) => m.target_id !== addCtx.newTargetId);
      state.sessionTargetIds.delete(addCtx.newTargetId);
      clearTargetLayers(addCtx.newTargetId);
      exitMarkingMode();
      apiPost("/api/session/target/remove", {
        session_id: SESSION_ID,
        target_id: addCtx.newTargetId,
      }).catch(() => {});
      if (state.lastAnalysisResponse) {
        answerCard.classList.remove("hidden");
      }
      showToast("Adição de nova classe cancelada.");
      return;
    }

    const wasRefining = state.refiningAfterAnswer;
    state.refiningAfterAnswer = false;
    state.draftTarget = null;
    exitMarkingMode();
    if (wasRefining && state.lastAnalysisResponse) {
      answerCard.classList.remove("hidden");
      showToast("Refinamento cancelado.");
    } else {
      showToast("Marcação cancelada.");
    }
  });

  btnModePos.addEventListener("click", () => {
    state.sampleMode = "positive";
    syncMarkingBannerUI();
  });

  btnModeNeg.addEventListener("click", () => {
    state.sampleMode = "negative";
    syncMarkingBannerUI();
  });

  reviewPerc.addEventListener("input", () => {
    lblReviewPerc.textContent = `${reviewPerc.value}%`;
  });

  reviewPerc.addEventListener("change", async () => {
    if (!state.draftTarget) return;
    state.draftTarget.perc = Number(reviewPerc.value) || state.config.perc;
    if (state.draftTarget.samples.length > 0) {
      await computeAndPreviewDraftTarget(state.draftTarget);
    }
  });

  btnUndoSample.addEventListener("click", async () => {
    const draft = state.draftTarget;
    if (!draft || !draft.samples.length) return;
    const prevSamples = draft.samples.map((s) => ({ ...s }));
    draft.samples.pop();

    const hasPos = draft.samples.some((s) => s.kind !== "negative");
    if (!draft.samples.length || !hasPos) {
      draft.samples = [];
      clearTargetLayers(draft.target_id);
      state.markedTargets = state.markedTargets.filter((m) => m.target_id !== draft.target_id);
      state.markingPhase = "pick_initial";
      state.sampleMode = "positive";
      syncMarkingBannerUI();
      showToast("Amostras removidas. Clique em um novo exemplo da classe no mapa.");
      return;
    }

    await computeAndPreviewDraftTarget(draft, prevSamples);
  });

  btnResetSamples.addEventListener("click", async () => {
    const draft = state.draftTarget;
    if (!draft) return;
    if (draft.samples.length > 1) {
      const prevSamples = draft.samples.map((s) => ({ ...s }));
      const firstPos = draft.samples.find((s) => s.kind !== "negative") || draft.samples[0];
      draft.samples = [{ ...firstPos }];
      state.sampleMode = "positive";
      await computeAndPreviewDraftTarget(draft, prevSamples);
    } else {
      draft.samples = [];
      clearTargetLayers(draft.target_id);
      state.markedTargets = state.markedTargets.filter((m) => m.target_id !== draft.target_id);
      state.markingPhase = "pick_initial";
      state.sampleMode = "positive";
      syncMarkingBannerUI();
      showToast("Clique no mapa para escolher um novo ponto inicial.");
    }
  });

  btnConfirmTarget.addEventListener("click", async () => {
    if (state.addingClassContext) {
      const ctx = state.addingClassContext;
      state.addingClassContext = null;
      state.draftTarget = null;
      exitMarkingMode();
      await runFinalAnalysis({
        preserveDiscussion: true,
        followupQuestion: ctx.followupQuestion,
        addedTargetLabel: ctx.newTargetLabel,
        sourceAction: ctx.sourceAction,
      });
      return;
    }

    const targets = state.plan?.targets || [];
    if (state.refiningAfterAnswer) {
      state.refiningAfterAnswer = false;
      state.draftTarget = null;
      exitMarkingMode();
      await runFinalAnalysis();
      return;
    }
    const nextIdx = state.targetIndex + 1;
    if (nextIdx >= targets.length) {
      state.draftTarget = null;
      exitMarkingMode();
      await runFinalAnalysis();
    } else {
      enterMarkingStep(nextIdx);
    }
  });

  btnAddClass.addEventListener("click", openAddClassModal);
  closeAddClass.addEventListener("click", () => addClassModal.classList.add("hidden"));
  btnCancelAddClass.addEventListener("click", () => addClassModal.classList.add("hidden"));
  addClassModal.addEventListener("click", (e) => {
    if (e.target === addClassModal) addClassModal.classList.add("hidden");
  });

  addClassForm.addEventListener("submit", (e) => {
    e.preventDefault();
    const label = addClassLabel.value.trim();
    if (!label) {
      showToast("Informe o nome da nova classe.", true);
      addClassLabel.focus();
      return;
    }

    const relVal = addClassRelation.value || "none";
    const newId = slugifyTargetId(label);
    let spatialOp = null;
    let defaultQuestion = "";

    if (relVal === "count") {
      spatialOp = {
        type: "count",
        primary_target_id: newId,
        reference_target_id: null,
        reference_point: state.plan?.spatial_operation?.reference_point || null,
        max_distance_m: null,
        description: `Contagem de ${label}`,
      };
      defaultQuestion = `Quantas ocorrências de ${label} existem nesta área?`;
    } else if (relVal.includes(":")) {
      const [mode, refTid] = relVal.split(":");
      const refTarget = state.markedTargets.find((t) => t.target_id === refTid);
      const refLabel = refTarget?.label || refTid;
      if (mode === "new_nearest") {
        spatialOp = {
          type: "nearest",
          primary_target_id: newId,
          reference_target_id: refTid,
          reference_point: null,
          max_distance_m: null,
          description: `${label} mais próximos de ${refLabel}`,
        };
        defaultQuestion = `Quais áreas de ${label} estão mais próximas de ${refLabel}?`;
      } else if (mode === "existing_nearest") {
        spatialOp = {
          type: "nearest",
          primary_target_id: refTid,
          reference_target_id: newId,
          reference_point: null,
          max_distance_m: null,
          description: `${refLabel} mais próximos de ${label}`,
        };
        defaultQuestion = `Quais áreas de ${refLabel} estão mais próximas de ${label}?`;
      } else if (mode === "overlap") {
        spatialOp = {
          type: "overlap",
          primary_target_id: newId,
          reference_target_id: refTid,
          reference_point: null,
          max_distance_m: null,
          description: `Sobreposição: ${label} ∩ ${refLabel}`,
        };
        defaultQuestion = `Onde ${label} e ${refLabel} se sobrepõem no mapa?`;
      } else if (mode === "compare") {
        spatialOp = {
          type: "compare",
          primary_target_id: newId,
          reference_target_id: refTid,
          reference_point: null,
          max_distance_m: null,
          description: `Comparação: ${label} vs ${refLabel}`,
        };
        defaultQuestion = `Como ${label} se distribui em relação a ${refLabel}?`;
      }
    } else {
      defaultQuestion = `Incorpore a nova classe "${label}" ao mapa e analise como ela se relaciona com a discussão atual.`;
    }

    const customQuestion = addClassQuestion.value.trim();
    addClassModal.classList.add("hidden");

    startAddClassWorkflow({
      target: {
        id: newId,
        label,
        prompt: `Clique em um exemplo de ${label} no mapa.`,
        suggested_window: 3,
        suggested_percentile: state.config.perc,
      },
      spatialOperation: spatialOp,
      followupQuestion: customQuestion || defaultQuestion,
    });
  });

  btnRefineTargets.addEventListener("click", () => {
    if (!state.plan || !state.markedTargets.length) return;
    state.refiningAfterAnswer = true;
    answerCard.classList.add("hidden");
    btnReopenAnswer.classList.add("hidden");
    clearAnalysisOverlayLayers();
    enterMarkingStep(0, { forceReview: true });
    showToast("Adicione amostras + ou − e clique em 'Reanalisar com IA' quando estiver satisfeito.");
  });

  markingColor.addEventListener("input", () => {
    const c = markingColor.value;
    markingDot.style.background = c;
    markingDot.style.boxShadow = `0 0 0 4px ${c}44`;
    markingStep.style.color = c;
    const curTarget = state.plan?.targets?.[state.targetIndex];
    if (curTarget) curTarget.color = c;
    if (state.draftTarget) state.draftTarget.color = c;
  });

  markingColor.addEventListener("change", async () => {
    if (state.markingPhase === "review" && state.draftTarget && state.draftTarget.samples.length > 0) {
      await computeAndPreviewDraftTarget(state.draftTarget);
    }
  });

  [
    [roundPesoMos, "peso_mos"],
    [roundPesoFm, "peso_fm"],
    [roundPesoHarm, "peso_harm"],
  ].forEach(([el, key]) => {
    el.addEventListener("input", () => {
      if (!state.draftTarget) return;
      if (!state.draftTarget.weights) state.draftTarget.weights = getDefaultRoundWeights();
      state.draftTarget.weights[key] = Number(el.value);
      syncRoundWeightsUI(state.draftTarget.weights);
    });
    el.addEventListener("change", async () => {
      if (!state.draftTarget) return;
      const w = state.draftTarget.weights || getDefaultRoundWeights();
      const total = Number(w.peso_mos ?? 0) + Number(w.peso_fm ?? 0) + Number(w.peso_harm ?? 0);
      if (total <= 0) {
        showToast("Mantenha ao menos um peso maior que zero (Espectro, Contexto Espacial ou Contexto Temporal).", true);
        return;
      }
      if (state.markingPhase === "review" && state.draftTarget.samples.length > 0) {
        await computeAndPreviewDraftTarget(state.draftTarget);
      }
    });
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
  btnGoogleAuth.addEventListener("click", () => {
    if (isUserTokenValid()) openSettings();
    else signInWithGoogle();
  });
  btnSettingsGoogleLogin.addEventListener("click", signInWithGoogle);
  btnSettingsGoogleLogout.addEventListener("click", signOutGoogle);
  btnDebugBadge.addEventListener("click", openSettings);
  $("close-settings").addEventListener("click", () => settingsModal.classList.add("hidden"));
  $("btn-save-settings").addEventListener("click", saveSettings);
  $("btn-reconnect-gee").addEventListener("click", () => {
    const proj = $("cfg-gee-project").value.trim();
    if (state.serverAuth.requireUserGeeAuth && !proj) {
      showToast("Informe seu GEE Cloud Project ID antes de conectar.", true);
      $("cfg-gee-project")?.focus();
      return;
    }
    state.config.geeProject = proj;
    localStorage.setItem("atma_gee_project", state.config.geeProject);
    settingsModal.classList.add("hidden");
    initGEE();
  });

  cfgGeeProjectSelect.addEventListener("change", () => {
    if (cfgGeeProjectSelect.value) {
      $("cfg-gee-project").value = cfgGeeProjectSelect.value;
    }
  });

  btnRefreshProjects.addEventListener("click", () => {
    fetchUserGeeProjects({ force: true });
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
    state.markingPhase = null;
    state.sampleMode = "positive";
    state.refiningAfterAnswer = false;
    state.draftTarget = null;
    state.markedTargets = [];
    state.sessionTargetIds.clear();
    state.addingClassContext = null;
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
    let health = null;
    try {
      const resp = await fetch("/api/health");
      health = await resp.json();
      state.serverAuth.oauthClientId = health.oauth_client_id || "";
      state.serverAuth.requireUserGeeAuth = Boolean(health.require_user_gee_auth);
      state.serverAuth.serverHasGeminiKey = Boolean(health.gemini_configured);
      if (!state.serverAuth.requireUserGeeAuth && health.gee_project && !state.config.geeProject) {
        state.config.geeProject = health.gee_project;
      }
      if (localStorage.getItem("atma_debug_mode") === null && typeof health.debug_mode === "boolean") {
        state.config.debug = health.debug_mode;
      }
    } catch (_) {}

    applyDebugMode(state.config.debug);
    syncUserAuthUI();

    if (state.serverAuth.requireUserGeeAuth && (!isUserTokenValid() || !state.config.geeProject)) {
      state.geeReady = false;
      geeDot.className = "status-dot error";
      geeStatusText.textContent = isUserTokenValid() ? "Configurar Projeto GEE" : "Entrar no GEE";
      await refreshSavedList();
      if (isUserTokenValid()) {
        openSettings();
        await fetchUserGeeProjects({ force: true });
        showToast("Escolha ou digite seu GEE Cloud Project ID e clique em Conectar.");
      } else {
        showToast("Clique em 'Entrar com Google' no canto superior direito para conectar sua conta GEE.");
      }
      return;
    }

    await Promise.all([initGEE(), refreshSavedList()]);
  })();
})();
