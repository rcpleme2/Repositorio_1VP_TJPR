// ==UserScript==
// @name         Projudi TJPR - Exportar conclusos (2º grau)
// @namespace    projudi-conclusos
// @version      8.1
// @description  Acumula conclusões de várias competências e gera um relatório com dashboard, tabelas e histórico. Somente consulta.
// @match        https://projudi2.tjpr.jus.br/projudi/*
// @grant        none
// ==/UserScript==

(function () {
  'use strict';

  const campoPagina = document.querySelector('form input[name="conclusaoPageNumber"]');
  const form = campoPagina && campoPagina.form;
  // O script atua em três lugares: na janela principal (que conduz a extração automática),
  // na tela inicial dos órgãos julgadores e na lista de conclusos.
  // Janela mais alta que ainda é do Projudi (o Projudi pode estar dentro de outra página, de outra origem).
  const raizProjudi = () => {
    let w = window;
    try { while (w.parent !== w && w.parent.document) w = w.parent; } catch (e) { /* acima é outra origem */ }
    return w;
  };
  const ehTopo = raizProjudi() === window;
  const telaInicial = [...document.querySelectorAll('th')].some(th => /ÓRGÃOS JULGADORES/i.test(th.textContent));
  if (document.getElementById('painelConclusos')) return;

  // Atenção: o Projudi usa a biblioteca Prototype 1.5, que altera Array.from, JSON.stringify
  // de listas e outras funções nativas. Evite Array.from e reduce fora das abas de relatório.

  // Logs no console (F12). Não registram números de processo, partes nem valores de filtros.
  const log = (...a) => console.log('[Conclusos]', ...a);
  const CHAVE = 'conclusosAcumulados';   // sessionStorage: apagado ao fechar a aba
  const SIMULTANEAS = 3;   // páginas pedidas ao mesmo tempo
  const PAUSA_MS = 300;                  // intervalo entre páginas, para não sobrecarregar o sistema
  const POR_PAGINA = 100;
  const MAX_PAGINAS = 500;               // trava de segurança (50.000 registros)
  // Ordem em que cada linha é guardada (listas ocupam bem menos espaço que objetos).
  const CAMPOS = ['id', 'recurso', 'sigla', 'distribuicao', 'recebimento', 'juntadas', 'urgente',
    'tipoConclusao', 'tipo', 'agrupador', 'localizador', 'preAnalise', 'situacao'];

  // Converte para JSON ignorando o toJSON que o Prototype acrescenta às listas.
  const paraJson = valor => JSON.stringify(valor, function (chave, v) {
    return Array.isArray(this[chave]) ? this[chave] : v;
  });

  function texto(celula) {
    if (!celula) return '';
    const c = celula.cloneNode(true);
    c.querySelectorAll('script, style').forEach(e => e.remove());
    c.querySelectorAll('br').forEach(e => e.replaceWith(' '));
    return c.textContent.replace(/\[[^\]]*Alterar\s*\]/gi, '').replace(/\s+/g, ' ').trim();
  }

  // Só "[ Pré-Analisar ]" = não iniciada; "Concluída" = concluída; qualquer outro status = iniciada.
  function classificarPreAnalise(t) {
    const situacao = ((t.match(/\d{2}\/\d{2}\/\d{2,4}(?:\s+\d{2}:\d{2})?\s*(.*)$/) || ['', ''])[1]).trim();
    if (!t) return ['', ''];
    if (/Pré-Analisar/i.test(t) && !/Editar/i.test(t)) return ['Não iniciada', ''];
    if (/Conclu[ií]d[ao]/i.test(situacao || t)) return ['Concluída', situacao];
    return ['Iniciada', situacao];
  }

  // O Projudi usa windows-1252; isso preserva acentos nos filtros (ex.: nome da parte).
  function codificar(valor) {
    let saida = '';
    for (const ch of String(valor)) {
      const n = ch.charCodeAt(0);
      if (/[A-Za-z0-9*\-._]/.test(ch)) saida += ch;
      else if (ch === ' ') saida += '+';
      else saida += n < 256 ? '%' + n.toString(16).toUpperCase().padStart(2, '0') : '%3F';
    }
    return saida;
  }

  async function buscarPagina(pagina) {
    // Mesmos campos do botão "Filtrar", com os filtros que estiverem na tela.
    const dados = new URLSearchParams(new FormData(form));
    dados.set('conclusaoPageSize', String(POR_PAGINA));
    dados.set('conclusaoPageNumber', String(pagina));
    const partes = [];
    for (const [k, v] of dados) partes.push(codificar(k) + '=' + codificar(v));

    const resposta = await fetch(form.action, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: partes.join('&')
    });
    if (!resposta.ok) throw new Error('O sistema respondeu com erro ' + resposta.status + '.');

    const html = new TextDecoder('windows-1252').decode(await resposta.arrayBuffer());
    return new DOMParser().parseFromString(html, 'text/html');
  }

  function lerPagina(doc) {
    const tabela = doc.querySelector('table.resultTable');
    const achado = doc.body.textContent.match(/(\d+)\s+registro\(s\)/);
    if (!tabela || !achado) {
      if (/Nenhum registro/i.test(doc.body.textContent)) return { total: 0, linhas: [] };
      throw new Error('Lista não encontrada. A sessão pode ter expirado ou a tela ser diferente.');
    }

    const titulos = [...tabela.querySelectorAll('th')]
      .filter(th => th.closest('table') === tabela)
      .map(th => th.textContent.replace(/\s+/g, ' ').trim());
    const coluna = (...nomes) => titulos.findIndex(t => nomes.some(n => t.startsWith(n)));
    const col = {
      recurso: coluna('Recurso', 'Processo'),
      distribuicao: coluna('Distribuição'),
      recebimento: coluna('Recebimento', 'Conclusão', 'Data'),
      tipoConclusao: coluna('Tipo da Conclusão', 'Tipo de Conclusão'),
      tipo: coluna('Tipo do Recurso', 'Classe'),
      agrupador: coluna('Agrupador'),
      localizador: coluna('Localizador'),
      preAnalise: coluna('Pré-análise', 'Pré-Análise')
    };
    if (col.recurso < 0 || col.agrupador < 0 || col.localizador < 0) {
      throw new Error('Colunas não reconhecidas nesta tela: ' + titulos.filter(Boolean).join(', '));
    }

    const linhas = [];
    for (const tr of tabela.tBodies[0].rows) {
      const celula = nome => col[nome] < 0 ? '' : texto(tr.cells[col[nome]]);
      const textoRecurso = celula('recurso');
      let numero = textoRecurso.match(/(\d{7}-\d{2}\.\d{4}\.\d\.\d{2}\.\d{4})\s*(.*)/);
      if (!numero) {
        // Processos sigilosos vêm sem número ("Autos Sigilosos"), mas contam como conclusos.
        // Guarda só o que a tela mostra.
        if (!textoRecurso || tr.cells.length !== titulos.length) continue;
        numero = ['', textoRecurso, ''];
      }
      const recebimento = celula('recebimento');
      const caixa = tr.querySelector('input[name="codConclusoes"]');
      const [preAnalise, situacao] = classificarPreAnalise(celula('preAnalise'));
      linhas.push({
        id: caixa && /^\d+$/.test(caixa.value) ? caixa.value : '',
        recurso: numero[1],
        sigla: numero[2].trim(),
        distribuicao: celula('distribuicao'),
        recebimento: (recebimento.match(/\d{2}\/\d{2}\/\d{4}(\s+\d{2}:\d{2})?/) || [''])[0],
        juntadas: (recebimento.match(/Juntadas Posteriores:\s*(\d+)/) || ['', ''])[1],
        urgente: /URGENTE/.test(recebimento) ? 'Sim' : 'Não',
        tipoConclusao: celula('tipoConclusao'),
        tipo: celula('tipo'),
        agrupador: celula('agrupador'),
        localizador: celula('localizador'),
        preAnalise,
        situacao
      });
    }
    return { total: Number(achado[1]), linhas };
  }

  // Devolve { competência: { quando, momento, total, linhas: [objetos] } }
  function lerAcumulado() {
    const dados = JSON.parse(sessionStorage.getItem(CHAVE) || '{}');
    for (const [nome, d] of Object.entries(dados)) {
      if (d.v !== 4) { delete dados[nome]; continue; }   // formato de versão anterior
      d.linhas = d.linhas.map(valores => {
        const l = {};
        CAMPOS.forEach((c, i) => { l[c] = valores[i]; });
        return l;
      });
    }
    return dados;
  }

  function guardar(nome, registro) {
    const bruto = JSON.parse(sessionStorage.getItem(CHAVE) || '{}');
    for (const n of Object.keys(bruto)) if (bruto[n].v !== 4) delete bruto[n];
    bruto[nome] = registro;
    try {
      sessionStorage.setItem(CHAVE, paraJson(bruto));
    } catch (e) {
      throw new Error('Falta espaço no navegador. No Relatório, adicione ao histórico, depois use "Limpar" e acumule por partes.');
    }
  }

  // Identifica a competência pelo cabeçalho (Atribuição / Assessorado).
  function competencia() {
    const m = document.body.innerText.replace(/\s+/g, ' ').match(/Atribuição:\s*(.+?)\s*Data:/);
    return m ? m[1] : (prompt('Dê um nome para esta competência:') || '').trim();
  }

  // Em quadros de outra origem o Chrome bloqueia alert/confirm (e responde "cancelar"). Por isso as
  // perguntas e avisos são desenhados na própria página.
  function caixa(texto, opcoes) {
    return new Promise(ok => {
      const fundo = document.createElement('div');
      fundo.style.cssText = 'position:fixed;inset:0;z-index:2147483647;background:rgba(10,20,40,.5);display:flex;align-items:center;justify-content:center;';
      const c = document.createElement('div');
      c.style.cssText = 'background:#fff;color:#14161a;max-width:480px;border-top:6px solid #173f7a;border-radius:8px;padding:20px 24px;font:14px/1.45 sans-serif;white-space:pre-line;';
      c.textContent = texto;
      const linha = document.createElement('div');
      linha.style.cssText = 'margin-top:16px;display:flex;gap:10px;justify-content:flex-end;';
      opcoes.forEach(([rotulo, valor, principal]) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.textContent = rotulo;
        b.style.cssText = 'padding:8px 16px;border-radius:6px;border:1px solid #173f7a;cursor:pointer;font:bold 13px sans-serif;' +
          (principal ? 'background:#173f7a;color:#fff;' : 'background:#fff;');
        b.addEventListener('click', () => { fundo.remove(); ok(valor); });
        linha.appendChild(b);
      });
      c.appendChild(linha);
      fundo.appendChild(c);
      document.body.appendChild(fundo);
    });
  }
  const perguntar = texto => caixa(texto, [['Cancelar', false], ['Continuar', true, true]]);
  const avisar = texto => caixa(texto, [['OK', true, true]]);

  // "auto" é usado pela extração de todas as competências: sem perguntas e sem recarregar a tela.
  async function acumular(botao, auto) {
    const nome = auto ? auto.nome : competencia();
    if (!nome) return;
    if (!auto && lerAcumulado()[nome] && !(await perguntar('Já há dados de:\n' + nome + '\n\nSubstituir pelos atuais?'))) return;

    botao.disabled = true;
    const inicio = performance.now();
    log('leitura iniciada', { competencia: nome });
    try {
      const lidas = [];   // resultado de cada página, na posição do seu número
      let total = 0, paginas = 1, feitas = 0;
      const colhidas = new Map();   // todo registro com identificador já recebido, em qualquer leitura
      const ler = async pagina => {
        const t0 = performance.now();
        const r = lerPagina(await buscarPagina(pagina));
        if (!lidas[pagina]) feitas++;
        lidas[pagina] = r;
        r.linhas.forEach(l => { if (l.id) colhidas.set(l.id, l); });
        log('página ' + pagina + ': ' + r.linhas.length + ' linhas (' + Math.round(performance.now() - t0) + ' ms)');
        const falta = paginas > 1 && feitas > SIMULTANEAS
          ? Math.ceil((performance.now() - inicio) / feitas * (paginas - feitas) / 60000) : 0;
        botao.textContent = 'Lidas ' + feitas + ' de ' + paginas + ' páginas' + (falta ? ' (faltam ~' + falta + ' min)' : '') + '...';
        return r;
      };
      // Sempre começa na página 1, qualquer que seja a página aberta na tela.
      botao.textContent = 'Lendo página 1...';
      total = (await ler(1)).total;
      paginas = Math.min(MAX_PAGINAS, Math.max(1, Math.ceil(total / POR_PAGINA)));

      // Várias páginas ao mesmo tempo. Para quando houver muitas falhas ou quando "chega" responder que sim.
      const refazer = new Set();
      const emParalelo = async (primeira, chega) => {
        let proxima = primeira;
        const trabalhar = async () => {
          while (proxima <= paginas && refazer.size <= SIMULTANEAS && !chega()) {
            const pagina = proxima++;
            try { await ler(pagina); } catch (e) { refazer.add(pagina); log('falha na página ' + pagina + ': ' + e.message); }
            if (document.visibilityState === 'visible') await new Promise(ok => setTimeout(ok, PAUSA_MS));
          }
        };
        const turmas = [];
        for (let i = 0; i < SIMULTANEAS; i++) turmas.push(trabalhar());
        await Promise.all(turmas);
        return proxima;
      };
      // Muitas falhas indicam sessão expirada: a primeira releitura abaixo mostra o erro.
      for (let p = await emParalelo(2, () => false); p <= paginas; p++) refazer.add(p);

      // Pedidas em paralelo, o servidor pode entregar a uma página o conteúdo de outra. Quando um registro
      // aparece em duas páginas, não se sabe qual delas veio errada: as duas são lidas de novo, uma por vez.
      const dono = new Map();
      for (let p = 1; p <= paginas; p++) {
        const r = lidas[p];
        if (!r) continue;
        if (r.linhas.length !== Math.min(POR_PAGINA, total - (p - 1) * POR_PAGINA)) refazer.add(p);
        r.linhas.forEach(l => {
          if (!l.id) return;
          if (dono.has(l.id) && dono.get(l.id) !== p) { refazer.add(p); refazer.add(dono.get(l.id)); }
          else dono.set(l.id, p);
        });
      }
      for (const p of refazer) {
        log('relendo a página ' + p);
        await ler(p);
      }

      // Registros sem identificador (sigilosos) são contados pela posição na página.
      const semId = new Map();
      const guardarSemId = () => {
        for (let p = 1; p <= paginas; p++) {
          if (lidas[p]) lidas[p].linhas.forEach((l, i) => { if (!l.id) semId.set(Object.values(l).join('|') + '|' + p + '|' + i, l); });
        }
      };
      guardarSemId();
      // Se ainda faltar algo, percorre a lista outra vez, somando o que aparecer de novo.
      const completa = () => colhidas.size + semId.size >= total;
      if (!completa()) {
        log('faltam ' + (total - colhidas.size - semId.size) + ' registros: segunda passagem');
        refazer.clear();
        feitas = 0;
        lidas.length = 0;
        botao.textContent = 'Faltaram registros: conferindo a lista outra vez...';
        await emParalelo(1, completa);
        for (const p of refazer) await ler(p);
        // só acrescenta sigilosos ainda desconhecidos, para não contá-los duas vezes
        const conhecidos = new Set([...semId.values()].map(l => Object.values(l).join('|')));
        lidas.forEach((r, p) => r && r.linhas.forEach((l, i) => {
          if (!l.id && !conhecidos.has(Object.values(l).join('|'))) semId.set(Object.values(l).join('|') + '|' + p + '|' + i, l);
        }));
      }
      const todas = new Map([...colhidas, ...semId]);
      if (todas.size !== total && !auto && !(await perguntar('Atenção: o sistema informa ' + total + ' registros, mas foram lidos ' +
        todas.size + '. A lista pode ter mudado durante a leitura. Guardar assim mesmo?'))) return;

      const agora = new Date();
      guardar(nome, {
        v: 4, quando: agora.toLocaleString('pt-BR'), momento: agora.toLocaleString('sv-SE'), total,
        linhas: [...todas.values()].map(l => CAMPOS.map(c => l[c]))
      });
      log('dados guardados', { registros: todas.size, total, segundos: +((performance.now() - inicio) / 1000).toFixed(1) });
      if (auto) return { nome, lidos: todas.size, total };
      if (!auto) await avisar('Guardados ' + todas.size + ' de ' + total + ' registros de:\n' + nome);

      log('voltando a tela para a página 1');
      campoPagina.value = '1';
      HTMLFormElement.prototype.submit.call(form);
    } catch (erro) {
      console.error('[Conclusos] falha na leitura:', erro);
      if (auto) throw erro;
      await avisar('Não foi possível ler a lista. ' + erro.message);
    } finally {
      botao.disabled = false;
      if (!auto) atualizarPainel();
    }
  }

  // Esta função é copiada para dentro da aba nova; não usa nada de fora dela.
  function montarRelatorio(dados, historico) {
    const VAZIO = '(vazio)';
    const FAIXAS = ['Até 30 dias', '31 a 60 dias', '61 a 90 dias', 'Mais de 90 dias', 'Sem data'];
    const PRE = ['Não iniciada', 'Iniciada', 'Concluída', VAZIO];
    const hoje = new Date();
    const diaUtc = (a, m, d) => Date.UTC(a, m, d) / 86400000;
    const linhas = [];
    Object.entries(dados).forEach(([nome, bloco]) => bloco.linhas.forEach(original => {
      const l = { ...original, competencia: nome };
      const m = l.recebimento.match(/(\d{2})\/(\d{2})\/(\d{4})/);
      l.dias = m ? diaUtc(hoje.getFullYear(), hoje.getMonth(), hoje.getDate()) - diaUtc(+m[3], m[2] - 1, +m[1]) : null;
      l.faixa = FAIXAS[l.dias == null ? 4 : l.dias <= 30 ? 0 : l.dias <= 60 ? 1 : l.dias <= 90 ? 2 : 3];
      ['agrupador', 'localizador', 'tipoConclusao', 'tipo', 'preAnalise'].forEach(c => { l[c] = l[c] || VAZIO; });
      linhas.push(l);
    }));

    const el = (tag, classe, texto, pai) => {
      const e = document.createElement(tag);
      if (classe) e.className = classe;
      if (texto != null) e.textContent = texto;
      if (pai) pai.appendChild(e);
      return e;
    };
    const comparador = new Intl.Collator('pt-BR', { numeric: true });
    const compara = (a, b) => comparador.compare(String(a), String(b));
    const ordenarValores = (campo, valores) => {
      const fixa = campo === 'faixa' ? FAIXAS : campo === 'preAnalise' ? PRE : null;
      return valores.sort(fixa ? (a, b) => fixa.indexOf(a) - fixa.indexOf(b) : compara);
    };

    const topo = el('header', null, null, document.body);
    el('h1', null, 'Relatório de conclusos', topo);
    Object.entries(dados).forEach(([n, d]) => {
      const completo = d.linhas.length === d.total;
      el('div', completo ? 'fonte' : 'fonte alerta',
        (completo ? '' : '⚠ INCOMPLETO · ') + n + ' · ' + d.linhas.length + ' de ' + d.total + ' · lido em ' + d.quando, topo);
    });

    // Linhas sem número (sigilosos) contam uma a uma.
    const contarProcessos = lista => new Set(lista.map(l => /\d{7}-/.test(l.recurso) ? l.recurso : l)).size;

    // Escolha entre os modelos A e B, lembrada neste navegador.
    function seletorModelo(pai, chave, rotulos, aoMudar) {
      let atual = 'A';
      try { if (localStorage.getItem(chave) === 'B') atual = 'B'; } catch (e) { /* vale o padrão */ }
      const caixa = el('div', 'modelos', null, pai);
      const botoes = ['A', 'B'].map((m, i) => {
        const b = el('button', null, 'Modelo ' + m + ': ' + rotulos[i], caixa);
        b.type = 'button';
        b.setAttribute('aria-pressed', m === atual);
        b.addEventListener('click', () => {
          atual = m;
          botoes.forEach((x, j) => x.setAttribute('aria-pressed', 'AB'[j] === m));
          try { localStorage.setItem(chave, m); } catch (e) { /* ignora */ }
          aoMudar();
        });
        return b;
      });
      return () => atual;
    }

    // Filtros gerais compartilhados entre o dashboard e as tabelas.
    const comum = { competencia: '', area: '' };
    const temDados = linhas.length > 0;

    // Cível/Crime pelo "Tipo do recurso". Habeas corpus é sempre crime.
    // Sem nenhuma das duas indicações (ou com ambas), entra nas duas.
    function areasDoTipo(tipo) {
      const t = String(tipo).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
      if (/habeas/.test(t)) return ['crime'];
      const civel = /civel|civeis/.test(t), crime = /crim/.test(t);
      return civel === crime ? ['civel', 'crime'] : [civel ? 'civel' : 'crime'];
    }

    // ================= DASHBOARD =================
    function dashboard(raiz, abrirLista) {
      const DIM = {
        competencia: 'Competência', preAnalise: 'Pré-análise', faixa: 'Tempo desde o recebimento', urgente: 'Urgente',
        tipo: 'Tipo do recurso', tipoConclusao: 'Tipo da conclusão', agrupador: 'Agrupador', localizador: 'Localizador'
      };
      const filtros = {};
      const expandidos = {};
      const daArea = () => linhas.filter(l => !comum.area || areasDoTipo(l.tipo).includes(comum.area));
      const filtrar = ignorar => daArea().filter(l => Object.entries(filtros).every(([c, v]) => c === ignorar || l[c] === v));
      const definir = (campo, valor) => {
        if (valor) filtros[campo] = valor; else delete filtros[campo];
        if (campo === 'competencia') comum.competencia = valor;
        desenhar();
      };
      const numero = v => v.toLocaleString('pt-BR');
      const parte = (n, total) => total ? (100 * n / total).toLocaleString('pt-BR', { maximumFractionDigits: 1 }) + '%' : '–';

      const modelo = seletorModelo(raiz, 'conclusosModeloDash', ['régua do tempo', 'mapa da equipe'], () => desenhar());

      // Filtros principais em destaque; os demais ficam recolhidos.
      const barra = el('div', 'barra geral', null, raiz);
      const seletores = {};
      const novoSeletor = (pai, rotulo, aoMudar) => {
        const s = el('select', null, null, el('label', null, rotulo, pai));
        s.setAttribute('aria-label', rotulo);
        s.addEventListener('change', () => aoMudar(s.value));
        return s;
      };
      const preencher = (s, campo) => {
        s.textContent = '';
        el('option', null, 'Todos', s).value = '';
        ordenarValores(campo, [...new Set(linhas.map(l => l[campo]))]).forEach(v => { el('option', null, v, s).value = v; });
      };
      seletores.competencia = novoSeletor(barra, 'Competência', v => definir('competencia', v));
      preencher(seletores.competencia, 'competencia');
      seletores.competencia.options[0].textContent = 'Todas';
      const seletorArea = novoSeletor(barra, 'Cível / Crime', v => { comum.area = v; desenhar(); });
      [['', 'Todos'], ['civel', 'Cível'], ['crime', 'Crime']].forEach(([v, t]) => { el('option', null, t, seletorArea).value = v; });
      const mais = el('details', 'maisFiltros', null, barra);
      el('summary', 'acao', 'Mais filtros', mais);
      const outros = el('div', 'barra', null, mais);
      Object.entries(DIM).filter(([c]) => c !== 'competencia').forEach(([campo, rotulo]) => {
        seletores[campo] = novoSeletor(outros, rotulo, v => definir(campo, v));
        preencher(seletores[campo], campo);
      });
      el('button', 'acao', 'Limpar filtros', barra).addEventListener('click', () => {
        Object.keys(filtros).forEach(c => delete filtros[c]);
        comum.area = comum.competencia = '';
        desenhar();
      });
      const contagem = el('p', 'suave', '', raiz);
      const conteudo = el('main', null, null, raiz);
      const dica = el('div', 'dica', null, raiz);

      const comDica = (alvo, texto) => {
        alvo.addEventListener('mousemove', ev => {
          dica.textContent = texto;
          dica.style.display = 'block';
          dica.style.left = Math.max(8, Math.min(ev.clientX + 12, innerWidth - dica.offsetWidth - 20)) + 'px';
          dica.style.top = (ev.clientY + 14) + 'px';
        });
        alvo.addEventListener('mouseleave', () => { dica.style.display = 'none'; });
      };

      function grafico(campo, pai) {
        const base = filtrar(campo);   // ignora o próprio filtro, para permitir trocar a seleção
        const grupos = new Map();
        base.forEach(l => {
          const g = grupos.get(l[campo]) || { n: 0, urg: 0 };
          g.n++;
          if (l.urgente === 'Sim') g.urg++;
          grupos.set(l[campo], g);
        });
        const itens = [...grupos];
        itens.sort(campo === 'faixa' ? (a, b) => FAIXAS.indexOf(a[0]) - FAIXAS.indexOf(b[0])
          : (a, b) => b[1].n - a[1].n || compara(a[0], b[0]));
        const cartao = el('div', 'cartao', null, pai);
        el('h3', null, DIM[campo], cartao);
        if (!itens.length) { el('p', 'suave', 'Sem registros.', cartao); return; }
        const maximo = Math.max(...itens.map(i => i[1].n));
        itens.slice(0, expandidos[campo] ? itens.length : 8).forEach(([valor, g]) => {
          const b = el('button', 'linha', null, cartao);
          if (filtros[campo]) b.classList.add(filtros[campo] === valor ? 'sel' : 'apagada');
          el('span', 'nome', valor, b);
          el('i', null, null, el('span', 'trilho', null, b)).style.width = (100 * g.n / maximo) + '%';
          el('span', 'n', numero(g.n), b);
          el('span', 'n suave', parte(g.n, base.length), b);
          b.addEventListener('click', () => definir(campo, filtros[campo] === valor ? '' : valor));
          comDica(b, valor + ': ' + g.n + ', sendo ' + g.urg + ' urgente(s)');
        });
        if (itens.length > 8) {
          el('button', 'mais', expandidos[campo] ? 'Mostrar só os 8 primeiros' : 'Mostrar todos (' + itens.length + ')', cartao)
            .addEventListener('click', () => { expandidos[campo] = !expandidos[campo]; desenhar(); });
        }
      }

      // Uma barra única com as três situações da pré-análise.
      function situacaoPreAnalise(pai) {
        const base = filtrar('preAnalise');
        const cartao = el('div', 'cartao', null, pai);
        el('h3', null, 'Situação da pré-análise', cartao);
        const faixa = el('div', 'empilhada', null, cartao);
        const legenda = el('div', 'legenda', null, cartao);
        PRE.forEach((valor, i) => {
          const n = base.filter(l => l.preAnalise === valor).length;
          if (!n) return;
          const rotulo = valor + ': ' + numero(n) + ' (' + parte(n, base.length) + ')';
          const trecho = el('button', 'cor' + i, null, faixa);
          const item = el('button', null, null, legenda);
          el('i', 'cor' + i, null, item);
          item.append(rotulo);
          trecho.style.flexGrow = n;
          trecho.setAttribute('aria-label', rotulo);
          comDica(trecho, rotulo);
          [trecho, item].forEach(b => {
            if (filtros.preAnalise) b.classList.add(filtros.preAnalise === valor ? 'sel' : 'apagada');
            b.addEventListener('click', () => definir('preAnalise', filtros.preAnalise === valor ? '' : valor));
          });
        });
        if (!base.length) el('p', 'suave', 'Sem registros.', cartao);
      }

      const secao = (titulo, classe) => {
        el('h2', 'secao', titulo, conteudo);
        return el('section', classe, null, conteudo);
      };

      const medianaDias = vistas => {
        const dias = vistas.map(l => l.dias).filter(d => d != null).sort((a, b) => a - b);
        if (!dias.length) return 'Sem datas para calcular o tempo.';
        const meio = Math.floor(dias.length / 2);
        const m = dias.length % 2 ? dias[meio] : Math.round((dias[meio - 1] + dias[meio]) / 2);
        return 'Metade aguarda há até ' + m + ' dias. O mais antigo, há ' + dias[dias.length - 1] + ' dias.';
      };
      const botaoLista = (pai, classe, quantidade, rotulo, linhasLista, descricao, campoOrdem) => {
        const b = el('button', classe, null, pai);
        el('b', null, numero(quantidade), b);
        el('span', null, rotulo, b);
        b.disabled = !linhasLista.length;
        b.addEventListener('click', () => abrirLista(linhasLista, descricao, { c: campoOrdem, s: -1 }));
        return b;
      };
      const atalhos = (pai, classe, vistas) => {
        const urgentes = vistas.filter(l => l.urgente === 'Sim');
        const juntadas = vistas.filter(l => Number(l.juntadas) > 0);
        botaoLista(pai, classe + ' urg', urgentes.length, 'urgentes ›', urgentes, 'urgentes', 'dias');
        botaoLista(pai, classe, contarProcessos(juntadas), 'processos com juntadas posteriores ›', juntadas,
          'com juntadas posteriores', 'juntadas');
      };

      // ---- Modelo A: régua do tempo ----
      function modeloA(vistas) {
        const antigos = vistas.filter(l => l.dias > 90).length;
        el('h2', 'manchete', numero(vistas.length) + ' conclusos, ' + numero(antigos) + ' há mais de 90 dias', conteudo);
        const base = filtrar('faixa');
        const regua = el('div', 'regua', null, conteudo);
        const semData = base.some(l => l.faixa === FAIXAS[4]);
        FAIXAS.slice(0, semData ? 5 : 4).forEach((faixa, i) => {
          const n = base.filter(l => l.faixa === faixa).length;
          const b = el('button', 'faixa', null, regua);
          b.style.flexGrow = n || 0.1;
          if (filtros.faixa) b.classList.add(filtros.faixa === faixa ? 'sel' : 'apagada');
          el('i', 'idade' + i, null, b);
          el('b', null, numero(n), b);
          el('span', null, faixa, b);
          el('span', 'suave', parte(n, base.length), b);
          b.addEventListener('click', () => definir('faixa', filtros.faixa === faixa ? '' : faixa));
        });
        const linha = el('div', 'atalhos', null, conteudo);
        atalhos(linha, 'atalho', vistas);
        el('span', null, medianaDias(vistas), linha);
        const duas = el('section', 'graficos', null, conteudo);
        situacaoPreAnalise(duas);
        grafico('agrupador', duas);
      }

      // ---- Modelo B: mapa da equipe (agrupador x tempo) ----
      function modeloB(vistas) {
        const topoMapa = el('section', 'mapaTopo', null, conteudo);
        const cartao = el('div', 'cartao', null, topoMapa);
        el('h3', null, 'Quem está com o quê, e há quanto tempo (clique em um número para ver a lista)', cartao);
        const semData = vistas.some(l => l.faixa === FAIXAS[4]);
        const faixas = FAIXAS.slice(0, semData ? 5 : 4);
        const grupos = new Map();
        vistas.forEach(l => {
          if (!grupos.has(l.agrupador)) grupos.set(l.agrupador, []);
          grupos.get(l.agrupador).push(l);
        });
        const todos = [...grupos].sort((a, b) => b[1].length - a[1].length || compara(a[0], b[0]));
        const mostrados = todos.slice(0, expandidos.mapa ? todos.length : 15);
        let maximo = 1;
        todos.forEach(([, lista]) => faixas.forEach(f => { maximo = Math.max(maximo, lista.filter(l => l.faixa === f).length); }));
        const t = el('table', 'mapa', null, el('div', 'lado', null, cartao));
        const cab = el('tr', null, null, el('thead', null, null, t));
        ['Agrupador', ...faixas, 'Total'].forEach(x => el('th', null, x, cab));
        const corpo = el('tbody', null, null, t);
        const celula = (tr, lista, classe, descricao) => {
          const b = el('button', classe, numero(lista.length), el('td', null, null, tr));
          b.disabled = !lista.length;
          b.addEventListener('click', () => abrirLista(lista, descricao, { c: 'dias', s: -1 }));
        };
        mostrados.forEach(([nome, lista]) => {
          const tr = el('tr', null, null, corpo);
          el('th', null, nome, tr);
          faixas.forEach(f => {
            const sub = lista.filter(l => l.faixa === f);
            const passo = !sub.length ? 0 : Math.min(4, 1 + Math.floor(3.999 * sub.length / maximo));
            celula(tr, sub, 'calor' + passo, 'do agrupador "' + nome + '" na faixa "' + f + '"');
          });
          celula(tr, lista, 'soma', 'do agrupador "' + nome + '"');
        });
        const rodape = el('tr', null, null, corpo);
        el('th', null, 'Total geral', rodape);
        faixas.forEach(f => celula(rodape, vistas.filter(l => l.faixa === f), 'soma', 'na faixa "' + f + '"'));
        celula(rodape, vistas, 'soma', 'do filtro atual');
        if (todos.length > 15) {
          el('button', 'mais', expandidos.mapa ? 'Mostrar só os 15 maiores' : 'Mostrar todos os agrupadores (' + todos.length + ')', cartao)
            .addEventListener('click', () => { expandidos.mapa = !expandidos.mapa; desenhar(); });
        }
        const lado = el('div', 'numeros', null, topoMapa);
        const fixo = (n, rotulo) => {
          const d = el('div', 'numero', null, lado);
          el('b', null, n, d);
          el('span', null, rotulo, d);
        };
        fixo(numero(vistas.length), 'conclusos. ' + medianaDias(vistas));
        atalhos(lado, 'numero', vistas);
        fixo(parte(vistas.filter(l => l.preAnalise === 'Concluída').length, vistas.length), 'com pré-análise concluída');
        situacaoPreAnalise(conteudo);
      }

      function desenhar() {
        if (comum.competencia) filtros.competencia = comum.competencia; else delete filtros.competencia;
        const vistas = filtrar();
        Object.entries(seletores).forEach(([c, s]) => { s.value = filtros[c] || ''; });
        seletorArea.value = comum.area;
        contagem.textContent = numero(vistas.length) + ' de ' + numero(linhas.length) +
          ' conclusos. Clique em uma barra para filtrar. Habeas corpus conta como crime; tipos sem indicação, nas duas áreas.';
        dica.style.display = 'none';
        conteudo.textContent = '';
        conteudo.className = 'modelo' + modelo();
        if (modelo() === 'A') modeloA(vistas); else modeloB(vistas);

        const perfil = secao('Perfil do acervo', 'graficos');
        grafico('tipo', perfil);
        grafico('tipoConclusao', perfil);
        if (Object.keys(dados).length > 1) grafico('competencia', perfil);

        const equipe = secao('Distribuição interna', 'graficos');
        if (modelo() === 'B') grafico('agrupador', equipe);
        grafico('localizador', equipe);
      }
      desenhar.descricao = () => {
        const partes = Object.entries(filtros).map(([c, v]) => DIM[c] + ': ' + v);
        if (comum.area) partes.push(comum.area === 'civel' ? 'Cível' : 'Crime');
        return partes;
      };
      return desenhar;
    }

    // ================= TABELAS =================
    // Filtro com várias opções marcáveis. Nada marcado = todos.
    function filtroMultiplo(pai, rotulo, aoMudar) {
      const marcados = new Set();
      let opcoes = [];
      const d = el('details', 'multi', null, pai);
      const resumo = el('summary', null, 'Todos', d);
      resumo.setAttribute('aria-label', 'Filtrar ' + rotulo);
      const painel = el('div', 'opcoes', null, d);
      const busca = el('input', null, null, painel);
      busca.placeholder = 'procurar opção';
      const nenhum = el('button', 'mais', 'Desmarcar todos', painel);
      const lista = el('div', null, null, painel);

      const rotular = () => {
        resumo.textContent = !marcados.size ? 'Todos' : marcados.size === 1 ? [...marcados][0] : marcados.size + ' selecionados';
      };
      function listar() {
        lista.textContent = '';
        const termo = busca.value.toLowerCase();
        opcoes.filter(v => v.toLowerCase().includes(termo)).forEach(v => {
          const item = el('label', null, null, lista);
          const marca = el('input', null, null, item);
          marca.type = 'checkbox';
          marca.checked = marcados.has(v);
          marca.addEventListener('change', () => {
            if (marca.checked) marcados.add(v); else marcados.delete(v);
            rotular();
            aoMudar();
          });
          item.append(v);
        });
      }
      const definir = valores => {
        marcados.clear();
        valores.forEach(v => marcados.add(v));
        busca.value = '';
        rotular();
        listar();
      };
      busca.addEventListener('input', listar);
      nenhum.addEventListener('click', () => { definir([]); aoMudar(); });
      // Posição fixa para a lista não ser cortada pela rolagem da tabela.
      d.addEventListener('toggle', () => {
        if (!d.open) return;
        document.querySelectorAll('details.multi[open]').forEach(outro => { if (outro !== d) outro.open = false; });
        const caixa = resumo.getBoundingClientRect();
        painel.style.left = Math.max(8, Math.min(caixa.left, innerWidth - 340)) + 'px';
        painel.style.top = (caixa.bottom + 4) + 'px';
        painel.style.maxHeight = Math.max(160, innerHeight - caixa.bottom - 16) + 'px';
      });
      document.addEventListener('click', e => { if (d.open && e.target.isConnected && !d.contains(e.target)) d.open = false; });
      return {
        marcados,
        definir,
        opcoes: valores => { opcoes = [...new Set([...valores, ...marcados])].sort(compara); listar(); }
      };
    }

    // Tabela com ordenação, filtro por coluna e paginação. "obter" devolve as linhas já com os filtros gerais.
    function tabela(id, pai, colunas, obter, ordemInicial, opcoes = {}) {
      let registros = [];
      const filtros = {};
      let ordem = { ...ordemInicial };
      // Colunas visíveis, lembradas neste navegador (guarda só os nomes das colunas).
      const CHAVE_COLUNAS = 'conclusosColunas:' + id;
      let ocultas = new Set(colunas.filter(c => c.oculta).map(c => c.c));
      try {
        const salvas = JSON.parse(localStorage.getItem(CHAVE_COLUNAS));
        if (Array.isArray(salvas)) ocultas = new Set(salvas);
      } catch (e) { /* sem armazenamento: vale o padrão */ }
      const barra = el('div', 'barra', null, pai);
      const contagem = el('span', 'suave', '', barra);
      const limpar = el('button', 'acao', 'Limpar filtros da tabela', barra);
      const seletorColunas = el('details', 'multi', null, barra);
      el('summary', 'acao', 'Colunas', seletorColunas);
      const opcoesColunas = el('div', 'opcoes', null, seletorColunas);
      // Blocos recolhidos do modelo "por responsável"; todos começam abertos.
      const fechados = new Set();
      const ajustarBloco = bloco => {
        const fechado = fechados.has(bloco.dataset.nome);
        bloco.classList.toggle('fechado', fechado);
        bloco.querySelector('.alternar').setAttribute('aria-expanded', !fechado);
        bloco.querySelector('.seta').textContent = fechado ? '▸ ' : '▾ ';
      };
      const botoesBlocos = [['Colapsar todos', true], ['Expandir todos', false]].map(([rotulo, fechar]) => {
        const b = el('button', 'acao', rotulo, barra);
        b.addEventListener('click', () => {
          blocos.querySelectorAll('.bloco').forEach(bloco => {
            if (fechar) fechados.add(bloco.dataset.nome); else fechados.delete(bloco.dataset.nome);
            ajustarBloco(bloco);
          });
        });
        return b;
      });
      const barraFiltros = opcoes.filtrosNaBarra ? el('div', 'barra campos', null, pai) : null;
      const campos = {};
      const caixa = el('div', 'cartao rolagem', null, pai);
      const blocos = el('div', 'blocos', null, pai);
      const t = el('table', null, null, caixa);
      const cab = el('thead', null, null, t);
      const titulos = el('tr', null, null, cab);
      const linhaFiltros = el('tr', 'filtros', null, cab);
      if (barraFiltros) linhaFiltros.hidden = true;
      const corpo = el('tbody', null, null, t);
      const controles = {};

      function desenhar() {
        const vistas = registros.filter(r => colunas.every(col => {
          const valor = String(r[col.c] ?? '');
          if (col.multi) {
            const marcados = controles[col.c].marcados;
            return !marcados.size || marcados.has(valor);
          }
          const v = filtros[col.c];
          if (!v) return true;
          if (col.lista) return valor === v;
          if (col.num) return Number(valor) >= Number(v);
          return valor.toLowerCase().includes(v.toLowerCase());
        }));
        const chave = r => {
          const v = r[ordem.c] ?? '';
          return ordem.c === 'recebimento' || ordem.c === 'distribuicao'
            ? String(v).replace(/^(\d{2})\/(\d{2})\/(\d{4})/, '$3$2$1') : v;
        };
        vistas.sort((a, b) => ordem.s * compara(chave(a), chave(b)));
        const visiveis = colunas.filter(c => !ocultas.has(c.c));
        const porResponsavel = opcoes.modelo && opcoes.modelo() === 'B';
        const linhaDe = (r, cols, destino) => {
          const classes = [Number(r.juntadas) > 0 ? 'juntada' : '', r.urgente === 'Sim' ? 'urgente' : ''].join(' ').trim();
          const tr = el('tr', classes || null, null, destino);
          cols.forEach(col => {
            const td = el('td', col.num ? 'n' : col.c === 'recurso' ? 'proc' : null, null, tr);
            if (col.abrir) el('button', 'mais', r[col.c], td).addEventListener('click', () => col.abrir(r));
            else td.textContent = col.formato ? col.formato(r) : r[col.c] ?? '';
          });
        };
        corpo.textContent = '';
        blocos.textContent = '';
        caixa.style.display = porResponsavel ? 'none' : '';
        botoesBlocos.forEach(b => { b.style.display = porResponsavel ? '' : 'none'; });
        if (porResponsavel) {
          const cols = visiveis.filter(c => c.c !== 'agrupador');
          const grupos = new Map();
          vistas.forEach(r => {
            if (!grupos.has(r.agrupador)) grupos.set(r.agrupador, []);
            grupos.get(r.agrupador).push(r);
          });
          [...grupos].sort((a, b) => (a[0] === VAZIO) - (b[0] === VAZIO) || compara(a[0], b[0])).forEach(([nome, lista]) => {
            const bloco = el('section', 'bloco', null, blocos);
            const titulo = el('div', 'blocoTitulo', null, bloco);
            bloco.dataset.nome = nome;
            const alternar = el('button', 'alternar', null, el('h2', null, null, titulo));
            el('span', 'seta', '', alternar);
            alternar.append(nome === VAZIO ? 'Sem agrupador' : nome);
            titulo.addEventListener('click', () => {
              if (fechados.has(nome)) fechados.delete(nome); else fechados.add(nome);
              ajustarBloco(bloco);
            });
            el('span', null, lista.length + ' conclusos, ' + lista.filter(r => r.urgente === 'Sim').length + ' urgente(s), ' +
              lista.filter(r => r.preAnalise === 'Concluída').length + ' com pré-análise concluída', titulo);
            const tb = el('table', null, null, el('div', 'lado', null, bloco));
            const th = el('tr', null, null, el('thead', null, null, tb));
            cols.forEach(c => el('th', c.num ? 'n' : null, c.r, th));
            const corpoBloco = el('tbody', null, null, tb);
            lista.forEach(r => linhaDe(r, cols, corpoBloco));
            ajustarBloco(bloco);
          });
          if (!vistas.length) el('p', 'suave', 'Nenhum processo com esses filtros.', blocos);
        } else {
          const fragmento = document.createDocumentFragment();
          vistas.forEach(r => linhaDe(r, visiveis, fragmento));
          corpo.appendChild(fragmento);
        }
        contagem.textContent = vistas.length + ' de ' + registros.length + ' linhas';
        colunas.forEach((col, i) => {
          const exibir = ocultas.has(col.c) ? 'none' : '';
          titulos.children[i].style.display = linhaFiltros.children[i].style.display = exibir;
          if (campos[col.c]) campos[col.c].style.display = exibir;
          titulos.children[i].firstChild.textContent = col.r + (col.c === ordem.c ? (ordem.s > 0 ? ' ▲' : ' ▼') : '');
        });
      }
      const refiltrar = () => desenhar();
      let espera;
      const refiltrarComPausa = () => { clearTimeout(espera); espera = setTimeout(desenhar, 250); };

      colunas.forEach(col => {
        el('button', null, col.r, el('th', col.num ? 'n' : null, null, titulos)).addEventListener('click', () => {
          ordem = { c: col.c, s: ordem.c === col.c ? -ordem.s : 1 };
          desenhar();
        });
        let th = el('th', null, null, linhaFiltros);
        if (col.semFiltro) return;
        if (barraFiltros) {
          th = campos[col.c] = el('div', 'campo', null, barraFiltros);
          el('span', null, col.r, th);
        }
        if (col.multi) { controles[col.c] = filtroMultiplo(th, col.r, refiltrar); return; }
        const c = el(col.lista ? 'select' : 'input', null, null, th);
        if (!col.lista) {
          c.placeholder = col.num ? 'mínimo' : 'filtrar';
          if (col.num) c.type = 'number';
        }
        c.setAttribute('aria-label', 'Filtrar ' + col.r);
        c.addEventListener('input', () => { filtros[col.c] = c.value; if (col.lista) refiltrar(); else refiltrarComPausa(); });
        controles[col.c] = c;
      });

      colunas.forEach(col => {
        const item = el('label', null, null, opcoesColunas);
        const marca = el('input', null, null, item);
        marca.type = 'checkbox';
        marca.checked = !ocultas.has(col.c);
        item.append(col.r);
        marca.addEventListener('change', () => {
          if (marca.checked) ocultas.delete(col.c);
          else if (ocultas.size === colunas.length - 1) { marca.checked = true; return; }   // ao menos uma coluna
          else {
            ocultas.add(col.c);
            // coluna oculta não pode continuar filtrando sem que se veja
            delete filtros[col.c];
            const c = controles[col.c];
            if (c) { if (col.multi) c.definir([]); else c.value = ''; }
          }
          try { localStorage.setItem(CHAVE_COLUNAS, JSON.stringify([...ocultas])); } catch (e) { /* ignora */ }
          desenhar();
        });
      });
      seletorColunas.addEventListener('toggle', () => {
        if (!seletorColunas.open) return;
        const caixaBotao = seletorColunas.firstChild.getBoundingClientRect();
        opcoesColunas.style.left = Math.max(8, Math.min(caixaBotao.left, innerWidth - 340)) + 'px';
        opcoesColunas.style.top = (caixaBotao.bottom + 4) + 'px';
        opcoesColunas.style.maxHeight = Math.max(160, innerHeight - caixaBotao.bottom - 16) + 'px';
      });
      document.addEventListener('click', e => {
        if (seletorColunas.open && !seletorColunas.contains(e.target)) seletorColunas.open = false;
      });

      function zerar() {
        Object.keys(filtros).forEach(c => delete filtros[c]);
        colunas.forEach(col => {
          const c = controles[col.c];
          if (!c) return;
          if (col.multi) c.definir([]); else c.value = '';
        });
      }
      function ordenar(nova) { ordem = { ...nova }; }
      // Recarrega as linhas e as opções dos filtros quando os filtros gerais mudam.
      function atualizar() {
        registros = obter();
        colunas.forEach(col => {
          const c = controles[col.c];
          if (!c) return;
          const valores = [...new Set(registros.map(r => String(r[col.c] ?? '')))];
          if (col.multi) c.opcoes(valores);
          else if (col.lista) {
            const atual = filtros[col.c] || '';
            if (atual && !valores.includes(atual)) valores.push(atual);
            c.textContent = '';
            el('option', null, 'Todos', c).value = '';
            ordenarValores(col.c, valores).forEach(v => { el('option', null, v, c).value = v; });
            c.value = atual;
          }
        });
        refiltrar();
      }
      limpar.addEventListener('click', () => { zerar(); refiltrar(); });

      return {
        atualizar,
        redesenhar: desenhar,
        descricao: () => colunas.map(col => {
          const v = col.multi && controles[col.c] ? [...controles[col.c].marcados].join(', ') : filtros[col.c];
          return v ? col.r + ': ' + v : '';
        }).filter(Boolean),
        mostrarTudo: nova => { zerar(); ordenar(nova); atualizar(); },
        aplicar: valores => {   // filtros vindos de um resumo
          zerar();
          Object.entries(valores).forEach(([c, v]) => { if (controles[c]) controles[c].definir([v]); });
          atualizar();
        }
      };
    }

    function agrupar(base, chaves) {
      const grupos = new Map();
      base.forEach(l => {
        const id = JSON.stringify(chaves.map(c => l[c]));
        let g = grupos.get(id);
        if (!g) {
          g = { total: 0, urgentes: 0, concluida: 0, iniciada: 0, nao: 0, antigos: 0, velho: 0 };
          chaves.forEach(c => { g[c] = l[c]; });
          grupos.set(id, g);
        }
        g.total++;
        if (l.urgente === 'Sim') g.urgentes++;
        if (l.preAnalise === 'Concluída') g.concluida++;
        if (l.preAnalise === 'Iniciada') g.iniciada++;
        if (l.preAnalise === 'Não iniciada') g.nao++;
        if (l.dias > 90) g.antigos++;
        if (l.dias > g.velho) g.velho = l.dias;
      });
      return [...grupos.values()];
    }

    function tabelas(barraRaiz, criarAba, mostrar) {
      const base = () => linhas.filter(l => (!comum.competencia || l.competencia === comum.competencia) &&
        (!comum.area || areasDoTipo(l.tipo).includes(comum.area)));

      const barraGeral = el('div', 'barra geral', null, barraRaiz);
      const escolha = (rotulo, opcoes, campo) => {
        const s = el('select', null, null, el('label', null, rotulo, barraGeral));
        s.setAttribute('aria-label', rotulo);
        opcoes.forEach(([v, texto]) => { el('option', null, texto, s).value = v; });
        s.addEventListener('change', () => { comum[campo] = s.value; atualizarTudo(); });
        return s;
      };
      const seletorCompetencia = escolha('Competência',
        [['', 'Todas'], ...Object.keys(dados).map(n => [n, n])], 'competencia');
      const seletorArea = escolha('Cível / Crime', [['', 'Todos'], ['civel', 'Cível'], ['crime', 'Crime']], 'area');
      const totalGeral = el('span', 'suave', '', barraGeral);
      el('div', 'suave', 'Cível e Crime são identificados pelo "Tipo do recurso". Habeas corpus conta sempre como crime; ' +
        'tipos sem indicação aparecem nas duas áreas.', barraRaiz);

      // Cada tabela só é redesenhada quando está à vista (são milhares de linhas).
      const registro = {};
      let atual = null;
      const renovar = id => {
        const t = registro[id];
        if (t && t.velha) { t.velha = false; t.tabela.atualizar(); }
      };
      function atualizarTudo() {
        seletorCompetencia.value = comum.competencia;
        seletorArea.value = comum.area;
        totalGeral.textContent = base().length + ' de ' + linhas.length + ' conclusos';
        Object.values(registro).forEach(t => { t.velha = true; });
        if (atual) renovar(atual);
      }
      let versao = null;
      const aoMostrar = id => () => {
        atual = id;
        const agora = comum.competencia + '|' + comum.area;
        if (agora !== versao) { versao = agora; atualizarTudo(); } else renovar(id);
      };

      const lista = (c, r) => ({ c, r, lista: true });
      const multi = (c, r) => ({ c, r, multi: true });
      const areaProcessos = criarAba('processos', 'Processos', aoMostrar('processos'));
      // Recorte aberto a partir do dashboard (conjunto de linhas), sempre sinalizado na tela.
      let recorte = null;
      let processos = null;
      const modelo = seletorModelo(areaProcessos, 'conclusosModeloRel', ['planilha', 'por responsável'], () => processos.redesenhar());
      const aviso = el('div', 'recorte', null, areaProcessos);
      const textoRecorte = el('span', null, '', aviso);
      const tirarRecorte = el('button', 'acao', 'Mostrar todos os processos', aviso);
      aviso.style.display = 'none';
      const baseProcessos = () => recorte ? base().filter(l => recorte.has(l)) : base();
      el('p', 'suave', 'Fundo amarelo: há juntadas posteriores. Texto em vermelho: urgente.', areaProcessos);
      processos = tabela('processos', areaProcessos, [
        { c: 'competencia', r: 'Competência', semFiltro: true }, lista('tipo', 'Tipo do recurso'), { c: 'recurso', r: 'Recurso' },
        { c: 'recebimento', r: 'Recebimento' }, { c: 'dias', r: 'Dias', num: true }, lista('urgente', 'Urgente'),
        lista('preAnalise', 'Pré-análise'), { c: 'juntadas', r: 'Juntadas', num: true },
        lista('tipoConclusao', 'Tipo da conclusão'), multi('agrupador', 'Agrupador'),
        multi('localizador', 'Localizador'), { c: 'distribuicao', r: 'Distribuição' },
        { c: 'sigla', r: 'Sigla / obs.', oculta: true }
      ], baseProcessos, { c: 'dias', s: -1 }, { filtrosNaBarra: true, modelo });
      registro.processos = { tabela: processos, velha: true };
      const semRecorte = () => { recorte = null; aviso.style.display = 'none'; };
      tirarRecorte.addEventListener('click', () => { semRecorte(); processos.atualizar(); });

      // quantidade (percentual em relação aos conclusos daquela linha)
      const comPercentual = c => r => r[c] + ' (' +
        (100 * r[c] / r.total).toLocaleString('pt-BR', { maximumFractionDigits: 1 }) + '%)';

      [['agrupador', 'Por agrupador', ['agrupador']],
        ['localizador', 'Por localizador', ['localizador']],
        ['combinado', 'Agrupador × Localizador', ['agrupador', 'localizador']]].forEach(([id, rotulo, chaves]) => {
        const todas = ['competencia', ...chaves];
        const nomes = { agrupador: 'Agrupador', localizador: 'Localizador' };
        const colunas = [{ c: 'competencia', r: 'Competência', semFiltro: true }].concat(chaves.map(c => ({
          c, r: nomes[c], multi: true,
          abrir: r => {
            comum.competencia = r.competencia;
            semRecorte();
            mostrar('processos');
            const valores = {};
            chaves.forEach(k => { valores[k] = String(r[k]); });
            processos.aplicar(valores);
          }
        }))).concat([
          { c: 'total', r: 'Conclusos', num: true }, { c: 'urgentes', r: 'Urgentes', num: true },
          { c: 'concluida', r: 'Pré-análise concluída', num: true, formato: comPercentual('concluida') },
          { c: 'iniciada', r: 'Pré-análise iniciada', num: true, formato: comPercentual('iniciada') },
          { c: 'nao', r: 'Pré-análise não iniciada', num: true, formato: comPercentual('nao') },
          { c: 'antigos', r: 'Há mais de 90 dias', num: true }, { c: 'velho', r: 'Mais antigo (dias)', num: true }
        ]);
        const area = criarAba(id, rotulo, aoMostrar(id));
        registro[id] = { tabela: tabela(id, area, colunas, () => agrupar(base(), todas), { c: 'total', s: -1 }), velha: true };
      });

      const abrirRecorte = (linhasDoRecorte, descricao, ordemInicial) => {
        recorte = new Set(linhasDoRecorte);
        textoRecorte.textContent = 'Mostrando apenas os conclusos ' + descricao + ': ' + linhasDoRecorte.length +
          ' linha(s), ' + contarProcessos(linhasDoRecorte) + ' processo(s) diferente(s). ';
        aviso.style.display = '';
        mostrar('processos');
        processos.mostrarTudo(ordemInicial);
      };
      abrirRecorte.descricao = id => {
        const partes = [];
        if (comum.competencia) partes.push('Competência: ' + comum.competencia);
        if (comum.area) partes.push(comum.area === 'civel' ? 'Cível' : 'Crime');
        if (id === 'processos' && recorte) partes.push(textoRecorte.textContent.trim());
        return registro[id] ? partes.concat(registro[id].tabela.descricao()) : partes;
      };
      return abrirRecorte;
    }

    // ================= ABAS =================
    const acoes = el('div', 'barra', null, document.body);
    const botaoAdicionar = el('button', 'acao principal', 'Adicionar esta extração ao histórico', acoes);
    const botaoPdf = el('button', 'acao', 'Exportar relatório em PDF', acoes);
    el('span', 'suave', 'Sai a aba aberta, com os filtros aplicados. Na janela, escolha "Salvar como PDF".', acoes);
    botaoAdicionar.disabled = !temDados;
    const cabecalhoPdf = el('p', 'soImpressao', '', topo);
    let abaAtual = 'dashboard';
    const nav = el('nav', null, null, document.body);
    const barraTabelas = el('div', null, null, document.body);
    const abas = {};
    const criarAba = (id, rotulo, aoMostrar, tabelaDeDados = true) => {
      const botao = el('button', null, rotulo, nav);
      const area = el('section', null, null, document.body);
      abas[id] = { botao, area, aoMostrar, tabelaDeDados };
      botao.addEventListener('click', () => mostrar(id));
      return area;
    };
    function mostrar(id) {
      abaAtual = id;
      Object.entries(abas).forEach(([k, a]) => {
        a.area.style.display = k === id ? '' : 'none';
        a.botao.setAttribute('aria-selected', k === id);
      });
      barraTabelas.style.display = abas[id].tabelaDeDados && temDados ? '' : 'none';
      if (abas[id].aoMostrar) abas[id].aoMostrar();
    }

    let redesenharDashboard = null;
    let abrirNaLista = null;
    const areaDashboard = criarAba('dashboard', 'Dashboard', () => { if (redesenharDashboard) redesenharDashboard(); }, false);
    const vazio = 'Nada acumulado. Feche esta aba, use "Acumular conclusos" no Projudi e abra o relatório de novo.';
    if (temDados) {
      redesenharDashboard = dashboard(areaDashboard, (...a) => abrirNaLista(...a));
      abrirNaLista = tabelas(barraTabelas, criarAba, mostrar);
    } else {
      el('p', 'cartao', vazio, areaDashboard);
    }
    const areaHistorico = criarAba('historico', 'Histórico', null, false);
    const controle = historico(areaHistorico, dados);
    botaoAdicionar.addEventListener('click', async () => { mostrar('historico'); await controle.adicionarAtual(); });
    window.addEventListener('beforeprint', () => {
      const filtrosAtivos = abaAtual === 'dashboard' ? (redesenharDashboard ? redesenharDashboard.descricao() : [])
        : abaAtual === 'historico' || !abrirNaLista ? [] : abrirNaLista.descricao(abaAtual);
      cabecalhoPdf.textContent = abas[abaAtual].botao.textContent + '. Gerado em ' + new Date().toLocaleString('pt-BR') + '. ' +
        (abaAtual === 'historico' ? '' : filtrosAtivos.length ? 'Filtros: ' + filtrosAtivos.join('; ') : 'Sem filtros.');
    });
    botaoPdf.addEventListener('click', () => {
      const n = [...abas[abaAtual].area.querySelectorAll('tbody tr')].filter(tr => tr.offsetParent).length;
      if (n > 1500 && !confirm('São ' + n + ' linhas, cerca de ' + Math.ceil(n / 30) + ' páginas ou mais. ' +
        'Filtrar antes reduz o arquivo. Continuar?')) return;
      const titulo = document.title;
      document.title = 'Relatorio de conclusos ' + new Date().toLocaleDateString('sv-SE') + ' ' + abas[abaAtual].botao.textContent.replace('×', 'e');
      window.print();
      document.title = titulo;
    });
    mostrar('dashboard');
  }

  // Também copiada para a aba do relatório. O histórico fica no armazenamento (IndexedDB) do site do Projudi.
  function montarHistorico(raiz, dadosAtuais) {
    const partes = {};
    const criarParte = (nome, tag, classe) => {
      const e = document.createElement(tag);
      if (classe) e.className = classe;
      raiz.appendChild(e);
      partes[nome] = e;
    };
    criarParte('situacao', 'p', 'suave');
    criarParte('abas', 'nav');
    criarParte('conteudo', 'div');
    criarParte('arquivos', 'input');
    Object.assign(partes.arquivos, { type: 'file', accept: '.csv,.json', multiple: true, hidden: true });


    // ---------- utilidades ----------
    const VAZIO = '(vazio)';
    const el = (tag, classe, texto, pai) => {
      const e = document.createElement(tag);
      if (classe) e.className = classe;
      if (texto != null) e.textContent = texto;
      if (pai) pai.appendChild(e);
      return e;
    };
    const comparador = new Intl.Collator('pt-BR', { numeric: true });
    const compara = (a, b) => comparador.compare(String(a), String(b));
    const dataHora = m => m.replace(/^(\d{4})-(\d{2})-(\d{2}) (\d{2}:\d{2}).*$/, '$3/$2/$1 $4');
    const sinal = n => (n > 0 ? '+' : '') + n;
    function baixar(nome, conteudo, tipo) {
      const url = URL.createObjectURL(new Blob([conteudo], { type: tipo }));
      const a = el('a', null, null, document.body);
      a.href = url; a.download = nome; a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
    }

    // ---------- armazenamento local (IndexedDB) ----------
    let banco;
    const abrirBanco = () => new Promise((ok, erro) => {
      const p = indexedDB.open('historicoConclusos', 1);
      p.onupgradeneeded = () => p.result.createObjectStore('leituras', { keyPath: 'id' });
      p.onsuccess = () => ok(p.result);
      p.onerror = () => erro(p.error);
    });
    const operar = (modo, acao) => new Promise((ok, erro) => {
      const t = banco.transaction('leituras', modo);
      const r = acao(t.objectStore('leituras'));
      t.oncomplete = () => ok(r && r.result);
      t.onerror = t.onabort = () => erro(t.error);
    });

    // ---------- importação ----------
    function lerCsv(texto) {
      const linhas = [];
      let linha = [], campo = '', aspas = false;
      const s = texto.replace(/^﻿/, '');
      for (let i = 0; i < s.length; i++) {
        const c = s[i];
        if (aspas) {
          if (c !== '"') campo += c;
          else if (s[i + 1] === '"') { campo += '"'; i++; }
          else aspas = false;
        } else if (c === '"') aspas = true;
        else if (c === ';') { linha.push(campo); campo = ''; }
        else if (c === '\n') { linha.push(campo.replace(/\r$/, '')); linhas.push(linha); linha = []; campo = ''; }
        else campo += c;
      }
      if (campo || linha.length) { linha.push(campo); linhas.push(linha); }
      return linhas;
    }

    const COLUNAS_CSV = {
      momento: 'Data da leitura', competencia: 'Competência', id: 'ID da conclusão', recurso: 'Recurso', sigla: 'Sigla / obs.',
      distribuicao: 'Distribuição', recebimento: 'Recebimento', dias: 'Dias na leitura', juntadas: 'Juntadas', urgente: 'Urgente',
      tipoConclusao: 'Tipo da conclusão', tipo: 'Tipo do recurso', agrupador: 'Agrupador', localizador: 'Localizador',
      preAnalise: 'Pré-análise', situacao: 'Situação no Projudi', total: 'Total informado pelo sistema', lido: 'Total lido'
    };

    function leiturasDoCsv(texto) {
      const [cabecalho, ...linhas] = lerCsv(texto);
      const posicao = {};
      for (const [chave, titulo] of Object.entries(COLUNAS_CSV)) {
        posicao[chave] = (cabecalho || []).indexOf(titulo);
        if (posicao[chave] < 0) throw new Error('não é um arquivo de histórico (falta a coluna "' + titulo + '")');
      }
      const leituras = new Map();
      for (const valores of linhas) {
        if (valores.length < cabecalho.length) continue;
        const r = {};
        for (const chave in posicao) r[chave] = valores[posicao[chave]].replace(/^'(?=[=+\-@])/, '');
        if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(r.momento)) {
          throw new Error('data da leitura em formato inesperado (o arquivo foi salvo de novo pelo Excel?)');
        }
        const id = r.competencia + '|' + r.momento;
        if (!leituras.has(id)) {
          leituras.set(id, { id, competencia: r.competencia, momento: r.momento, total: Number(r.total), linhas: [] });
        }
        delete r.competencia; delete r.momento; delete r.total; delete r.lido;
        leituras.get(id).linhas.push(r);
      }
      return [...leituras.values()];
    }

    function validarCopia(texto) {
      const copia = JSON.parse(texto);
      if (copia.tipo !== 'historico-conclusos' || !Array.isArray(copia.leituras)) throw new Error('não é uma cópia de segurança');
      return copia.leituras;
    }

    async function importar(arquivos) {
      const mensagens = [];
      for (const arquivo of arquivos) {
        try {
          const texto = await arquivo.text();
          const novas = /\.json$/i.test(arquivo.name) ? validarCopia(texto) : leiturasDoCsv(texto);
          if (!novas.length) throw new Error('arquivo sem registros');
          const existentes = new Set(leituras.map(l => l.id));
          const repetidas = novas.filter(l => existentes.has(l.id)).length;
          await operar('readwrite', loja => { novas.forEach(l => loja.put(l)); });
          await carregar();
          mensagens.push(arquivo.name + ': ' + (novas.length - repetidas) + ' leitura(s) nova(s)' +
            (repetidas ? ', ' + repetidas + ' já existente(s), atualizada(s)' : ''));
        } catch (e) {
          mensagens.push(arquivo.name + ': NÃO importado, ' + (e && e.message || e));
        }
      }
      desenhar();
      alert(mensagens.join('\n'));
    }

    // ---------- dados ----------
    let leituras = [];
    async function carregar() {
      leituras = await operar('readonly', loja => loja.getAll());
      leituras.sort((a, b) => compara(a.competencia, b.competencia) || a.momento.localeCompare(b.momento));
    }
    const competencias = () => [...new Set(leituras.map(l => l.competencia))];
    const daCompetencia = c => leituras.filter(l => l.competencia === c);
    const completa = l => l.linhas.length === l.total;

    // ---------- números ----------
    // "Pré-análise realizada" = pré-análise concluída.
    const comPre = linhas => linhas.filter(r => r.preAnalise === 'Concluída').length;
    const doTipo = (leitura, tipo) => tipo == null ? leitura.linhas : leitura.linhas.filter(r => (r.tipo || VAZIO) === tipo);
    const porcento = (n, total) => total ? (100 * n / total).toLocaleString('pt-BR', { maximumFractionDigits: 1 }) + '%' : '–';
    // Tipos presentes em qualquer leitura da série, do maior para o menor na leitura mais recente.
    function tiposDaSerie(serie) {
      const ultima = serie[serie.length - 1];
      return [...new Set(serie.flatMap(l => l.linhas.map(r => r.tipo || VAZIO)))]
        .sort((a, b) => doTipo(ultima, b).length - doTipo(ultima, a).length || compara(a, b));
    }

    // ---------- gráfico: conclusos x com pré-análise realizada ----------
    const CORES = ['#2a78d6', '#eb6834'];
    const NOMES_SERIES = ['Conclusos', 'Com pré-análise realizada'];
    function legenda(pai) {
      const l = el('div', 'legendaH', null, pai);
      NOMES_SERIES.forEach((nome, i) => {
        const item = el('span', null, null, l);
        el('i', null, null, item).style.background = CORES[i];
        item.append(nome);
      });
    }
    function grafico(pai, serie, tipo, largura) {
      const NS = 'http://www.w3.org/2000/svg';
      const svg = document.createElementNS(NS, 'svg');
      const L = largura, A = largura > 500 ? 240 : 160, ME = 48, MD = 40, MT = 18, MB = 26;
      svg.setAttribute('viewBox', '0 0 ' + L + ' ' + A);
      svg.setAttribute('role', 'img');
      svg.setAttribute('aria-label', 'Conclusos e pré-análises realizadas: ' + (tipo == null ? 'total' : tipo));
      pai.appendChild(svg);
      const s = (tag, atributos, texto) => {
        const e = document.createElementNS(NS, tag);
        for (const k in atributos) e.setAttribute(k, atributos[k]);
        if (texto != null) e.textContent = texto;
        svg.appendChild(e);
        return e;
      };
      const valores = [serie.map(l => doTipo(l, tipo).length), serie.map(l => comPre(doTipo(l, tipo)))];
      const tempos = serie.map(l => new Date(l.momento.replace(' ', 'T')).getTime());
      const maximo = Math.max(1, ...valores[0]);
      const x = i => serie.length === 1 ? (ME + L - MD) / 2
        : ME + (L - ME - MD) * (tempos[i] - tempos[0]) / (tempos[tempos.length - 1] - tempos[0] || 1);
      const y = v => MT + (A - MT - MB) * (1 - v / maximo);
      [0, maximo].forEach(v => {
        s('line', { x1: ME, x2: L - MD, y1: y(v), y2: y(v), stroke: '#e2e5ea' });
        s('text', { x: ME - 6, y: y(v) + 4, 'text-anchor': 'end' }, v);
      });
      valores.forEach((lista, n) => {
        s('polyline', { points: lista.map((v, i) => x(i) + ',' + y(v)).join(' '), fill: 'none', stroke: CORES[n], 'stroke-width': 2 });
        lista.forEach((v, i) => {
          const ponto = s('circle', { cx: x(i), cy: y(v), r: 4, fill: completa(serie[i]) ? CORES[n] : '#fff', stroke: CORES[n], 'stroke-width': 2 });
          const dica = document.createElementNS(NS, 'title');
          dica.textContent = dataHora(serie[i].momento) + ' · ' + NOMES_SERIES[n] + ': ' + v + (completa(serie[i]) ? '' : ' (leitura incompleta)');
          ponto.appendChild(dica);
        });
        s('text', { x: x(serie.length - 1) + 8, y: y(lista[lista.length - 1]) + 4 }, lista[lista.length - 1]);
      });
      const dia = m => dataHora(m).slice(0, 10);
      s('text', { x: ME, y: A - 6 }, dia(serie[0].momento));
      if (serie.length > 1) s('text', { x: L - MD, y: A - 6, 'text-anchor': 'end' }, dia(serie[serie.length - 1].momento));
    }

    // Linhas = total e tipos de recurso; colunas = leituras e variação no período.
    function tabelaPorTipo(pai, serie, titulo, valor, detalhe) {
      el('h3', null, titulo, pai);
      const t = el('table', null, null, el('div', 'rolagem', null, pai));
      const cab = el('tr', null, null, el('thead', null, null, t));
      el('th', null, 'Tipo do recurso', cab);
      serie.forEach(l => el('th', 'n', dataHora(l.momento) + (completa(l) ? '' : ' ⚠ incompleta'), cab));
      if (serie.length > 1) el('th', 'n', 'Variação no período', cab);
      const corpo = el('tbody', null, null, t);
      [null, ...tiposDaSerie(serie)].forEach(tipo => {
        const tr = el('tr', tipo == null ? 'total' : null, null, corpo);
        el('td', null, tipo == null ? 'Total' : tipo, tr);
        serie.forEach(l => {
          const linhas = doTipo(l, tipo);
          el('td', 'n', valor(linhas) + (detalhe ? ' (' + detalhe(linhas) + ')' : ''), tr);
        });
        if (serie.length > 1) el('td', 'n', sinal(valor(doTipo(serie[serie.length - 1], tipo)) - valor(doTipo(serie[0], tipo))), tr);
      });
    }
    function tabelas(pai, serie) {
      tabelaPorTipo(pai, serie, 'Número de conclusos', linhas => linhas.length);
      tabelaPorTipo(pai, serie, 'Conclusos com pré-análise realizada (percentual sobre os conclusos)', comPre,
        linhas => porcento(comPre(linhas), linhas.length));
    }

    function indicadores(pai, serie) {
      const primeira = serie[0], ultima = serie[serie.length - 1];
      const grade = el('div', 'indicadores', null, pai);
      const cartao = (rotulo, valor, detalhe) => {
        const c = el('div', 'cartao', null, grade);
        el('small', null, rotulo, c);
        el('b', null, valor, c);
        el('small', null, detalhe, c);
      };
      const antes = valor => serie.length > 1 ? 'antes ' + valor(primeira) + ' (' + sinal(valor(ultima) - valor(primeira)) + ')' : 'uma leitura';
      cartao('Conclusos', ultima.linhas.length, antes(l => l.linhas.length));
      cartao('Com pré-análise realizada', comPre(ultima.linhas), antes(l => comPre(l.linhas)));
      cartao('Percentual com pré-análise realizada', porcento(comPre(ultima.linhas), ultima.linhas.length),
        serie.length > 1 ? 'antes ' + porcento(comPre(primeira.linhas), primeira.linhas.length) : 'uma leitura');
    }

    // ---------- telas ----------
    const estado = { aba: 'numeros', competencia: '', de: '', ate: '' };
    const ABAS = { numeros: 'Números', arquivos: 'Arquivos e cópia de segurança' };

    function seletor(pai, rotulo, opcoes, atual, mudar) {
      const s = el('select', null, null, el('label', null, rotulo, pai));
      s.setAttribute('aria-label', rotulo);
      opcoes.forEach(([v, texto]) => { el('option', null, texto, s).value = v; });
      s.value = atual;
      s.addEventListener('change', () => { mudar(s.value); desenhar(); });
      return s;
    }

    function areaImportar(pai) {
      const area = el('div', 'cartao soltar', null, pai);
      el('p', null, 'Arraste para cá a cópia de segurança (.json) ou arquivos CSV de versões anteriores', area);
      el('button', 'acao principal', 'Escolher arquivos', area)
        .addEventListener('click', () => partes.arquivos.click());
      area.addEventListener('dragover', e => { e.preventDefault(); area.classList.add('sobre'); });
      area.addEventListener('dragleave', () => area.classList.remove('sobre'));
      area.addEventListener('drop', e => { e.preventDefault(); importar([...e.dataTransfer.files]); });
    }

    function telaArquivos(pai) {
      areaImportar(pai);
      const barra = el('div', 'barra', null, pai);
      const copiar = el('button', 'acao', 'Baixar cópia de segurança', barra);
      copiar.disabled = !leituras.length;
      copiar.addEventListener('click', () => baixar(
        'historico-conclusos-copia-' + new Date().toLocaleDateString('sv-SE') + '.json',
        JSON.stringify({ tipo: 'historico-conclusos', leituras }), 'application/json'));
      const apagar = el('button', 'acao', 'Apagar todo o histórico', barra);
      apagar.disabled = !leituras.length;
      apagar.addEventListener('click', async () => {
        if (!confirm('Apagar TODO o histórico guardado neste navegador para o Projudi?')) return;
        await operar('readwrite', loja => { loja.clear(); });
        await carregar(); desenhar();
      });
      el('span', 'suave', 'Para restaurar, escolha o arquivo .json em "Escolher arquivos".', barra);

      const t = el('table', null, null, el('div', 'rolagem', null, pai));
      const cab = el('tr', null, null, el('thead', null, null, t));
      ['Competência', 'Leitura', 'Registros', 'Situação', ''].forEach(h => el('th', null, h, cab));
      const corpo = el('tbody', null, null, t);
      leituras.forEach(l => {
        const tr = el('tr', null, null, corpo);
        el('td', null, l.competencia, tr);
        el('td', null, dataHora(l.momento), tr);
        el('td', 'n', l.linhas.length, tr);
        el('td', completa(l) ? null : 'alerta', completa(l) ? 'Completa' : '⚠ Incompleta (' + l.total + ' no sistema)', tr);
        el('button', 'acao', 'Excluir', el('td', null, null, tr)).addEventListener('click', async () => {
          if (!confirm('Excluir a leitura de ' + dataHora(l.momento) + '?')) return;
          await operar('readwrite', loja => { loja.delete(l.id); });
          await carregar(); desenhar();
        });
      });
    }


    function periodo() {
      const todas = daCompetencia(estado.competencia);
      if (!todas.some(l => l.id === estado.de)) estado.de = todas[0].id;
      if (!todas.some(l => l.id === estado.ate)) estado.ate = todas[todas.length - 1].id;
      let de = todas.findIndex(l => l.id === estado.de), ate = todas.findIndex(l => l.id === estado.ate);
      if (de > ate) [de, ate] = [ate, de];
      return { todas, serie: todas.slice(de, ate + 1) };
    }

    // ---------- modelos A (linha do tempo) e B (quadro por período) ----------
    let modeloHist = 'A';
    try { if (localStorage.getItem('conclusosModeloHist') === 'B') modeloHist = 'B'; } catch (e) { /* vale o padrão */ }
    const diaMes = m => dataHora(m).slice(0, 5);

    function trocaModelo(pai) {
      const caixa = el('div', 'modelosH', null, pai);
      [['A', 'linha do tempo'], ['B', 'quadro por período']].forEach(([id, nome]) => {
        const b = el('button', null, 'Modelo ' + id + ': ' + nome, caixa);
        b.type = 'button';
        b.setAttribute('aria-pressed', id === modeloHist);
        b.addEventListener('click', () => {
          modeloHist = id;
          try { localStorage.setItem('conclusosModeloHist', id); } catch (e) { /* ignora */ }
          desenhar();
        });
      });
    }

    function linhaDoTempo(pai, serie) {
      const ultima = serie[serie.length - 1], antes = serie[serie.length - 2];
      const n = ultima.linhas.length;
      let frase = n + ' conclusos em ' + diaMes(ultima.momento);
      if (antes) {
        const a = antes.linhas.length;
        frase = (n < a ? 'Caiu de ' + a + ' para ' + n : n > a ? 'Subiu de ' + a + ' para ' + n : 'Manteve-se em ' + n) +
          ' conclusos entre ' + diaMes(antes.momento) + ' e ' + diaMes(ultima.momento);
      }
      el('h2', 'mancheteH', frase, pai);
      indicadores(pai, serie);
      const geral = el('div', 'cartao', null, pai);
      el('h2', null, 'Total', geral);
      legenda(geral);
      grafico(geral, serie, null, 900);
      el('h2', null, 'Por tipo de recurso', pai);
      const minis = el('div', 'minis', null, pai);
      tiposDaSerie(serie).forEach(tipo => {
        const cartao = el('div', 'cartao', null, minis);
        el('h2', null, tipo, cartao);
        const atual = doTipo(ultima, tipo).length;
        const numeros = el('div', null, null, cartao);
        el('b', 'grandeH', atual, numeros);
        if (antes) el('span', null, ' ' + sinal(atual - doTipo(antes, tipo).length) + ' desde ' + diaMes(antes.momento), numeros);
        grafico(cartao, serie, tipo, 380);
      });
      el('p', 'suave', 'Cada gráfico tem escala própria.', pai);
      const detalhes = el('details', null, null, pai);
      el('summary', null, 'Ver os números em tabela', detalhes);
      tabelas(detalhes, serie);
    }

    function quadroPorPeriodo(pai, serie) {
      const t = el('table', 'quadro', null, el('div', 'rolagem', null, pai));
      const cab = el('tr', null, null, el('thead', null, null, t));
      el('th', null, 'Tipo do recurso', cab);
      serie.forEach(l => el('th', 'n', dataHora(l.momento).slice(0, 10) + (completa(l) ? '' : ' ⚠ incompleta'), cab));
      if (serie.length > 1) el('th', 'n', 'No período', cab);
      const corpo = el('tbody', null, null, t);
      [...tiposDaSerie(serie), null].forEach(tipo => {   // o total fica por último
        const tr = el('tr', tipo == null ? 'total' : null, null, corpo);
        el('th', null, tipo == null ? 'Total' : tipo, tr);
        serie.forEach(l => {
          const linhas = doTipo(l, tipo);
          const td = el('td', 'n', null, tr);
          el('b', null, linhas.length, td);
          el('span', null, comPre(linhas) + ' prontas (' + porcento(comPre(linhas), linhas.length) + ')', td);
        });
        if (serie.length > 1) {
          el('b', null, sinal(doTipo(serie[serie.length - 1], tipo).length - doTipo(serie[0], tipo).length), el('td', 'n', null, tr));
        }
      });
      el('p', 'suave', '"Prontas" são as conclusões com pré-análise concluída. O percentual é sobre os conclusos da mesma data.', pai);
    }

    function telaNumeros(pai) {
      const { todas, serie } = periodo();
      trocaModelo(pai);
      const barra = el('div', 'barra', null, pai);
      seletor(barra, 'Competência', competencias().map(c => [c, c]), estado.competencia,
        v => { estado.competencia = v; estado.de = estado.ate = ''; });
      const opcoes = todas.map(l => [l.id, dataHora(l.momento)]);
      seletor(barra, 'De', opcoes, estado.de, v => { estado.de = v; });
      seletor(barra, 'Até', opcoes, estado.ate, v => { estado.ate = v; });
      el('button', 'acao principal', 'Baixar relatório', barra).addEventListener('click', () => {
        baixar('relatorio-conclusos-' + serie[serie.length - 1].momento.slice(0, 10) + '.html', relatorio(serie), 'text/html');
      });
      if (serie.some(l => !completa(l))) el('p', 'alerta', '⚠ Há leitura incompleta no período: os números podem estar a menor.', pai);

      if (modeloHist === 'A') linhaDoTempo(pai, serie); else quadroPorPeriodo(pai, serie);
    }

    // ---------- relatório demonstrativo ----------
    function relatorio(serie) {
      const doc = document.implementation.createHTMLDocument('Demonstrativo de conclusos');
      const meta = doc.createElement('meta');
      meta.setAttribute('charset', 'utf-8');
      doc.head.prepend(meta);
      el('style', null, document.querySelector('style').textContent +
        'body{background:#fff;max-width:1100px;margin:0 auto}.rolagem{max-height:none;overflow:visible}' +
        '@media print{body{padding:0;font-size:11px}thead{display:table-header-group}tr,.cartao{break-inside:avoid}' +
        '*{-webkit-print-color-adjust:exact;print-color-adjust:exact}}', doc.head);
      const corpo = doc.body;
      el('h1', null, 'Demonstrativo de conclusos', corpo);
      el('p', null, serie[0].competencia, corpo);
      el('p', 'suave', 'Período: ' + dataHora(serie[0].momento) + ' a ' + dataHora(serie[serie.length - 1].momento) +
        '. Gerado em ' + new Date().toLocaleString('pt-BR') + '.', corpo);
      if (serie.some(l => !completa(l))) el('p', 'alerta', '⚠ Há leitura incompleta no período.', corpo);
      indicadores(corpo, serie);
      tabelas(corpo, serie);
      el('p', 'suave', '"Pré-análise realizada" corresponde à pré-análise concluída. A comparação pressupõe leituras ' +
        'feitas com os mesmos filtros. Para gerar PDF, use Ctrl+P e "Salvar como PDF".', corpo);
      return '<!doctype html>\n' + doc.documentElement.outerHTML;
    }

    function desenhar() {
      const lista = competencias();
      if (!lista.includes(estado.competencia)) { estado.competencia = lista[0] || ''; estado.de = estado.ate = ''; }
      partes.situacao.textContent = leituras.length
        ? leituras.length + ' leitura(s) guardada(s) neste navegador, de ' + lista.length + ' competência(s).'
        : 'Nenhuma leitura guardada ainda.';
      const nav = partes.abas;
      nav.textContent = '';
      Object.entries(ABAS).forEach(([id, rotulo]) => {
        const botao = el('button', null, rotulo, nav);
        botao.setAttribute('aria-selected', id === estado.aba);
        botao.addEventListener('click', () => { estado.aba = id; desenhar(); });
      });
      const conteudo = partes.conteudo;
      conteudo.textContent = '';
      if (!leituras.length || estado.aba === 'arquivos') telaArquivos(conteudo);
      else telaNumeros(conteudo);
    }

    partes.arquivos.addEventListener('change', e => {
      importar([...e.target.files]);
      e.target.value = '';
    });
    // Evita que um arquivo solto fora da área abra no lugar da página.
    ['dragover', 'drop'].forEach(ev => window.addEventListener(ev, e => e.preventDefault()));

    // ---------- extração atual ----------
    const leiturasAtuais = () => Object.entries(dadosAtuais).map(([competencia, d]) => {
      const dia = d.momento.slice(0, 10).split('-');
      return {
        id: competencia + '|' + d.momento, competencia, momento: d.momento, total: d.total,
        linhas: d.linhas.map(l => {
          const m = l.recebimento.match(/(\d{2})\/(\d{2})\/(\d{4})/);
          const dias = m ? (Date.UTC(dia[0], dia[1] - 1, dia[2]) - Date.UTC(m[3], m[2] - 1, m[1])) / 86400000 : '';
          return { ...l, dias: String(dias) };
        })
      };
    });

    async function adicionarAtual() {
      const novas = leiturasAtuais();
      if (!novas.length) { alert('Não há extração para adicionar. Use "Acumular conclusos" no Projudi.'); return; }
      const incompletas = novas.filter(l => !completa(l)).map(l => l.competencia);
      if (incompletas.length && !confirm('Há leitura incompleta em:\n' + incompletas.join('\n') + '\n\nAdicionar assim mesmo?')) return;
      await pronto;
      if (!banco) { alert('Armazenamento indisponível neste navegador.'); return; }
      try {
        const existentes = new Set(leituras.map(l => l.id));
        const repetidas = novas.filter(l => existentes.has(l.id)).length;
        await operar('readwrite', loja => { novas.forEach(l => loja.put(l)); });
        await carregar();
        estado.competencia = novas[0].competencia;
        estado.de = estado.ate = '';
        estado.aba = 'numeros';
        desenhar();
        alert((novas.length - repetidas) + ' leitura(s) adicionada(s) ao histórico' +
          (repetidas ? '; ' + repetidas + ' já estava(m) lá.' : '.'));
      } catch (e) {
        alert('Não foi possível gravar no histórico: ' + (e && e.message || e));
      }
    }

    const pronto = (async () => {
      try {
        banco = await abrirBanco();
        await carregar();
        desenhar();
      } catch (e) {
        partes.situacao.textContent = 'Não foi possível usar o armazenamento do navegador (janela anônima?). ' + (e && e.message || e);
      }
    })();
    return { adicionarAtual };
  }

  // Tema claro.
  const ESTILO = `
    :root{color-scheme:light}
    *{box-sizing:border-box}body{margin:0;padding:20px 24px;background:#f6f7f9;color:#14161a;font:13px system-ui,sans-serif}
    h1{margin:0 0 6px;font-size:22px}h2{margin:0 0 10px;font-size:14px}
    .fonte,.suave,small{color:#5d636e}.fonte{line-height:1.6}.alerta{color:#b3261e;font-weight:700}
    button,input,select{font:inherit;color:inherit}button{cursor:pointer}button:disabled{opacity:.4;cursor:default}
    input,select,.acao{background:#fff;border:1px solid #d5d9e0;border-radius:6px;padding:5px 8px}
    .barra{display:flex;flex-wrap:wrap;gap:10px;align-items:flex-end;margin:14px 0}
    .barra label{display:flex;flex-direction:column;gap:3px;color:#5d636e;font-size:11px}
    .barra label select{width:170px;color:#14161a;font-size:13px}
    nav{display:flex;gap:4px;border-bottom:1px solid #d5d9e0;margin-top:14px}
    nav button{background:none;border:0;border-bottom:3px solid transparent;padding:8px 14px}
    nav button[aria-selected=true]{border-bottom-color:#2a78d6;font-weight:700}
    .cartao{background:#fff;border:1px solid #e2e5ea;border-radius:10px;padding:14px 16px;min-width:0}
    .indicadores{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:12px;margin-bottom:12px}
    .indicadores small{display:block}.indicadores b{font-size:30px;font-weight:600}
    .graficos{display:grid;grid-template-columns:repeat(auto-fit,minmax(380px,1fr));gap:12px;align-items:start}
    .linha{display:grid;grid-template-columns:46% 1fr 44px 48px;gap:8px;align-items:center;width:100%;background:none;border:0;border-radius:4px;padding:4px 2px;text-align:left}
    .linha:hover,.linha.sel{background:#eef2f8}.linha.sel .nome{font-weight:700}.linha.apagada i{opacity:.35}
    .nome{overflow:hidden;white-space:nowrap;text-overflow:ellipsis}.trilho{display:block;height:12px}
    .trilho i{display:block;height:100%;min-width:2px;background:#2a78d6;border-radius:0 4px 4px 0}
    .n{text-align:right;font-variant-numeric:tabular-nums}
    .mais{background:none;border:0;padding:6px 0 0;color:#1f63b5;text-align:left}td .mais{padding:0}
    table{border-collapse:collapse;width:100%}th,td{border-bottom:1px solid #e2e5ea;padding:6px 8px;text-align:left;vertical-align:top}
    th button{background:none;border:0;padding:0;font-weight:600;text-align:left}th.n{text-align:right}
    thead{position:sticky;top:0;background:#eef0f4}
    .filtros input,.filtros select{width:100%;min-width:80px;max-width:220px;font-weight:400;padding:3px 5px}
    .rolagem{overflow:auto;max-height:72vh;padding:0}tbody tr:nth-child(even){background:#fafbfc}tbody tr:hover{background:#eef2f8}
    .proc{white-space:nowrap}
    .geral{background:#fff;border:1px solid #e2e5ea;border-radius:10px;padding:10px 14px}.geral .barra label select{width:auto;max-width:520px}
    .multi summary{background:#fff;border:1px solid #d5d9e0;border-radius:6px;padding:3px 6px;font-weight:400;cursor:pointer;min-width:120px;max-width:220px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
    .opcoes{position:fixed;z-index:20;width:320px;overflow:auto;background:#fff;border:1px solid #c4cad4;border-radius:8px;box-shadow:0 8px 24px rgba(0,0,0,.18);padding:8px;font-weight:400;text-align:left}
    .opcoes label{display:flex;gap:6px;align-items:flex-start;padding:3px 0;cursor:pointer}.filtros .opcoes input{max-width:none}
    .filtros .opcoes input[type=checkbox]{width:auto;min-width:0}.opcoes .mais{display:block;padding:6px 0}
    tbody tr.juntada{background:#ffe8a3}tbody tr.juntada:hover{background:#ffdc70}
    h3{margin:0 0 10px;font-size:13px}h2.secao{margin:20px 0 10px;font-size:15px}
    .maisFiltros summary{list-style:none;cursor:pointer}.maisFiltros[open]{flex-basis:100%;order:9}.maisFiltros .barra{margin:10px 0 0}
    .empilhada{display:flex;gap:2px;height:34px;margin:6px 0 12px}.empilhada button{border:0;border-radius:4px;padding:0;min-width:4px;flex-basis:0}
    .legenda{display:flex;flex-direction:column;gap:2px}.legenda button{display:flex;gap:8px;align-items:center;background:none;border:0;padding:4px 2px;text-align:left}
    .legenda i{width:12px;height:12px;border-radius:3px}.legenda .sel{font-weight:700;background:#eef2f8}
    .cor0{background:#b7d3f2}.cor1{background:#5b9be0}.cor2{background:#174f8f}.cor3{background:#b9bec7}
    .empilhada .apagada,.legenda .apagada i{opacity:.35}
    .principal{background:#1f63b5;border-color:#1f63b5;color:#fff}
    .soltar{border:2px dashed #a9b4c4;text-align:center;padding:22px;margin-bottom:12px}.soltar.sobre{background:#eaf1fb;border-color:#2a78d6}
    .legendaH{display:flex;gap:18px;margin-bottom:6px}.legendaH i{display:inline-block;width:12px;height:12px;border-radius:3px;margin-right:6px;vertical-align:-1px}
    tr.total td{font-weight:700}svg{width:100%;height:auto;display:block}svg text{font-size:11px;fill:#5d636e}
    .minis{display:grid;grid-template-columns:repeat(auto-fit,minmax(340px,1fr));gap:12px;margin-bottom:12px}
    section>nav{margin-bottom:12px}section .indicadores+.cartao,section>div>.cartao{margin-bottom:12px}
    tbody tr.urgente td,tbody tr.urgente td button{color:#c00000}
    .recorte{background:#eaf1fb;border:1px solid #b7d3f2;border-radius:8px;padding:8px 12px;margin:8px 0}.recorte button{margin-left:8px}
    .resumoTopo{display:grid;grid-template-columns:2fr 1fr 1fr;gap:12px;margin-bottom:12px}
    .destaque b{display:block;font-size:48px;line-height:1.1}.destaque p{margin:6px 0 0;font-size:14px}
    .atencao{display:flex;flex-direction:column;align-items:flex-start;gap:4px;text-align:left}.atencao b{font-size:34px}
    .atencao:hover:enabled,.faixa:hover{border-color:#2a78d6}.ver{margin-top:auto;color:#1f63b5;font-weight:600}
    .faixas{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:10px}
    .faixa{display:flex;flex-direction:column;align-items:flex-start;gap:3px;background:#fff;border:1px solid #d5d9e0;border-radius:8px;padding:10px 12px;text-align:left}
    .faixa b{font-size:28px}.faixa.sel{background:#eaf1fb;border:2px solid #174f8f}.faixa.apagada{opacity:.55}
    .medidor{display:block;width:100%;height:6px;background:#e9ecf1;border-radius:3px}.medidor i{display:block;height:100%;background:#2a78d6;border-radius:3px}
    main>.cartao{margin-bottom:12px}
    @media (max-width:800px){.resumoTopo{grid-template-columns:1fr}}
    .dica{display:none;position:fixed;pointer-events:none;background:#14161a;color:#fff;padding:6px 9px;border-radius:6px;max-width:360px;z-index:9}
    @media (max-width:520px){.graficos{grid-template-columns:1fr}}
    .modelos{display:inline-flex;margin:14px 0 0;border:1px solid #173f7a;border-radius:6px;overflow:hidden}
    .modelos button{border:0;background:#fff;padding:7px 14px}.modelos button[aria-pressed=true]{background:#173f7a;color:#fff}
    section>.modelos{margin-bottom:8px}
    .manchete{font-size:30px;margin:12px 0 16px}
    .regua{display:flex;flex-wrap:wrap;gap:3px;margin-bottom:12px}
    .regua .faixa{flex-basis:0;min-width:130px;padding:0 0 8px;border:0;border-radius:0;background:none}
    .regua .faixa i{display:block;width:100%;height:56px;margin-bottom:6px}.regua .faixa b{font-size:34px}
    .regua .faixa.sel{border:0;background:#eaf1fb;box-shadow:0 0 0 2px #173f7a}
    .idade0{background:#bcd0ee}.idade1{background:#85a9df}.idade2{background:#4b7cc4}.idade3{background:#173f7a}.idade4{background:#b9bec7}
    .atalhos{display:flex;flex-wrap:wrap;gap:40px;align-items:center;border-block:1px solid #d9dee6;padding:14px 0;margin-bottom:14px;font-size:16px}
    .atalho{background:none;border:0;padding:0;color:#1d4f91}.atalho b{margin-right:6px;font-size:22px}.atalho.urg{color:#b00000}
    .mapaTopo{display:grid;grid-template-columns:minmax(0,1fr) 230px;gap:16px;margin:12px 0}
    .lado{overflow-x:auto}.mapa th{vertical-align:middle}.mapa td{padding:0;border:2px solid #fff}.mapa tbody tr,.mapa tbody tr:hover{background:none}
    .mapa td button{width:100%;height:46px;border:0;font-size:18px;background:#fff}.mapa td button:disabled{opacity:1;color:#9aa1ac}
    .mapa .calor0{background:#f3f6f6}.mapa .calor1{background:#dfeeee}.mapa .calor2{background:#9cc9ca}.mapa .calor3{background:#3a8a8f;color:#000}
    .mapa .calor4{background:#0d4f56;color:#fff}.mapa .soma{font-weight:700}
    .numeros{display:flex;flex-direction:column;gap:14px}
    .numero{display:block;background:none;border:0;border-top:2px solid #0d4f56;padding:6px 0 0;text-align:left}.numero b{display:block;font-size:32px}
    .numero.urg b{color:#b00000}
    .modeloB .empilhada button,.modeloB .legenda i{filter:hue-rotate(-28deg)}
    .campos{margin:8px 0}.campo{display:flex;flex-direction:column;gap:3px;font-size:11px;color:#5d636e}
    .campo>input,.campo>select{width:150px;font-size:13px;color:#14161a}.campo .multi summary{min-width:150px;font-size:13px;color:#14161a}
    .campo .opcoes{font-size:13px;color:#14161a}
    .bloco{background:#fff;padding:14px 16px;margin-bottom:16px;border:1px solid #e2e5ea;border-radius:8px}
    .blocoTitulo{display:flex;flex-wrap:wrap;gap:14px;align-items:baseline;border-bottom:3px solid #0d4f56;padding-bottom:6px}
    .blocoTitulo h2{margin:0;font-size:18px}.blocoTitulo{cursor:pointer}
    .alternar{background:none;border:0;padding:0;font-weight:700;text-align:left}.bloco.fechado .lado{display:none}
    .soImpressao{display:none}
    @media (max-width:900px){.mapaTopo{grid-template-columns:1fr}}
    .modelosH{display:inline-flex;margin:4px 0 10px;border:1px solid #173f7a;border-radius:6px;overflow:hidden}
    .modelosH button{border:0;background:#fff;padding:7px 14px}.modelosH button[aria-pressed=true]{background:#173f7a;color:#fff}
    .mancheteH{font-size:26px;margin:10px 0 14px}.grandeH{font-size:28px}details>summary{cursor:pointer;padding:8px 0}
    .quadro th,.quadro td{padding:11px 12px}.quadro b{display:block;font-size:20px}.quadro td span{display:block;color:#4a555c;white-space:nowrap}
    .quadro th.n{text-align:right}.quadro tr.total th,.quadro tr.total td{background:#dfeeee}
    @media print{.modelosH{display:none}.rolagem{max-height:none;overflow:visible}.quadro tr{break-inside:avoid}}
    @page{size:A4 landscape;margin:10mm}
    @media print{
      *{-webkit-print-color-adjust:exact;print-color-adjust:exact}
      body{padding:0;background:#fff;font-size:10px}
      nav,.barra,.modelos,.maisFiltros,.dica,.recorte,.mais,.ver,.opcoes{display:none!important}
      td .mais{display:inline!important}.soImpressao{display:block}
      .rolagem{max-height:none;overflow:visible;border:0}.lado{overflow:visible}
      thead{position:static;display:table-header-group}tr,.cartao,.regua,.atalhos{break-inside:avoid}
      h2,h3{break-after:avoid}th,td{padding:3px 4px}.proc{white-space:normal}.blocoTitulo{break-after:avoid}.bloco{border:0;padding:0}
      .graficos{grid-template-columns:1fr 1fr}.mapaTopo{grid-template-columns:minmax(0,1fr) 180px}
    }`;

  function abrirRelatorio() {
    const dados = lerAcumulado();   // pode estar vazio: o histórico continua disponível
    const json = paraJson(dados).replace(/</g, '\\u003c');
    const html = '<!doctype html><html lang="pt-BR"><head><meta charset="utf-8">' +
      // impede que a aba do relatório faça qualquer conexão de rede
      '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'unsafe-inline\'; style-src \'unsafe-inline\'">' +
      '<meta name="viewport" content="width=device-width,initial-scale=1">' +
      '<title>Relatório de conclusos</title><style>' + ESTILO + '</style></head><body><script>(' +
      montarRelatorio.toString() + ')(' + json + ',' + montarHistorico.toString() + ');<\/script></body></html>';
    const url = URL.createObjectURL(new Blob([html], { type: 'text/html' }));
    const aba = window.open(url, '_blank');
    log(aba ? 'relatório aberto' : 'nova aba bloqueada pelo navegador');
    if (!aba) avisar('O Chrome bloqueou a nova aba. Libere pop-ups para o Projudi.');
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }

  // ================= EXTRAÇÃO AUTOMÁTICA DE TODAS AS COMPETÊNCIAS =================
  // Cada clique do Projudi recarrega a página (e este script junto). Por isso o andamento fica guardado no
  // navegador e, a cada tela nova, o script retoma de onde parou, clicando nos mesmos links que você clicaria.
  const CHAVE_PLANO = 'conclusosPlano';
  const CHAVE_DURACAO = 'conclusosDuracaoSegundos';   // duração da última extração completa
  const ASSESSORADO = /1º\s*Vice[\s-]*Presidente/i;
  const limpo = t => String(t).replace(/\s+/g, ' ').trim();
  const mmss = s => Math.floor(s / 60) + ':' + String(Math.floor(s % 60)).padStart(2, '0');

  const lerPlano = () => { try { return JSON.parse(sessionStorage.getItem(CHAVE_PLANO)); } catch (e) { return null; } };
  const gravarPlano = p => { p.ultimo = Date.now(); sessionStorage.setItem(CHAVE_PLANO, paraJson(p)); };
  const alterarPlano = f => { const p = lerPlano(); if (p) { f(p); gravarPlano(p); } return p; };

  // Documentos que este script consegue ler: o próprio e, se houver, os da janela condutora e seus quadros.
  function documentos() {
    const lista = [document];
    try {
      const raiz = raizProjudi();
      const add = w => { try { if (w.document && !lista.includes(w.document)) lista.push(w.document); } catch (e) { /* outra origem */ } };
      add(raiz);
      for (let i = 0; i < raiz.frames.length; i++) {
        add(raiz.frames[i]);
        try { for (let j = 0; j < raiz.frames[i].frames.length; j++) add(raiz.frames[i].frames[j]); } catch (e) { /* ignora */ }
      }
    } catch (e) { /* só o próprio documento */ }
    return lista;
  }
  const cabecalhoDe = (doc, titulo) => [...doc.querySelectorAll('th')].find(th => titulo.test(th.textContent));
  const TELA_ORGAOS = /ÓRGÃOS JULGADORES/i, TELA_ASSESSORIAS = /Assessorias d/i, TELA_MAGISTRADOS = /Magistrados assessorados/i;
  // Cartões de uma tela de escolha, sem os atalhos de sessão digital e "Limpar". O número chega depois do nome.
  const cartoes = (doc, titulo) => [...cabecalhoDe(doc, titulo).closest('table').querySelectorAll('td a')]
    .map(a => ({ a, nome: limpo(a.textContent).replace(/\s*\(\s*[\d.]*\s*\).*$/, '') }))
    .filter(c => c.nome && !/^(limpar|sess[ãa]o digital|recursos com)/i.test(c.nome));
  const acharLink = rotulo => {
    for (const d of documentos()) {
      const a = [...d.querySelectorAll('a')].find(x => rotulo.test(limpo(x.textContent)));
      if (a) return a;
    }
    return null;
  };
  const iconeMesa = doc => { const i = doc.querySelector('img[data-id="4"]'); return i && i.closest('a'); };

  // Em que tela ESTE documento está.
  function telaAtual() {
    if (document.readyState !== 'complete') return null;
    if (cabecalhoDe(document, TELA_ORGAOS)) return 'orgaos';
    if (cabecalhoDe(document, TELA_ASSESSORIAS)) return 'assessorias';
    if (cabecalhoDe(document, TELA_MAGISTRADOS)) return 'magistrados';
    if (form && /Conclusões para Analisar/i.test(document.body.textContent)) return 'lista';
    if (iconeMesa(document)) return 'mesa';
    return null;
  }

  // ---- aviso no meio da página ----
  function desenharAndamento() {
    const plano = lerPlano();
    if (!plano || !document.body || document.readyState === 'loading') return;
    let fundo = document.getElementById('conclusosAviso');
    if (!fundo) {
      const criar = (tag, estilo, pai) => {
        const e = document.createElement(tag);
        e.style.cssText = estilo;
        pai.appendChild(e);
        return e;
      };
      fundo = criar('div', 'position:fixed;left:0;top:0;right:0;bottom:0;z-index:2147483647;background:rgba(10,20,40,.55);' +
        'display:flex;align-items:center;justify-content:center;', document.body);
      fundo.id = 'conclusosAviso';
      const caixa = criar('div', 'background:#fff;color:#14161a;width:560px;max-width:92%;max-height:90%;overflow:auto;' +
        'border-top:8px solid #173f7a;border-radius:10px;padding:22px 28px;box-shadow:0 16px 48px rgba(0,0,0,.35);' +
        'font:14px/1.45 sans-serif;text-align:center;', fundo);
      criar('div', 'font-size:19px;font-weight:bold;', caixa);
      criar('div', 'margin:12px 0;padding:10px 12px;background:#fff3cd;border-radius:6px;font-weight:bold;', caixa);
      criar('div', 'font-size:32px;font-weight:bold;font-variant-numeric:tabular-nums;', caixa);
      criar('div', 'color:#4a515c;', caixa);
      criar('div', 'margin-top:12px;', caixa);
      criar('div', 'margin-top:10px;color:#4a515c;white-space:pre-line;', caixa);
      const botoes = criar('div', 'margin-top:16px;display:flex;gap:10px;justify-content:center;', caixa);
      for (let i = 0; i < 2; i++) {
        criar('button', 'padding:9px 18px;border-radius:6px;border:1px solid #173f7a;cursor:pointer;font:bold 13px sans-serif;',
          botoes).type = 'button';
      }
    }
    const [titulo, alerta, tempo, previsao, texto, feitas, botoes] = fundo.firstChild.children;
    const [relatorio, fechar] = botoes.children;
    const rodando = plano.ativo;
    const decorrido = ((plano.fim || Date.now()) - plano.inicio) / 1000;
    const escrever = (e, t) => { if (e.textContent !== t) e.textContent = t; };
    escrever(titulo, rodando ? 'Extraindo os conclusos' : plano.erro ? 'Extração interrompida'
      : plano.feitas.some(f => f.includes('INCOMPLETO')) ? 'Extração concluída com falta de registros' : 'Extração concluída');
    escrever(alerta, 'Durante a execução do script não mexa na página. Pode fazer outras atividades em outras abas ou ' +
      'fora do navegador.');
    alerta.style.display = rodando ? '' : 'none';
    escrever(tempo, mmss(decorrido));
    escrever(previsao, !rodando ? 'tempo total de execução'
      : !plano.previsto ? 'em execução. O tempo previsto aparece a partir da segunda extração completa.'
        : decorrido <= plano.previsto
          ? 'em execução, de cerca de ' + mmss(plano.previsto) + ' previstos (faltam ~' + mmss(plano.previsto - decorrido) + ')'
          : 'em execução. Já passou do previsto (' + mmss(plano.previsto) + ', pela última extração).');
    escrever(texto, plano.erro || plano.texto || '');
    escrever(feitas, plano.feitas.length ? 'Já lidas:\n' + plano.feitas.join('\n') : '');
    relatorio.style.display = rodando ? 'none' : '';
    escrever(relatorio, 'Abrir relatório');
    relatorio.style.background = '#173f7a';
    relatorio.style.color = '#fff';
    relatorio.onclick = () => abrirRelatorio();
    escrever(fechar, rodando ? 'Cancelar' : 'Fechar');
    fechar.onclick = () => {
      if (rodando) { alterarPlano(p => { p.ativo = false; p.erro = 'Extração cancelada.'; p.fim = Date.now(); }); return; }
      sessionStorage.removeItem(CHAVE_PLANO);
      fundo.remove();
      document.title = document.title.replace(/^Extração [^|]*\| /, '');
    };
    const rotuloAba = rodando ? '' : 'Extração ' + (plano.erro ? 'interrompida' : 'concluída') + ' | ';
    if (!rodando && !document.title.startsWith('Extração ')) document.title = rotuloAba + document.title;
  }

  const parar = erro => alterarPlano(p => { p.ativo = false; p.fim = Date.now(); if (erro) p.erro = erro; });

  // ---- o passo seguinte, conforme a tela em que estamos ----
  let agindo = false;
  async function passo() {
    let plano = lerPlano();
    if (!plano || !plano.ativo || agindo) return false;
    const tela = telaAtual();
    if (!tela) return false;
    const orgao = plano.orgaos[plano.p];
    const clicar = (elemento, o_que, depois) => {
      if (!elemento) throw new Error('Não encontrei o botão ou link para: ' + o_que + '.');
      if (++plano.passos > 300) throw new Error('Muitos passos sem concluir. A extração foi interrompida por segurança.');
      log('automático: ' + o_que);
      plano.texto = o_que;
      depois && depois(plano);
      gravarPlano(plano);
      agindo = true;
      setTimeout(() => { agindo = false; }, 8000);   // se o clique não trocou a tela, tenta de novo
      elemento.click();
      return true;
    };
    const irParaInicio = () => {
      const icone = iconeMesa(document);
      if (icone) return clicar(icone, 'retornar à seleção de assessorados');
      return clicar(acharLink(/^Início$/i), 'Início');
    };
    try {
      if (tela === 'magistrados') {
        const c = cartoes(document, TELA_MAGISTRADOS).find(x => ASSESSORADO.test(x.nome));
        return clicar(c && c.a, 'assessorado 1º Vice Presidente');
      }
      if (tela === 'orgaos') {
        if (plano.fase === 'fim') {
          const duracao = Math.round((Date.now() - plano.inicio) / 1000);
          try { localStorage.setItem(CHAVE_DURACAO, String(duracao)); } catch (e) { /* ignora */ }
          alterarPlano(p => { p.ativo = false; p.fim = Date.now(); p.texto = ''; });
          return true;
        }
        const c = cartoes(document, TELA_ORGAOS).find(x => x.nome === orgao);
        return clicar(c && c.a, orgao, p => { p.fase = 'apos'; });
      }
      if (tela === 'assessorias') {
        const nomes = cartoes(document, TELA_ASSESSORIAS).map(x => x.nome);
        plano.assessorias[orgao] = nomes;
        const c = cartoes(document, TELA_ASSESSORIAS).find(x => x.nome === nomes[plano.a]);
        return clicar(c && c.a, orgao + ' / ' + nomes[plano.a], p => { p.fase = 'ler'; p.assessorias = plano.assessorias; });
      }
      if (tela === 'mesa') {
        if (plano.fase === 'abrir' || plano.fase === 'fim') return irParaInicio();
        if (plano.fase === 'apos') plano.assessorias[orgao] = null;   // sem assessorias: abriu direto
        return clicar(acharLink(/^Para analisar$/i), 'Conclusões / Para analisar', p => { p.fase = 'lendo'; p.assessorias = plano.assessorias; });
      }
      if (tela === 'lista') {
        if (plano.fase !== 'lendo') return irParaInicio();
        agindo = true;
        const nomes = plano.assessorias[orgao];
        const assessoria = nomes ? nomes[plano.a] : '';
        const rotulo = assessoria ? orgao + ' / ' + assessoria : orgao;
        const cab = (document.body.innerText.replace(/\s+/g, ' ').match(/Atribuição:\s*(.+?)\s*Data:/) || [])[1];
        const igual = t => limpo(t).toLowerCase();
        if (cab && ![orgao, assessoria].every(n => !n || igual(cab).includes(igual(n)))) {
          throw new Error('A competência aberta não é a esperada (' + rotulo + ').');
        }
        const progresso = { set textContent(t) { alterarPlano(p => { p.texto = rotulo + ': ' + t; }); }, set disabled(v) { /* sem botão */ } };
        if (!lerPlano().ativo) throw new Error('Extração cancelada.');
        const r = await acumular(progresso, { nome: cab || rotulo });
        const novo = alterarPlano(p => {
          p.feitas.push(rotulo + ': ' + r.lidos + ' de ' + r.total + (r.lidos === r.total ? '' : ' (INCOMPLETO)'));
          const lista = p.assessorias[orgao];
          if (lista && p.a + 1 < lista.length) p.a++;
          else { p.a = 0; p.p++; }
          p.fase = p.p >= p.orgaos.length ? 'fim' : 'abrir';
          p.texto = 'Voltando à tela inicial...';
        });
        agindo = false;
        plano = novo;   // o clique de volta deve gravar o estado novo, não o antigo
        return novo.ativo ? irParaInicio() : true;
      }
    } catch (erro) {
      agindo = false;
      console.error('[Conclusos] extração automática interrompida:', erro);
      parar(erro.message);
    }
    return true;
  }

  // Chamada a cada tela: desenha o aviso e tenta o passo até conseguir (a tela pode estar carregando).
  function retomar() {
    const plano = lerPlano();
    if (!plano) return;
    desenharAndamento();
    setInterval(() => {
      const p = lerPlano();
      if (!p) return;
      desenharAndamento();
      if (p.ativo && !agindo) {
        passo();
        // Parado numa tela que o script não reconhece: avisa em vez de ficar esperando para sempre.
        if (Date.now() - p.ultimo > 120000) parar('A tela esperada não apareceu. O Projudi pode ter mudado ou a sessão expirou.');
      }
    }, 500);
  }

  function extrairTudo() {
    const orgaos = cartoes(document, TELA_ORGAOS).map(c => c.nome);
    if (!orgaos.length) throw new Error('Nenhum órgão julgador encontrado na tela.');
    let anterior = 0;
    try { anterior = Number(localStorage.getItem(CHAVE_DURACAO)) || 0; } catch (e) { /* sem previsão */ }
    sessionStorage.removeItem(CHAVE);   // o relatório conterá somente esta extração
    gravarPlano({ ativo: true, orgaos, p: 0, a: 0, fase: 'abrir', assessorias: {}, feitas: [], inicio: Date.now(),
      previsto: anterior, texto: 'Iniciando...', passos: 0, erro: '', fim: 0 });
    log('extração automática iniciada: ' + orgaos.length + ' órgão(s)');
    retomar();
  }

  retomar();
  if (!form && !telaInicial) return;   // telas intermediárias: só conduzem a extração

  const painel = document.createElement('div');
  painel.id = 'painelConclusos';
  painel.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:99999;display:flex;gap:6px;';
  const criar = (rotulo, acao) => {
    const b = document.createElement('button');
    b.type = 'button';                       // não envia o formulário
    b.textContent = rotulo;
    b.style.cssText = 'padding:10px 14px;background:#5a7352;color:#fff;border:0;border-radius:4px;font-weight:bold;cursor:pointer;';
    b.addEventListener('click', () => acao(b));
    painel.appendChild(b);
    return b;
  };
  const btnAcumular = form ? criar('Acumular conclusos', b => acumular(b)) : null;
  if (telaInicial) {
    criar('Extrair todas as competências', async () => {
      try {
        log('clique em "Extrair todas as competências"');
        if (Object.keys(lerAcumulado()).length &&
          !(await perguntar('Os dados já acumulados serão substituídos pela nova extração. (O histórico não é apagado.)'))) return;
        extrairTudo();
      } catch (erro) {
        console.error('[Conclusos] falha ao iniciar:', erro);
        await avisar('Não foi possível iniciar a extração: ' + (erro && erro.message || erro));
      }
    });
  }
  criar('Relatório', () => abrirRelatorio());
  criar('Limpar', async () => {
    if (await perguntar('Apagar o que foi acumulado? (O histórico não é apagado.)')) {
      sessionStorage.removeItem(CHAVE);
      log('dados acumulados apagados');
      atualizarPainel();
    }
  });
  function atualizarPainel() {
    if (!btnAcumular) return;
    const dados = lerAcumulado();
    let registros = 0;
    for (const d of Object.values(dados)) registros += d.linhas.length;
    const n = Object.keys(dados).length;
    btnAcumular.textContent = 'Acumular conclusos' + (n ? ' (' + n + ' comp., ' + registros + ')' : '');
    btnAcumular.title = Object.keys(dados).join('\n');
  }
  atualizarPainel();
  document.body.appendChild(painel);
  log('script 8.1 ativo nesta tela');
})();
