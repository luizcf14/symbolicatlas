var ANO = 2020;

var HARM_COLECAO = 'projects/mapbiomas-brazil/assets/GT-FEATURE-MAPS/harmonicos/harmonicos';
var INDICES_DIST = ['NDVI', 'MNDWI'];
var BANDAS_MOSAICO = null;

var PESO_FM = 1;
var PESO_MOS = 0.5;
var PESO_HARM = 1;
var METRICA_FM_INICIAL = 'euclidiana';
var PERC_INICIAL = 5;
var NORMALIZACAO_INICIAL = 'posto';
var REGRA_INICIAL = 'media';
var LADO_ALVO_INICIAL = 1;
var SUAVIZAR_INICIAL = false;

var GRAU = 30 / 111319.49079327357;
var GRADE = [GRAU, 0, 0, 0, -GRAU, 0];
var PROJ = ee.Projection('EPSG:4326').atScale(30);
var PALETA_DIST = ['fde725', '7ad151', '22a884', '2a788e', '414487', '440154'];

var mosaic = ee.Image('projects/mapbiomas-workspace/TRANSVERSAIS/ZONACOSTEIRA6/mosaic_' + ANO)
    .select('swir2', 'swir1', 'nir', 'red', 'green', 'NDVI', 'MNDWI', 'NDWI', 'NDSI');

var featureMap = ee.Image.loadGeoTIFF('gs://mapbiomas-featuremaps/v3/' + ANO + '/output_cog_' + ANO + '.tif')
    .unmask(0);

var fm = featureMap.updateMask(featureMap.reduce(ee.Reducer.max()).gt(0));
var mos = (BANDAS_MOSAICO ? mosaic.select(BANDAS_MOSAICO) : mosaic).toFloat();

var harmCol = ee.ImageCollection(HARM_COLECAO).filter(ee.Filter.eq('ano', ANO));
var harmImg = harmCol.mosaic().setDefaultProjection(PROJ);

ee.Dictionary({
    fmBandas: fm.bandNames(),
    mosBandas: mos.bandNames(),
    nHarm: harmCol.size(),
    harm: ee.Algorithms.If(
        harmCol.size().gt(0),
        ee.Image(harmCol.first()).toDictionary(),
        null
    )
}).evaluate(function (r, erro) {
    if (erro) {
        print('ERRO ao ler os dados:', erro);
        return;
    }

    if (!r.harm || !r.harm.codificacao) {
        print(
            'Nenhum asset de harmônicos de ' + ANO + ' (com codificação) em ' + HARM_COLECAO +
            '. A distância usa só feature map e mosaico.'
        );
    } else {
        print(r.nHarm + ' asset(s) de harmônicos de ' + ANO + ' em mosaico.');
    }

    inicia(r.fmBandas, r.mosBandas, r.harm && r.harm.codificacao ? r.harm : null);
});

