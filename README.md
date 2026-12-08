# Symbolic Map

Aplicação geoespacial minimalista (**mapa fullscreen + campo de pergunta**) construída em homenagem ao esforço conjunto do **Grupo de Feature Maps** — **S**oltan, **Y**asmin, **M**aria Dias & **M**aria Luize, **B**arbara, Luiz C**o**rtinhas, **L**uiz & **L**uize, **C**lebson — combinando o motor `minimalDistance` no **Google Earth Engine (Python)** com **Google Gemini Multimodal (Visão + Planejamento + Discussão)**.

## Como funciona

1. **Pergunta em linguagem natural**: o usuário digita algo como:
   - `"Onde estão os manguezais nesta região?"` (1 alvo)
   - `"Onde estão os manguezais mais próximos de cidades?"` (2 alvos + relação espacial)
2. **Planejamento com Gemini**: a LLM interpreta a pergunta, identifica quantos alvos precisam ser exemplificados (ex.: `Manguezal` e `Cidade`) e pede ao usuário para clicar no mapa sobre cada um.
3. **Motor `minimalDistance` em Python (GEE)**: a cada clique `(lon, lat)` numa janela `Z × Z` pixels (30 m), o backend lê a assinatura do alvo no Feature Map MapBiomas, Mosaico e Harmônicos, calcula a distância de similaridade na área visível e adiciona a camada diretamente no mapa.
4. **Análise Híbrida (Proximidade GEE + Print na Gemini Vision)**:
   - Para perguntas compostas (2+ alvos), o GEE calcula a distância espacial exata (`fastDistanceTransform`) entre as máscaras e cria uma camada de resultado.
   - O backend gera um print georreferenciado das camadas ativas e envia para a **Gemini Vision** junto com os clusters e métricas do GEE.
   - A LLM devolve a resposta em português e desenha os destaques em uma **Layer GeoJSON interativa** no mapa (você pode clicar em **"Ver print da IA"** para inspecionar exatamente a imagem analisada).

## Configuração rápida

1. **Autenticação Earth Engine**: o servidor detecta automaticamente suas credenciais do `gcloud` (`%APPDATA%\gcloud\application_default_credentials.json`). Se precisar renovar sem o erro *"Este app está bloqueado"* do Google Drive, autentique sem o escopo de Drive:
   ```powershell
   gcloud auth application-default login
   ```
   *(ou `.\.venv\Scripts\earthengine.exe authenticate --scopes="https://www.googleapis.com/auth/earthengine,https://www.googleapis.com/auth/cloud-platform" --force`)*

2. Copie `.env.example` para `.env` e preencha sua `GEMINI_API_KEY` (e `GEE_PROJECT` se quiser fixar o projeto GCP):
   ```powershell
   Copy-Item .env.example .env
   ```
   *(Também é possível informar `GEMINI_API_KEY` e `GEE_PROJECT` diretamente no botão de engrenagem ⚙️ na interface.)*

3. Execute o servidor usando o ambiente virtual `.venv`:
   ```powershell
   .\.venv\Scripts\python.exe run.py
   ```

4. Abra no navegador: `http://localhost:5050` (e visite `http://localhost:5050/agradecimentos` para a página de agradecimentos ao time).

## Grupo de Feature Maps
- **Maria Dias** · **Luiz Cortinhas** · **Barbara** · **Maria Luize** · **Clebson** · **Soltan** · **Yasmin**