function inicia(fmBandas, mosBandas, p) {
    var fmN = fm.select(fmBandas).divide(255).float();
    var nomesH = [];
    var harm = null;
    var N_HARM = 0;
    var indicesH = [];

    if (p) {
        var COD = JSON.parse(p.codificacao);
        N_HARM = p.n_harm;
        indicesH = INDICES_DIST.filter(function (i) {
            return p.indices.split(',').indexOf(i) >= 0;
        });

        indicesH.forEach(function (i) {
            nomesH.push('constante_' + i);
            for (var k = 1; k <= N_HARM; k++) {
                nomesH.push('cos' + k + '_' + i, 'sin' + k + '_' + i);
            }
        });

        harm = ee.Image.cat(
            nomesH.map(function (b) {
                return harmImg.select(b).multiply(COD[b][0]).add(COD[b][1]).rename(b);
            })
        );
    }

    var regiaoInicial = p ? harmCol.geometry().bounds() : fm.geometry().bounds();
    Map.centerObject(regiaoInicial, 11);
    Map.style().set('cursor', 'crosshair');

    var corMos = ['swir1', 'nir', 'red'].filter(function (b) {
        return mosBandas.indexOf(b) >= 0;
    });

    if (corMos.length === 3) {
        mos.select(corMos).reduceRegion({
            reducer: ee.Reducer.percentile([2, 98]),
            geometry: regiaoInicial,
            scale: 300,
            bestEffort: true,
            maxPixels: 1e6
        }).evaluate(function (s) {
            if (!s) return;
            Map.layers().insert(
                0,
                ui.Map.Layer(
                    mos.select(corMos),
                    {
                        min: corMos.map(function (b) { return s[b + '_p2']; }),
                        max: corMos.map(function (b) { return s[b + '_p98']; })
                    },
                    'mosaico ' + ANO + ' (swir1, nir, red)',
                    true
                )
            );
        });
    }

    Map.addLayer(
        fmN.select([0, 1, 2]),
        { min: 0, max: 1 },
        'feature map ' + ANO + ' (3 primeiros canais)',
        false
    );

    var alvo = null;
    var camadas = [];
    var peso = { fm: PESO_FM, mos: PESO_MOS, harm: p ? PESO_HARM : 0 };
    var metrica = METRICA_FM_INICIAL;
    var perc = PERC_INICIAL;
    var normalizacao = NORMALIZACAO_INICIAL;
    var regra = REGRA_INICIAL;
    var lado = LADO_ALVO_INICIAL;
    var suavizar = SUAVIZAR_INICIAL;
    var ultimaPos = null;
    var fmUso = fmN;
    var mosUso = mos;
    var harmUso = harm;

    var status = ui.Label('Clique num pixel para escolher o alvo.', { fontSize: '12px' });
    var calc = ui.Label('', { fontSize: '12px', color: '777' });
    var resumo = ui.Label('', { fontSize: '12px', whiteSpace: 'pre-wrap' });
    var rotPeso = ui.Label('', { fontSize: '12px' });

    function divisao() {
        var tot = peso.fm + peso.mos + peso.harm || 1;
        return {
            fm: peso.fm / tot,
            mos: peso.mos / tot,
            harm: peso.harm / tot
        };
    }

    function atualizaRotulo() {
        var d = divisao();
        rotPeso.setValue(
            'Divisão: feature map ' + Math.round(d.fm * 100) +
            '% · mosaico ' + Math.round(d.mos * 100) +
            '% · harmônicos ' + Math.round(d.harm * 100) + '%'
        );
    }

    function slider(chave, rotulo, ativo) {
        return ui.Panel(
            [
                ui.Label(rotulo, { fontSize: '12px', width: '90px' }),
                ui.Slider({
                    min: 0,
                    max: 1,
                    step: 0.05,
                    value: peso[chave],
                    disabled: !ativo,
                    style: { stretch: 'horizontal' },
                    onChange: function (v) {
                        peso[chave] = v;
                        atualizaRotulo();
                        if (alvo) desenha();
                    }
                })
            ],
            ui.Panel.Layout.flow('horizontal')
        );
    }

    atualizaRotulo();

    var painel = ui.Panel(
        [
            ui.Label('Distância até o alvo — ' + ANO, { fontWeight: 'bold', fontSize: '14px' }),
            status,
            calc,
            ui.Label('Tamanho do alvo', { fontSize: '12px', fontWeight: 'bold' }),
            ui.Select({
                items: [
                    { label: '1 pixel (30 m)', value: 1 },
                    { label: '3 × 3 pixels (90 m)', value: 3 },
                    { label: '5 × 5 pixels (150 m)', value: 5 },
                    { label: '7 × 7 pixels (210 m)', value: 7 },
                    { label: '11 × 11 pixels (330 m)', value: 11 }
                ],
                value: lado,
                onChange: function (v) {
                    lado = Number(v);
                    if (ultimaPos) leAlvo(ultimaPos);
                }
            }),
            ui.Checkbox({
                label: 'suavizar o mapa com a mesma janela',
                value: suavizar,
                style: { fontSize: '12px' },
                onChange: function (v) {
                    suavizar = v;
                    if (alvo) desenha();
                }
            }),
            ui.Label('Pesos', { fontSize: '12px', fontWeight: 'bold' }),
            slider('fm', 'feature map', true),
            slider('mos', 'mosaico', true),
            slider('harm', 'harmônicos', !!p),
            rotPeso,
            ui.Label('Métrica do feature map', { fontSize: '12px' }),
            ui.Select({
                items: ['euclidiana', 'cosseno'],
                value: metrica,
                onChange: function (v) {
                    metrica = v;
                    if (alvo) desenha();
                }
            }),
            ui.Label('Como juntar as fontes', { fontSize: '12px' }),
            ui.Select({
                items: [
                    { label: 'percentil de cada fonte', value: 'posto' },
                    { label: 'dividir pela mediana', value: 'mediana' }
                ],
                value: normalizacao,
                onChange: function (v) {
                    normalizacao = v;
                    if (alvo) desenha();
                }
            }),
            ui.Select({
                items: [
                    { label: 'média ponderada (uma compensa a outra)', value: 'media' },
                    { label: 'parecido em todas (pior percentil)', value: 'todas' }
                ],
                value: regra,
                onChange: function (v) {
                    regra = v;
                    if (alvo) desenha();
                }
            }),
            ui.Label('Destacar os X% mais parecidos (na área visível)', { fontSize: '12px' }),
            ui.Slider({
                min: 1,
                max: 25,
                step: 1,
                value: perc,
                style: { stretch: 'horizontal' },
                onChange: function (v) {
                    perc = v;
                    if (alvo) desenha();
                }
            }),
            resumo
        ],
        null,
        { position: 'top-left', width: '340px' }
    );

    Map.add(painel);

    function janela(lon, lat) {
        var cx = (Math.floor(lon / GRAU) + 0.5) * GRAU;
        var cy = (Math.floor(lat / GRAU) + 0.5) * GRAU;
        var h = lado * GRAU / 2;
        return ee.Geometry.Rectangle([cx - h, cy - h, cx + h, cy + h], null, false);
    }

    function media(img, area) {
        return img.reduceRegion({
            reducer: ee.Reducer.mean(),
            geometry: area,
            crs: 'EPSG:4326',
            crsTransform: GRADE
        });
    }

    function leAlvo(pos) {
        ultimaPos = pos;
        var area = janela(pos.lon, pos.lat);

        status.setValue(
            'Lendo o alvo (' + lado + ' × ' + lado + ' px) em ' +
            pos.lon.toFixed(5) + ', ' + pos.lat.toFixed(5) + '…'
        );

        ee.Dictionary({
            fm: media(fmN, area),
            mos: media(mos, area),
            h: harm ? media(harm, area) : {}
        }).evaluate(function (v, erro) {
            if (erro) {
                status.setValue('Erro: ' + erro);
                return;
            }

            function vetor(d, nomes) {
                var x = nomes.map(function (b) { return d[b]; });
                return x.every(function (a) { return a !== null && a !== undefined; }) ? x : null;
            }

            var a = {
                area: area,
                fm: vetor(v.fm, fmBandas),
                mos: vetor(v.mos, mosBandas),
                h: harm && vetor(v.h, nomesH) ? v.h : null
            };

            if (!a.fm && !a.mos && !a.h) {
                status.setValue('Essa área não tem dado em nenhuma fonte. Clique em outro lugar.');
                return;
            }

            alvo = a;

            var faltam = [];
            if (!a.fm) faltam.push('feature map');
            if (!a.mos) faltam.push('mosaico');
            if (harm && !a.h) faltam.push('harmônicos');

            status.setValue(
                'Alvo: ' + lado + ' × ' + lado + ' px em ' +
                pos.lon.toFixed(5) + ', ' + pos.lat.toFixed(5) +
                (faltam.length ? '  (sem ' + faltam.join(', ') + ' aqui)' : '')
            );

            desenha();
        });
    }

    Map.onClick(leAlvo);

    function distanciaFM() {
        var t = ee.Image.constant(alvo.fm).rename(fmBandas);

        if (metrica === 'cosseno') {
            var nt = Math.sqrt(alvo.fm.reduce(function (s, x) { return s + x * x; }, 0)) || 1e-6;
            var dot = fmUso.multiply(t).reduce(ee.Reducer.sum());
            var nx = fmUso.pow(2).reduce(ee.Reducer.sum()).sqrt().max(1e-6);
            return ee.Image(1).subtract(dot.divide(nx.multiply(nt))).rename('d');
        }

        return fmUso.subtract(t).pow(2).reduce(ee.Reducer.mean()).sqrt().rename('d');
    }

    function distanciaMosaico(vista, escala) {
        var dp = mosUso.reduceRegion({
            reducer: ee.Reducer.stdDev(),
            geometry: vista,
            scale: escala,
            bestEffort: true,
            maxPixels: 1e6
        });

        var dpImg = ee.Image.constant(
            ee.List(mosBandas.map(function (b) { return dp.get(b); }))
        ).rename(mosBandas).max(1e-6);

        var t = ee.Image.constant(alvo.mos).rename(mosBandas);
        return mosUso.subtract(t).divide(dpImg).pow(2).reduce(ee.Reducer.mean()).sqrt().rename('d');
    }

    function distanciaHarm() {
        return ee.ImageCollection(
            indicesH.map(function (i) {
                var d2 = harmUso.select('constante_' + i)
                    .subtract(alvo.h['constante_' + i])
                    .pow(2);

                for (var k = 1; k <= N_HARM; k++) {
                    ['cos', 'sin'].forEach(function (f) {
                        var b = f + k + '_' + i;
                        d2 = d2.add(harmUso.select(b).subtract(alvo.h[b]).pow(2).multiply(0.5));
                    });
                }

                return d2.rename('d2');
            })
        ).mean().sqrt().rename('d');
    }

    function desenha() {
        camadas.forEach(function (c) {
            Map.layers().remove(c);
        });
        camadas = [];

        function suave(img) {
            if (!img || !suavizar || lado <= 1) return img;
            return img.reduceNeighborhood({
                reducer: ee.Reducer.mean(),
                kernel: ee.Kernel.square({ radius: (lado - 1) / 2 * 30, units: 'meters' })
            }).rename(img.bandNames());
        }

        fmUso = suave(fmN);
        mosUso = suave(mos);
        harmUso = suave(harm);

        var vista = ee.Geometry(Map.getBounds(true));
        var escala = Math.max(30, Map.getScale() * 4);

        function mediana(img) {
            return ee.Number(
                img.reduceRegion({
                    reducer: ee.Reducer.percentile([50]),
                    geometry: vista,
                    scale: escala,
                    bestEffort: true,
                    maxPixels: 1e6
                }).values().get(0)
            ).max(1e-6);
        }

        var dv = divisao();
        var fontes = [];

        if (alvo.fm && dv.fm > 0) {
            fontes.push({
                nome: 'feature map (' + metrica + ')',
                d: distanciaFM(),
                w: dv.fm,
                max: metrica === 'cosseno' ? 0.3 : 0.25
            });
        }

        if (alvo.mos && dv.mos > 0) {
            fontes.push({
                nome: 'mosaico (desvios padrão)',
                d: distanciaMosaico(vista, escala),
                w: dv.mos,
                max: 2
            });
        }

        if (alvo.h && dv.harm > 0) {
            fontes.push({
                nome: 'harmônicos (diferença média do índice no ano)',
                d: distanciaHarm(),
                w: dv.harm,
                max: 0.3
            });
        }

        if (!fontes.length) {
            status.setValue('Todos os pesos estão em zero, ou o alvo não tem dado nas fontes com peso.');
            return;
        }

        var PCTS = [];
        for (var q = 0; q <= 100; q += 2) {
            PCTS.push(q);
        }

        function posto(img) {
            var tab = img.reduceRegion({
                reducer: ee.Reducer.percentile(PCTS),
                geometry: vista,
                scale: escala,
                bestEffort: true,
                maxPixels: 1e6
            });

            var xs = ee.List(
                PCTS.map(function (q, i) {
                    return ee.Number(tab.get('d_p' + q)).add(i * 1e-7);
                })
            );

            var ys = PCTS.map(function (q) { return q / 100; });
            return img.interpolate(xs, ys, 'clamp').rename('d');
        }

        fontes.forEach(function (f) {
            f.n = normalizacao === 'posto'
                ? posto(f.d)
                : f.d.divide(mediana(f.d)).rename('d');
        });

        var wTot = fontes.reduce(function (s, f) { return s + f.w; }, 0);
        var d;

        if (regra === 'todas') {
            d = ee.ImageCollection(
                fontes.map(function (f) { return f.n; })
            ).max().rename('d');
        } else {
            d = fontes
                .map(function (f) { return f.n.multiply(f.w / wTot); })
                .reduce(function (a, b) { return a.add(b); })
                .rename('d');
        }

        calc.setValue('Calculando…');

        d.reduceRegion({
            reducer: ee.Reducer.percentile([perc, 50]),
            geometry: vista,
            scale: escala,
            bestEffort: true,
            maxPixels: 1e6
        }).evaluate(function (s, erro) {
            if (erro) {
                calc.setValue('Erro: ' + erro);
                return;
            }

            var pK = s['d_p' + perc];
            var p50 = s.d_p50;

            if (pK === null || pK === undefined) {
                calc.setValue('Sem pixels válidos na área visível.');
                return;
            }

            calc.setValue('');

            function add(img, vis, nome, mostrar) {
                var c = ui.Map.Layer(img, vis, nome, mostrar);
                Map.layers().add(c);
                camadas.push(c);
            }

            fontes.forEach(function (f) {
                add(f.d, { min: 0, max: f.max, palette: PALETA_DIST }, 'distância — só ' + f.nome, false);
                if (normalizacao === 'posto') {
                    add(
                        f.n,
                        { min: 0, max: 0.5, palette: PALETA_DIST },
                        'percentil — só ' + f.nome.split(' (')[0],
                        false
                    );
                }
            });

            add(d, { min: 0, max: p50 * 1.2, palette: PALETA_DIST }, 'distância combinada (amarelo = parecido)', true);
            add(d.lte(pK).selfMask(), { palette: ['ff00ff'] }, perc + '% mais parecidos com o alvo', true);
            add(ee.Image().paint(alvo.area, 1, 2), { palette: ['ff0000'] }, 'alvo (' + lado + ' × ' + lado + ' px)', true);

            resumo.setValue(
                (normalizacao === 'posto' ? 'Cada fonte em percentil' : 'Cada fonte ÷ mediana') +
                (regra === 'todas' ? ', combinadas pelo pior percentil.\n' : ', média ponderada.\n') +
                'Fontes usadas: ' +
                fontes.map(function (f) {
                    return f.nome.split(' (')[0] + ' ' + Math.round(f.w / wTot * 100) + '%';
                }).join(' · ') + '.\n' +
                'Limiar dos ' + perc + '% mais parecidos: ≤ ' + pK.toFixed(3) + ' (mediana ' + p50.toFixed(3) + ').\n' +
                'Mudou o zoom? Clique de novo no alvo para recalcular a área visível.'
            );
        });
    }
}