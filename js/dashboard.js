import { getAuth, onAuthStateChanged } from "https://www.gstatic.com/firebasejs/9.22.0/firebase-auth.js";
import { getFirestore, doc, getDoc, collection, query, where, getDocs, updateDoc, deleteDoc, addDoc, setDoc, serverTimestamp } from "https://www.gstatic.com/firebasejs/9.22.0/firebase-firestore.js";
import { getMessaging, getToken, onMessage } from "https://www.gstatic.com/firebasejs/9.22.0/firebase-messaging.js";
import { app } from "./firebase.js";
import { cadastrarColaborador } from "./auth.js";

const auth = getAuth(app);
const db = getFirestore(app);

let usuarioLogadoUid = null;
let ehAdmin = false;

// usuariosMap: uid -> nome (mantido por compatibilidade com o restante da UI)
let usuariosMap = {};
// perfisMap: uid -> { nome, email, cargo, jornadaSemanal:[7], valorHoraExtra, ativo }
let perfisMap = {};
// feriadosSet: conjunto de datas (formato "yyyy-mm-dd") tratadas como feriado (carga prevista = 0, então qualquer trabalho no dia vira hora extra)
let feriadosSet = new Set();
let feriadosLista = []; // [{id, data, descricao}]

let dadosRelatorioAtual = null; // dados usados para exportar PDF/CSV do último fechamento gerado
let minhasBatidasCache = []; // últimas batidas do colaborador logado, para popular o modal de solicitação
let messaging = null;
let pushInicializado = false;
let intervaloRelatorioSemanal = null;

const JORNADA_PADRAO = [0, 8, 8, 8, 8, 8, 0]; // usada apenas se o colaborador ainda não tiver jornada cadastrada

// Localização do bar Golds Beer, usada para só permitir bater ponto perto do local.
const BAR_LATITUDE = -16.373970;
const BAR_LONGITUDE = -48.979419;
const RAIO_PERMITIDO_METROS = 150; // ajuste esse valor se o GPS de dentro do bar variar muito
const AVISO_JORNADA_MINUTOS = 15;
// Se o projeto Firebase tiver um Web Push certificate, coloque aqui a chave pública VAPID.
// Se ficar vazio, o SDK tenta usar a configuração padrão disponível no projeto.
const FCM_VAPID_KEY = "BOnJQR5JSW-tOSCkHtEvu71mpEYAqGKjUEM4eewsyZ8p6BMUGeVWpTe-BIrhvz_xUzV9VY58HmVPwWCL88qJfeg";
const DIAS_SEMANA = ["Domingo", "Segunda-feira", "Terça-feira", "Quarta-feira", "Quinta-feira", "Sexta-feira", "Sábado"];
const DIAS_SEMANA_ABREV = ["Dom", "Seg", "Ter", "Qua", "Qui", "Sex", "Sáb"];
const NOMES_MESES = ["Janeiro", "Fevereiro", "Março", "Abril", "Maio", "Junho", "Julho", "Agosto", "Setembro", "Outubro", "Novembro", "Dezembro"];

function chaveMes(date) {
    return `${date.getFullYear()}-${String(date.getMonth()).padStart(2, "0")}`;
}

function labelMes(date) {
    return `${NOMES_MESES[date.getMonth()]} de ${date.getFullYear()}`;
}

function criarCabecalhoMes(date) {
    const li = document.createElement("li");
    li.style.background = "transparent";
    li.style.padding = "18px 4px 6px 4px";
    li.style.margin = "0";
    li.style.borderLeft = "none";
    li.innerHTML = `<div style="display:flex; align-items:center; gap:10px;">
        <span style="color:#fff; font-weight:700; font-size:0.95rem; text-transform:uppercase; letter-spacing:0.5px;">${labelMes(date)}</span>
        <div style="flex:1; height:1px; background:#334155;"></div>
    </div>`;
    return li;
}

// ==========================================================
// Utilidades
// ==========================================================

function showToast(mensagem, tipo = "info") {
    const container = document.getElementById("toast-container");
    if (!container) return;
    const classeTipo = tipo === "sucesso" ? "toast-sucesso" : tipo === "erro" ? "toast-erro" : "toast-info";
    const icone = tipo === "sucesso" ? "fa-circle-check" : tipo === "erro" ? "fa-circle-exclamation" : "fa-circle-info";

    const toast = document.createElement("div");
    toast.className = `toast ${classeTipo}`;
    toast.innerHTML = `<i class="fa-solid ${icone}"></i><span>${mensagem}</span>`;
    container.appendChild(toast);

    setTimeout(() => {
        toast.classList.add("fade-out");
        setTimeout(() => toast.remove(), 300);
    }, 3800);
}

function showConfirm(mensagem) {
    return new Promise((resolve) => {
        const modal = document.getElementById("modal-confirm");
        document.getElementById("modal-confirm-mensagem").textContent = mensagem;
        modal.style.display = "block";

        const btnSim = document.getElementById("btnConfirmSim");
        const btnNao = document.getElementById("btnConfirmNao");

        const limpar = () => {
            modal.style.display = "none";
            btnSim.removeEventListener("click", onSim);
            btnNao.removeEventListener("click", onNao);
        };
        const onSim = () => { limpar(); resolve(true); };
        const onNao = () => { limpar(); resolve(false); };

        btnSim.addEventListener("click", onSim);
        btnNao.addEventListener("click", onNao);
    });
}

function showPrompt(mensagem, valorPadrao = "") {
    return new Promise((resolve) => {
        const modal = document.getElementById("modal-prompt");
        document.getElementById("modal-prompt-mensagem").textContent = mensagem;
        const input = document.getElementById("modal-prompt-input");
        input.value = valorPadrao;
        modal.style.display = "block";
        input.focus();

        const btnOk = document.getElementById("btnPromptOk");
        const btnCancelar = document.getElementById("btnPromptCancelar");

        const limpar = () => {
            modal.style.display = "none";
            btnOk.removeEventListener("click", onOk);
            btnCancelar.removeEventListener("click", onCancelar);
        };
        const onOk = () => { const valor = input.value; limpar(); resolve(valor); };
        const onCancelar = () => { limpar(); resolve(null); };

        btnOk.addEventListener("click", onOk);
        btnCancelar.addEventListener("click", onCancelar);
    });
}

function mostrarListaCarregando(listaEl) {
    if (listaEl) listaEl.innerHTML = `<li class="lista-carregando"><div class="spinner"></div> Carregando...</li>`;
}

function calcularDistanciaMetros(lat1, lon1, lat2, lon2) {
    // Fórmula de Haversine — distância em linha reta entre duas coordenadas
    const R = 6371000; // raio da Terra em metros
    const toRad = (graus) => (graus * Math.PI) / 180;
    const dLat = toRad(lat2 - lat1);
    const dLon = toRad(lon2 - lon1);
    const a = Math.sin(dLat / 2) ** 2 +
        Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    return R * c;
}

function obterLocalizacaoAtual() {
    return new Promise((resolve, reject) => {
        if (!("geolocation" in navigator)) {
            reject(new Error("Seu dispositivo ou navegador não suporta geolocalização."));
            return;
        }
        navigator.geolocation.getCurrentPosition(
            (posicao) => resolve({ lat: posicao.coords.latitude, lng: posicao.coords.longitude }),
            (erro) => {
                if (erro.code === erro.PERMISSION_DENIED) {
                    reject(new Error("Você precisa permitir o acesso à localização para bater o ponto."));
                } else {
                    reject(new Error("Não foi possível obter sua localização. Tente novamente."));
                }
            },
            { enableHighAccuracy: true, timeout: 10000, maximumAge: 0 }
        );
    });
}

async function verificarSeEstaNoBar() {
    try {
        const { lat, lng } = await obterLocalizacaoAtual();
        const distancia = calcularDistanciaMetros(lat, lng, BAR_LATITUDE, BAR_LONGITUDE);
        if (distancia <= RAIO_PERMITIDO_METROS) return true;
        showToast(`Você está a ${Math.round(distancia)}m do bar. Só é possível bater ponto no local.`, "erro");
        return false;
    } catch (error) {
        showToast(error.message, "erro");
        return false;
    }
}

// ==========================================================
// Notificações da jornada
// ==========================================================
// ==========================================================

let intervaloLembretes = null;
let lembretesDisparados = new Set();

async function hashToken(token) {
    const dados = new TextEncoder().encode(token);
    const buffer = await crypto.subtle.digest("SHA-256", dados);
    return [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function inicializarNotificacoesPush(uid, solicitarPermissao = false) {
    if (!uid || !("Notification" in window) || !("serviceWorker" in navigator)) return false;

    try {
        if (Notification.permission === "default" && solicitarPermissao) {
            const permissao = await Notification.requestPermission();
            if (permissao !== "granted") return false;
        }
        if (Notification.permission !== "granted") return false;

        if (!messaging) messaging = getMessaging(app);
        const registro = await navigator.serviceWorker.ready;
        const opcoesToken = { serviceWorkerRegistration: registro };
        if (FCM_VAPID_KEY) opcoesToken.vapidKey = FCM_VAPID_KEY;
        const token = await getToken(messaging, opcoesToken);
        if (!token) return false;

        const tokenId = await hashToken(token);
        await setDoc(doc(db, "usuarios", uid, "pushTokens", tokenId), {
            token,
            plataforma: /iphone|ipad|ipod/i.test(navigator.userAgent) ? "ios" : "web",
            userAgent: navigator.userAgent,
            atualizadoEm: serverTimestamp()
        }, { merge: true });

        if (!pushInicializado) {
            onMessage(messaging, (payload) => {
                const notification = payload.notification || {};
                const data = payload.data || {};
                const titulo = notification.title || data.title || "Gold's Beer";
                const corpo = notification.body || data.body || "Você tem um aviso da sua jornada.";
                navigator.serviceWorker.ready.then((reg) => reg.showNotification(titulo, {
                    body: corpo,
                    icon: "./logo.png",
                    badge: "./logo.png",
                    vibrate: [250, 120, 250],
                    tag: data.tag || "golds-jornada",
                    renotify: true,
                    data: { url: data.url || "./dashboard.html" }
                }));
            });
            pushInicializado = true;
        }
        return true;
    } catch (error) {
        console.error("Erro ao ativar notificações da jornada:", error);
        return false;
    }
}

function atualizarVisibilidadeBotaoLembretes() {
    const btn = document.getElementById("btnAtivarLembretes");
    if (!btn) return;
    if (!("Notification" in window)) { btn.style.display = "none"; return; }
    if (Notification.permission === "granted") {
        btn.style.display = "none";
    } else if (Notification.permission === "denied") {
        btn.style.display = "inline-flex";
        btn.innerHTML = '<i class="fa-solid fa-bell-slash"></i> Notificações bloqueadas — veja as configurações';
    } else {
        btn.style.display = "inline-flex";
        btn.innerHTML = '<i class="fa-solid fa-bell"></i> Ativar notificações da jornada';
    }
}

function dispararLembrete(mensagem) {
    showToast(mensagem, "info");
    if ("Notification" in window && Notification.permission === "granted") {
        navigator.serviceWorker.ready.then((reg) => reg.showNotification("Gold's Beer", {
            body: mensagem,
            icon: "./logo.png",
            badge: "./logo.png",
            vibrate: [250, 120, 250],
            tag: "golds-jornada-local",
            renotify: true,
            data: { url: "./dashboard.html" }
        })).catch(() => {});
    }
}

function verificarLembretePonto() {
    const banner = document.getElementById("avisoProximoCompromisso");
    if (!banner || !usuarioLogadoUid) return;

    const perfil = perfisMap[usuarioLogadoUid];
    const horariosSemanais = perfil && perfil.horariosSemanais;
    if (!Array.isArray(horariosSemanais)) { banner.style.display = "none"; return; }

    const agora = new Date();
    const horarioHoje = horariosSemanais[agora.getDay()];
    if (!horarioHoje || (!horarioHoje.entrada && !horarioHoje.saida)) {
        banner.style.display = "none";
        return;
    }

    const hojeStr = agora.toLocaleDateString("pt-BR");
    const jaTemEntradaHoje = minhasBatidasCache.some(b => b.tipo === "Entrada" && new Date(b.data).toLocaleDateString("pt-BR") === hojeStr);
    const jaTemSaidaHoje = minhasBatidasCache.some(b => b.tipo === "Saída" && new Date(b.data).toLocaleDateString("pt-BR") === hojeStr);

    let tipoAlvo = null;
    let horarioAlvo = null;
    if (horarioHoje.entrada && !jaTemEntradaHoje) {
        tipoAlvo = "Entrada";
        horarioAlvo = horarioHoje.entrada;
    } else if (horarioHoje.saida && !jaTemSaidaHoje) {
        tipoAlvo = "Saída";
        horarioAlvo = horarioHoje.saida;
    }
    if (!tipoAlvo || !horarioAlvo) { banner.style.display = "none"; return; }

    const [hora, minuto] = horarioAlvo.split(":").map(Number);
    const alvo = new Date(agora);
    alvo.setHours(hora, minuto, 0, 0);
    const diferencaMin = Math.round((alvo - agora) / 60000);
    if (diferencaMin >= 0 && diferencaMin <= AVISO_JORNADA_MINUTOS) {
        const chave = agora.toISOString().slice(0, 10) + "-" + tipoAlvo + "-" + horarioAlvo;
        banner.style.display = "block";
        banner.innerHTML = '<strong>🔔 ' + tipoAlvo + ' às ' + horarioAlvo + '</strong><span>Faltam aproximadamente ' + diferencaMin + ' min. para o seu horário.</span>';
        if (diferencaMin === AVISO_JORNADA_MINUTOS && !lembretesDisparados.has(chave)) {
            lembretesDisparados.add(chave);
            dispararLembrete('Sua jornada começa em ' + AVISO_JORNADA_MINUTOS + ' minutos. Entrada programada: ' + horarioAlvo + '.');
        }
    } else {
        banner.style.display = "none";
    }
}

function iniciarMonitorDeLembretes() {
    if (intervaloLembretes) clearInterval(intervaloLembretes);
    verificarLembretePonto();
    intervaloLembretes = setInterval(verificarLembretePonto, 30000);
}

// ==========================================================
// Exportar horários para a agenda do celular (.ics)
// ==========================================================
// Gera lembretes recorrentes semanais nativos do telefone (Google Agenda / Calendário do
// iPhone). Funciona mesmo com o app fechado ou sem internet, diferente do lembrete local acima.

const DIAS_ICS = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"]; // códigos de dia da semana no padrão iCalendar

function formatarDataICS(date) {
    const pad = (n) => String(n).padStart(2, "0");
    return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}T${pad(date.getHours())}${pad(date.getMinutes())}00`;
}

function criarEventoICS({ uid, titulo, diaSemanaIndex, horaMinuto, minutosAntes }) {
    const [h, m] = horaMinuto.split(":").map(Number);
    const agora = new Date();
    // Acha a próxima ocorrência desse dia da semana a partir de hoje, pra servir de DTSTART da recorrência
    const proxima = new Date(agora);
    const diasAteOalvo = (diaSemanaIndex - agora.getDay() + 7) % 7;
    proxima.setDate(agora.getDate() + diasAteOalvo);
    proxima.setHours(h, m, 0, 0);

    return [
        "BEGIN:VEVENT",
        `UID:pontogoldsbeer-${uid}-${diaSemanaIndex}-${horaMinuto.replace(":", "")}@goldsbeer`,
        `DTSTAMP:${formatarDataICS(agora)}Z`,
        `DTSTART:${formatarDataICS(proxima)}`,
        `DTEND:${formatarDataICS(new Date(proxima.getTime() + 5 * 60000))}`,
        `RRULE:FREQ=WEEKLY;BYDAY=${DIAS_ICS[diaSemanaIndex]}`,
        `SUMMARY:${titulo}`,
        "BEGIN:VALARM",
        `TRIGGER:-PT${minutosAntes}M`,
        "ACTION:DISPLAY",
        `DESCRIPTION:${titulo}`,
        "END:VALARM",
        "END:VEVENT"
    ].join("\r\n");
}

function exportarHorariosParaAgenda() {
    const perfil = perfisMap[usuarioLogadoUid];
    const horariosSemanais = perfil && perfil.horariosSemanais;

    if (!Array.isArray(horariosSemanais) || horariosSemanais.every(h => !h || (!h.entrada && !h.saida))) {
        showToast("Seus horários ainda não foram cadastrados pelo admin. Peça pra configurarem antes de exportar.", "erro");
        return;
    }

    const eventos = [];
    horariosSemanais.forEach((horario, diaSemanaIndex) => {
        if (!horario) return;
        if (horario.entrada) {
            eventos.push(criarEventoICS({
                uid: usuarioLogadoUid,
                titulo: "Bater ponto — Entrada (Golds Beer)",
                diaSemanaIndex,
                horaMinuto: horario.entrada,
                minutosAntes: 10
            }));
        }
        if (horario.saida) {
            eventos.push(criarEventoICS({
                uid: usuarioLogadoUid,
                titulo: "Bater ponto — Saída (Golds Beer)",
                diaSemanaIndex,
                horaMinuto: horario.saida,
                minutosAntes: 5
            }));
        }
    });

    if (eventos.length === 0) {
        showToast("Nenhum horário de entrada/saída cadastrado ainda.", "erro");
        return;
    }

    const conteudoICS = [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "PRODID:-//Ponto Golds Beer//PT-BR",
        "CALSCALE:GREGORIAN",
        ...eventos,
        "END:VCALENDAR"
    ].join("\r\n");

    const blob = new Blob([conteudoICS], { type: "text/calendar;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = "meus-horarios-golds-beer.ics";
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);

    showToast("Arquivo baixado! Abra ele no celular pra importar na sua agenda.", "sucesso");
}

function formatarTempo(horasDecimais) {
    const sinal = horasDecimais < 0 ? "-" : "";
    horasDecimais = Math.abs(horasDecimais);
    let h = Math.floor(horasDecimais);
    let m = Math.round((horasDecimais - h) * 60);
    if (m === 60) { h += 1; m = 0; }
    if (h === 0) return `${sinal}${m}m`;
    if (m === 0) return `${sinal}${h}h`;
    return `${sinal}${h}h ${m}m`;
}

function formatarMoeda(valor) {
    return `R$ ${valor.toFixed(2).replace('.', ',')}`;
}

function chaveDiaISO(date) {
    // yyyy-mm-dd em horário local, usado para comparar com feriados
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, "0");
    const d = String(date.getDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
}

// Calcula a data do Domingo de Páscoa pelo algoritmo gregoriano.
function calcularPascoa(ano) {
    const a = ano % 19;
    const b = Math.floor(ano / 100);
    const c = ano % 100;
    const d = Math.floor(b / 4);
    const e = b % 4;
    const f = Math.floor((b + 8) / 25);
    const g = Math.floor((b - f + 1) / 3);
    const h = (19 * a + b - d - g + 15) % 30;
    const i = Math.floor(c / 4);
    const k = c % 4;
    const l = (32 + 2 * e + 2 * i - h - k) % 7;
    const m = Math.floor((a + 11 * h + 22 * l) / 451);
    const mes = Math.floor((h + l - 7 * m + 114) / 31);
    const dia = ((h + l - 7 * m + 114) % 31) + 1;
    return new Date(ano, mes - 1, dia);
}

// Feriados nacionais recorrentes: não dependem de cadastro anual no Firebase.
function ehFeriadoNacional(date) {
    const ano = date.getFullYear();
    const chave = chaveDiaISO(date);
    const datasFixas = [
        `${ano}-01-01`, // Confraternização Universal
        `${ano}-04-21`, // Tiradentes
        `${ano}-05-01`, // Dia do Trabalho
        `${ano}-09-07`, // Independência do Brasil
        `${ano}-10-12`, // Nossa Senhora Aparecida
        `${ano}-11-02`, // Finados
        `${ano}-11-15`, // Proclamação da República
        `${ano}-11-20`, // Consciência Negra
        `${ano}-12-25`  // Natal
    ];

    // Paixão de Cristo: sexta-feira anterior ao Domingo de Páscoa.
    const sextaPaixao = calcularPascoa(ano);
    sextaPaixao.setDate(sextaPaixao.getDate() - 2);

    return datasFixas.includes(chave) || chaveDiaISO(sextaPaixao) === chave;
}

function ehFeriado(date) {
    return ehFeriadoNacional(date) || feriadosSet.has(chaveDiaISO(date));
}

function getJornadaSemanal(uid) {
    const perfil = perfisMap[uid];
    if (perfil && Array.isArray(perfil.jornadaSemanal) && perfil.jornadaSemanal.length === 7) {
        return perfil.jornadaSemanal;
    }
    return JORNADA_PADRAO;
}

function getValorHoraExtra(uid) {
    const perfil = perfisMap[uid];
    return (perfil && typeof perfil.valorHoraExtra === "number") ? perfil.valorHoraExtra : 0;
}

/**
 * Agrupa uma lista de batidas (Entrada/Saída) em turnos (jornadas) e soma o tempo
 * trabalhado por dia. Centraliza a lógica que antes estava duplicada em 3 funções.
 *
 * @param {Array<{tipo:string, data:string, id?:string}>} batidas
 * @returns {{ jornadas: Array, tempoTotalDiaMs: Object }}
 *   jornadas: lista de {dataReferencia, entrada, saida} ordenada da mais recente pra mais antiga
 *   tempoTotalDiaMs: mapa "dd/mm/aaaa" -> milissegundos trabalhados naquele dia
 */
function processarBatidas(batidas) {
    const ordenadas = [...batidas].sort((a, b) => new Date(a.data) - new Date(b.data));
    const jornadas = [];
    const tempoTotalDiaMs = {};
    let entradaPendente = null;

    ordenadas.forEach((batida) => {
        if (batida.tipo === "Entrada") {
            if (entradaPendente) {
                jornadas.push({ dataReferencia: new Date(entradaPendente.data), entrada: entradaPendente, saida: null });
            }
            entradaPendente = batida;
        } else if (batida.tipo === "Saída") {
            if (entradaPendente) {
                const dateRef = new Date(entradaPendente.data);
                jornadas.push({ dataReferencia: dateRef, entrada: entradaPendente, saida: batida });
                const chave = dateRef.toLocaleDateString("pt-BR");
                const duracaoMs = new Date(batida.data) - dateRef;
                tempoTotalDiaMs[chave] = (tempoTotalDiaMs[chave] || 0) + duracaoMs;
                entradaPendente = null;
            } else {
                jornadas.push({ dataReferencia: new Date(batida.data), entrada: null, saida: batida });
            }
        }
    });

    if (entradaPendente) {
        jornadas.push({ dataReferencia: new Date(entradaPendente.data), entrada: entradaPendente, saida: null });
    }

    jornadas.sort((a, b) => b.dataReferencia - a.dataReferencia);
    return { jornadas, tempoTotalDiaMs };
}

function calcularBadgeExtra(totalDiaHoras, cargaDiaria) {
    if (totalDiaHoras > cargaDiaria && cargaDiaria > 0) {
        return { classe: "badge-positivo", texto: `+ ${formatarTempo(totalDiaHoras - cargaDiaria)} Extra` };
    } else if (totalDiaHoras < cargaDiaria && cargaDiaria > 0) {
        return { classe: "badge-negativo", texto: `- ${formatarTempo(cargaDiaria - totalDiaHoras)} Pendente` };
    } else if (cargaDiaria > 0) {
        return { classe: "badge-neutro", texto: "Carga Exata" };
    } else if (cargaDiaria === 0 && totalDiaHoras > 0) {
        return { classe: "badge-positivo", texto: `+ ${formatarTempo(totalDiaHoras)} Extra (Folga)` };
    }
    return null;
}

// ==========================================================
// Registro de ponto
// ==========================================================

async function registrarPonto(tipo, uid, dataHoraManual = null) {
    try {
        const dataBatida = dataHoraManual ? new Date(dataHoraManual).toISOString() : new Date().toISOString();
        await addDoc(collection(db, "batidas"), { uid: uid, tipo: tipo, data: dataBatida });
        showToast(`Ponto de ${tipo} registrado com sucesso!`, "sucesso");
    } catch (error) {
        console.error("Erro ao registrar:", error);
        showToast("Não foi possível registrar o ponto. Verifique sua conexão e tente novamente.", "erro");
        throw error;
    }
}

// ==========================================================
// Inicialização
// ==========================================================

document.addEventListener("DOMContentLoaded", () => {
    onAuthStateChanged(auth, async (user) => {
        if (!user) { window.location.href = "login.html"; return; }
        usuarioLogadoUid = user.uid;

        try {
            const userDoc = await getDoc(doc(db, "usuarios", user.uid));
            const secaoCadastro = document.getElementById("secao-cadastro-admin");
            const painelAvancado = document.getElementById("painel-avancado-admin");
            const secaoColaboradores = document.getElementById("secao-colaboradores-admin");
            const secaoSolicitacoesAdmin = document.getElementById("secao-solicitacoes-admin");

            const dadosBanco = userDoc.exists() ? userDoc.data() : {};
            // Padronizado: o único campo válido é "cargo". Mantemos leitura de "role" só
            // para não travar contas antigas que ainda não migraram, mas nunca mais escrevemos nele.
            ehAdmin = dadosBanco.cargo === "admin" || dadosBanco.role === "admin";
            const ehEmailAdminMaster = user.email === "thcompany011@gmail.com" || user.email === "admin@teste.com";
            if (ehEmailAdminMaster) ehAdmin = true;
            await Promise.all([mapearUsuarios(), carregarFeriados()]);

            const layoutColaborador = document.getElementById("layout-colaborador");
            const saudacaoColaborador = document.getElementById("saudacao-colaborador");
            if (ehAdmin) {
                document.body.classList.remove("gb-colaborador-view");
                if (layoutColaborador) layoutColaborador.style.display = "none";
            } else {
                document.body.classList.add("gb-colaborador-view");
                if (saudacaoColaborador) {
                    const nomeColaborador = dadosBanco.nome || perfisMap[user.uid]?.nome || usuariosMap[user.uid] || "Colaborador";
                    saudacaoColaborador.textContent = "Olá, " + nomeColaborador;
                }
            }

            if (ehAdmin) {
                if (secaoCadastro) secaoCadastro.style.display = "block";
                // Auditoria e relatórios ficam visíveis diretamente para o administrador.
                if (painelAvancado) painelAvancado.style.display = "block";
                if (secaoColaboradores) secaoColaboradores.style.display = "block";
                if (secaoSolicitacoesAdmin) secaoSolicitacoesAdmin.style.display = "block";

                // A tela inicial do administrador fica limpa: sem relógio e sem
                // ações exclusivas do colaborador (agenda, espelho, ajuste,
                // instalação e registro de entrada/saída).
                const elementosSomenteColaborador = [
                    document.querySelector(".clock-circle"),
                    document.getElementById("btnExportarAgenda"),
                    document.getElementById("btnToggleHistorico"),
                    document.getElementById("btnAbrirSolicitacao"),
                    document.getElementById("btnInstalarApp"),
                    document.getElementById("avisoInstalarIOS"),
                    document.querySelector(".acoes-ponto")
                ];

                elementosSomenteColaborador.forEach((elemento) => {
                    if (elemento) elemento.style.display = "none";
                });

                popularSelectColaboradores();
                popularSelectRelatorio();
                renderizarListaColaboradores();
                renderizarListaFeriados();
                carregarPainelAdmin();
                carregarSolicitacoesPendentes();
            }
            await carregarHistorico(usuarioLogadoUid);
            if (!ehAdmin) {
                await carregarRelatorioSemanalColaborador();
                if (!intervaloRelatorioSemanal) {
                    intervaloRelatorioSemanal = setInterval(() => {
                        const secaoRelatorio = document.getElementById("secao-relatorio-semanal");
                        const horarioAtual = obterAgoraSaoPaulo();
                        if (secaoRelatorio?.dataset.aguardando === "true" &&
                            ((horarioAtual.data.getDay() === 0) ||
                             (horarioAtual.data.getDay() === 1 && horarioAtual.hora >= 9))) {
                            carregarRelatorioSemanalColaborador();
                        }
                    }, 30000);
                }
            }
            carregarMinhasSolicitacoes(usuarioLogadoUid);
            atualizarVisibilidadeBotaoLembretes();
            if (Notification.permission === "granted") inicializarNotificacoesPush(usuarioLogadoUid, false);
            iniciarMonitorDeLembretes();
        } catch (error) {
            console.error("Erro no auth:", error);
        }
    });

    // Auditoria e relatórios já ficam abertos automaticamente para administradores.
    // --- Registro de ponto (colaborador) ---
    const btnEntrada = document.getElementById("btnEntrada");
    const btnSaida = document.getElementById("btnSaida");
    if (btnEntrada) {
        btnEntrada.addEventListener("click", async () => {
            btnEntrada.disabled = true;
            showToast("Verificando sua localização...", "info");
            const permitido = await verificarSeEstaNoBar();
            btnEntrada.disabled = false;
            if (!permitido) return;
            await registrarPonto("Entrada", usuarioLogadoUid);
            carregarHistorico(usuarioLogadoUid);
            if (ehAdmin) carregarPainelAdmin();
        });
    }
    if (btnSaida) {
        btnSaida.addEventListener("click", async () => {
            btnSaida.disabled = true;
            showToast("Verificando sua localização...", "info");
            const permitido = await verificarSeEstaNoBar();
            btnSaida.disabled = false;
            if (!permitido) return;
            await registrarPonto("Saída", usuarioLogadoUid);
            await carregarRelatorioSemanalColaborador();
            carregarHistorico(usuarioLogadoUid);
            if (ehAdmin) carregarPainelAdmin();
        });
    }

    // --- Espelho de ponto (colaborador) ---
    const btnToggleHistorico = document.getElementById("btnToggleHistorico");
    const historicoDiario = document.getElementById("historico-diario");
    if (btnToggleHistorico && historicoDiario) {
        btnToggleHistorico.addEventListener("click", async () => {
            const abrir = historicoDiario.style.display === "none";

            if (abrir) {
                // Sempre atualiza ao abrir: o colaborador vê os pontos que já existem
                // sem precisar bater uma nova entrada/saída.
                await carregarHistorico(usuarioLogadoUid);
                historicoDiario.style.display = "block";
                historicoDiario.scrollIntoView({ behavior: "smooth", block: "start" });
            } else {
                historicoDiario.style.display = "none";
            }
        });
    }

    // --- Lançamento manual (admin) ---
    const btnSalvarManual = document.getElementById("btnSalvarManual");
    if (btnSalvarManual) {
        btnSalvarManual.addEventListener("click", async () => {
            const colabUid = document.getElementById("selectColaboradorManual").value;
            const tipo = document.getElementById("selectTipoManual").value;
            const dataHora = document.getElementById("inputDataManual").value;
            if (!colabUid || !dataHora) return showToast("Selecione o colaborador e a data/hora.", "erro");
            await registrarPonto(tipo, colabUid, dataHora);
            carregarPainelAdmin();
            if (colabUid === usuarioLogadoUid) carregarHistorico(usuarioLogadoUid);
        });
    }

    // --- Relatório / Fechamento ---
    // O seletor é preenchido depois de mapearUsuarios(), junto com os demais
    // controles administrativos. Assim ele recebe os colaboradores reais.
    popularSelectRelatorio();

    const btnGerarRelatorio = document.getElementById("btnGerarRelatorio");
    if (btnGerarRelatorio) btnGerarRelatorio.addEventListener("click", () => gerarRelatorio());

    const btnAtualizarRelatorioSemanal = document.getElementById("btnAtualizarRelatorioSemanal");
    if (btnAtualizarRelatorioSemanal) btnAtualizarRelatorioSemanal.addEventListener("click", () => carregarRelatorioSemanalColaborador());

    const btnBaixarRelatorioSemanalPDF = document.getElementById("btnBaixarRelatorioSemanalPDF");
    if (btnBaixarRelatorioSemanalPDF) btnBaixarRelatorioSemanalPDF.addEventListener("click", () => exportarParaPDF());

    const btnBaixarRelatorioSemanalImagem = document.getElementById("btnBaixarRelatorioSemanalImagem");
    if (btnBaixarRelatorioSemanalImagem) btnBaixarRelatorioSemanalImagem.addEventListener("click", () => exportarParaImagem());

    const btnExportarPDF = document.getElementById("btnExportarPDF");
    if (btnExportarPDF) btnExportarPDF.addEventListener("click", () => exportarParaPDF());

    const btnExportarImagem = document.getElementById("btnExportarImagem");
    if (btnExportarImagem) btnExportarImagem.addEventListener("click", () => exportarParaImagem());

    const btnExportarCSV = document.getElementById("btnExportarCSV");
    if (btnExportarCSV) btnExportarCSV.addEventListener("click", () => exportarParaCSV());

    // --- Edição de batida ---
    const btnSalvarEdicao = document.getElementById("btnSalvarEdicao");
    const btnCancelarEdicao = document.getElementById("btnCancelarEdicao");
    if (btnSalvarEdicao) {
        btnSalvarEdicao.addEventListener("click", async () => {
            const id = document.getElementById("editBatidaId").value;
            const tipo = document.getElementById("editTipo").value;
            const dataLocal = document.getElementById("editData").value;
            if (!id || !dataLocal) return;
            await updateDoc(doc(db, "batidas", id), { tipo: tipo, data: new Date(dataLocal).toISOString() });
            document.getElementById("modal-editar").style.display = "none";
            carregarPainelAdmin();
            carregarHistorico(usuarioLogadoUid);
        });
    }
    if (btnCancelarEdicao) btnCancelarEdicao.addEventListener("click", () => document.getElementById("modal-editar").style.display = "none");

    // --- Cadastro / edição de colaborador ---
    const btnNovoColaborador = document.getElementById("btnNovoColaborador");
    if (btnNovoColaborador) btnNovoColaborador.addEventListener("click", () => abrirModalColaborador());

    const btnSalvarColaborador = document.getElementById("btnSalvarColaborador");
    if (btnSalvarColaborador) btnSalvarColaborador.addEventListener("click", () => salvarColaborador());

    const btnCancelarColaborador = document.getElementById("btnCancelarColaborador");
    if (btnCancelarColaborador) btnCancelarColaborador.addEventListener("click", () => document.getElementById("modal-colaborador").style.display = "none");

    // --- Feriados ---
    const btnAdicionarFeriado = document.getElementById("btnAdicionarFeriado");
    if (btnAdicionarFeriado) btnAdicionarFeriado.addEventListener("click", () => adicionarFeriado());

    // --- Solicitação de ajuste de ponto (colaborador) ---
    const btnAbrirSolicitacao = document.getElementById("btnAbrirSolicitacao");
    if (btnAbrirSolicitacao) btnAbrirSolicitacao.addEventListener("click", () => abrirModalSolicitacao());

    // --- Lembretes locais de ponto ---
    const btnAtivarLembretes = document.getElementById("btnAtivarLembretes");
    if (btnAtivarLembretes) {
        btnAtivarLembretes.addEventListener("click", async () => {
            if (!("Notification" in window)) {
                showToast("Seu navegador não suporta notificações.", "erro");
                return;
            }
            if (Notification.permission === "denied") {
                showToast("As notificações estão bloqueadas pelo sistema. Ative-as nas configurações do navegador.", "erro");
                return;
            }
            const ativado = await inicializarNotificacoesPush(usuarioLogadoUid, true);
            atualizarVisibilidadeBotaoLembretes();
            showToast(ativado ? "Notificações da jornada ativadas!" : "Não foi possível ativar agora. Tente novamente.", ativado ? "sucesso" : "erro");
        });
    }

    const btnExportarAgenda = document.getElementById("btnExportarAgenda");
    if (btnExportarAgenda) btnExportarAgenda.addEventListener("click", () => exportarHorariosParaAgenda());

    const solicitacaoAcao = document.getElementById("solicitacaoAcao");
    if (solicitacaoAcao) solicitacaoAcao.addEventListener("change", () => atualizarCamposModalSolicitacao());

    const btnEnviarSolicitacao = document.getElementById("btnEnviarSolicitacao");
    if (btnEnviarSolicitacao) btnEnviarSolicitacao.addEventListener("click", () => enviarSolicitacao());

    const btnCancelarSolicitacao = document.getElementById("btnCancelarSolicitacao");
    if (btnCancelarSolicitacao) btnCancelarSolicitacao.addEventListener("click", () => document.getElementById("modal-solicitacao").style.display = "none");

    // --- Busca de colaboradores ---
    const buscaColaborador = document.getElementById("buscaColaborador");
    if (buscaColaborador) buscaColaborador.addEventListener("input", () => renderizarListaColaboradores());

    // --- Filtros da Auditoria de Turnos ---
    const filtroAuditoriaColaborador = document.getElementById("filtroAuditoriaColaborador");
    const filtroAuditoriaInicio = document.getElementById("filtroAuditoriaInicio");
    const filtroAuditoriaFim = document.getElementById("filtroAuditoriaFim");
    const btnLimparFiltroAuditoria = document.getElementById("btnLimparFiltroAuditoria");
    if (filtroAuditoriaColaborador) filtroAuditoriaColaborador.addEventListener("change", () => renderizarPainelAdmin());
    if (filtroAuditoriaInicio) filtroAuditoriaInicio.addEventListener("change", () => renderizarPainelAdmin());
    if (filtroAuditoriaFim) filtroAuditoriaFim.addEventListener("change", () => renderizarPainelAdmin());
    if (btnLimparFiltroAuditoria) {
        btnLimparFiltroAuditoria.addEventListener("click", () => {
            if (filtroAuditoriaColaborador) filtroAuditoriaColaborador.value = "";
            if (filtroAuditoriaInicio) filtroAuditoriaInicio.value = "";
            if (filtroAuditoriaFim) filtroAuditoriaFim.value = "";
            renderizarPainelAdmin();
        });
    }

    // --- Instalação do PWA ---
    const jaInstalado = window.matchMedia("(display-mode: standalone)").matches || window.navigator.standalone === true;
    const ehIOS = /iphone|ipad|ipod/i.test(window.navigator.userAgent);

    if (!jaInstalado && ehIOS) {
        const aviso = document.getElementById("avisoInstalarIOS");
        if (aviso) aviso.style.display = "block";
    }

    let promptDeInstalacao = null;
    window.addEventListener("beforeinstallprompt", (evento) => {
        evento.preventDefault();
        promptDeInstalacao = evento;
        const btnInstalar = document.getElementById("btnInstalarApp");
        if (btnInstalar) btnInstalar.style.display = "inline-flex";
    });

    const btnInstalarApp = document.getElementById("btnInstalarApp");
    if (btnInstalarApp) {
        btnInstalarApp.addEventListener("click", async () => {
            if (!promptDeInstalacao) return;
            promptDeInstalacao.prompt();
            const escolha = await promptDeInstalacao.userChoice;
            if (escolha.outcome === "accepted") showToast("App instalado com sucesso!", "sucesso");
            promptDeInstalacao = null;
            btnInstalarApp.style.display = "none";
        });
    }
});

// ==========================================================
// Usuários / Perfis
// ==========================================================

async function mapearUsuarios() {
    usuariosMap = {};
    perfisMap = {};

    // Administradores podem consultar a coleção completa. Colaboradores
    // leem somente o próprio documento, conforme as regras do Firestore.
    if (!ehAdmin) {
        if (!usuarioLogadoUid) return;
        const perfilSnapshot = await getDoc(doc(db, "usuarios", usuarioLogadoUid));
        if (!perfilSnapshot.exists()) return;

        const d = perfilSnapshot.data();
        usuariosMap[usuarioLogadoUid] = d.nome || d.email || "(sem nome)";
        perfisMap[usuarioLogadoUid] = {
            nome: d.nome || d.email || "(sem nome)",
            email: d.email || "",
            cargo: d.cargo || d.role || "colaborador",
            jornadaSemanal: Array.isArray(d.jornadaSemanal) ? d.jornadaSemanal : null,
            horariosSemanais: Array.isArray(d.horariosSemanais) ? d.horariosSemanais : null,
            valorHoraExtra: typeof d.valorHoraExtra === "number" ? d.valorHoraExtra : 0,
            ativo: d.ativo !== false
        };
        return;
    }

    const qSnap = await getDocs(collection(db, "usuarios"));
    qSnap.forEach((docSnap) => {
        const d = docSnap.data();
        usuariosMap[docSnap.id] = d.nome || d.email || "(sem nome)";
        perfisMap[docSnap.id] = {
            nome: d.nome || d.email || "(sem nome)",
            email: d.email || "",
            cargo: d.cargo || d.role || "colaborador",
            jornadaSemanal: Array.isArray(d.jornadaSemanal) ? d.jornadaSemanal : null,
            horariosSemanais: Array.isArray(d.horariosSemanais) ? d.horariosSemanais : null,
            valorHoraExtra: typeof d.valorHoraExtra === "number" ? d.valorHoraExtra : 0,
            ativo: d.ativo !== false
        };
    });
}

function popularSelectRelatorio() {
    const select = document.getElementById("filtroRelatorioColaborador");
    if (!select) return;

    const valorAtual = select.value;
    select.innerHTML = '<option value="">Todos os colaboradores</option>';

    Object.entries(perfisMap)
        .filter(([, perfil]) => perfil.ativo !== false)
        .sort((a, b) => a[1].nome.localeCompare(b[1].nome, "pt-BR", { sensitivity: "base" }))
        .forEach(([uid, perfil]) => {
            const opt = document.createElement("option");
            opt.value = uid;
            opt.textContent = perfil.nome;
            select.appendChild(opt);
        });

    if (valorAtual && [...select.options].some(opt => opt.value === valorAtual)) {
        select.value = valorAtual;
    }
}

function popularSelectColaboradores() {
    const select = document.getElementById("selectColaboradorManual");
    if (!select) return;
    select.innerHTML = '<option value="">Selecione...</option>';
    for (const uid in usuariosMap) {
        const opt = document.createElement("option");
        opt.value = uid;
        opt.textContent = usuariosMap[uid];
        select.appendChild(opt);
    }
}

function renderizarListaColaboradores() {
    const lista = document.getElementById("lista-colaboradores");
    if (!lista) return;
    lista.innerHTML = "";

    const termoBusca = (document.getElementById("buscaColaborador")?.value || "").trim().toLowerCase();
    const entradasFiltradas = Object.entries(perfisMap).filter(([, perfil]) =>
        !termoBusca || perfil.nome.toLowerCase().includes(termoBusca) || perfil.email.toLowerCase().includes(termoBusca)
    );

    if (entradasFiltradas.length === 0) {
        lista.innerHTML = `<li class="jornada-colaborador-vazio">Nenhum colaborador encontrado para "${termoBusca}".</li>`;
        return;
    }

    entradasFiltradas.forEach(([uid, perfil]) => {
        const li = document.createElement("li");
        li.className = "jornada-colaborador-card";

        const jornada = perfil.jornadaSemanal || JORNADA_PADRAO;
        const horarios = Array.isArray(perfil.horariosSemanais) ? perfil.horariosSemanais : [];

        const jornadaHtml = DIAS_SEMANA_ABREV.map((dia, i) => {
            const carga = Number(jornada[i] || 0);
            const horario = horarios[i] || {};
            const entrada = horario.entrada || "";
            const saida = horario.saida || "";
            const horarioTexto = entrada || saida ? `${entrada || "--:--"} → ${saida || "--:--"}` : "Horário não definido";

            return `
                <div class="jornada-dia-chip ${carga > 0 ? "jornada-dia-ativo" : "jornada-dia-folga"}">
                    <span>${dia}</span>
                    <strong>${carga > 0 ? formatarTempo(carga) : "Folga"}</strong>
                    <small>${horarioTexto}</small>
                </div>
            `;
        }).join("");

        const info = document.createElement("div");
        info.className = "jornada-colaborador-info";
        info.innerHTML = `
            <div class="jornada-colaborador-topo">
                <div class="jornada-colaborador-identidade">
                    <strong>${perfil.nome}</strong>
                    <span>${perfil.cargo === "admin" ? "Admin" : "Colaborador"}${perfil.ativo === false ? " • Inativo" : ""}</span>
                </div>
                <span class="jornada-valor-hora">Hora normal: ${formatarMoeda(perfil.valorHoraExtra)}</span>
            </div>

            <div class="jornada-colaborador-dias">
                ${jornadaHtml}
            </div>

            ${!perfil.jornadaSemanal ? '<div class="jornada-aviso">Jornada padrão sendo usada — configure a jornada real deste colaborador.</div>' : ""}
        `;

        const btnGroup = document.createElement("div");
        btnGroup.className = "acoes-batida";

        const btnEditar = document.createElement("button");
        btnEditar.className = "btn-acao";
        btnEditar.innerHTML = '<i class="fa-solid fa-pen"></i>';
        btnEditar.title = "Editar colaborador e jornada";
        btnEditar.onclick = () => abrirModalColaborador(uid);
        btnGroup.appendChild(btnEditar);

        li.appendChild(info);
        li.appendChild(btnGroup);
        lista.appendChild(li);
    });
}
function abrirModalColaborador(uid = null) {
    const modal = document.getElementById("modal-colaborador");
    const titulo = document.getElementById("tituloModalColaborador");
    const camposNovo = document.getElementById("camposNovoColaborador");

    document.getElementById("colabUidEditando").value = uid || "";

    if (uid && perfisMap[uid]) {
        const perfil = perfisMap[uid];
        titulo.textContent = `Editar: ${perfil.nome}`;
        camposNovo.style.display = "none"; // não dá pra trocar e-mail/senha por aqui
        document.getElementById("colabCargo").value = perfil.cargo || "colaborador";
        document.getElementById("colabValorHora").value = perfil.valorHoraExtra || 0;
        document.getElementById("colabAtivo").checked = perfil.ativo !== false;
        const jornada = perfil.jornadaSemanal || JORNADA_PADRAO;
        const horarios = perfil.horariosSemanais || [];
        DIAS_SEMANA_ABREV.forEach((_, i) => {
            document.getElementById(`jornadaDia${i}`).value = jornada[i];
            document.getElementById(`horarioEntradaDia${i}`).value = (horarios[i] && horarios[i].entrada) || "";
            document.getElementById(`horarioSaidaDia${i}`).value = (horarios[i] && horarios[i].saida) || "";
        });
    } else {
        titulo.textContent = "Novo Colaborador";
        camposNovo.style.display = "block";
        document.getElementById("colabNome").value = "";
        document.getElementById("colabEmail").value = "";
        document.getElementById("colabSenha").value = "";
        document.getElementById("colabCargo").value = "colaborador";
        document.getElementById("colabValorHora").value = 0;
        document.getElementById("colabAtivo").checked = true;
        JORNADA_PADRAO.forEach((h, i) => {
            document.getElementById(`jornadaDia${i}`).value = h;
            document.getElementById(`horarioEntradaDia${i}`).value = "";
            document.getElementById(`horarioSaidaDia${i}`).value = "";
        });
    }

    modal.style.display = "block";
}

async function salvarColaborador() {
    const uidEditando = document.getElementById("colabUidEditando").value;
    const cargo = document.getElementById("colabCargo").value;
    const valorHoraExtra = Number(document.getElementById("colabValorHora").value) || 0;
    const ativo = document.getElementById("colabAtivo").checked;
    const jornadaSemanal = DIAS_SEMANA_ABREV.map((_, i) => Number(document.getElementById(`jornadaDia${i}`).value) || 0);
    const horariosSemanais = DIAS_SEMANA_ABREV.map((_, i) => ({
        entrada: document.getElementById(`horarioEntradaDia${i}`).value || null,
        saida: document.getElementById(`horarioSaidaDia${i}`).value || null
    }));

    try {
        if (uidEditando) {
            await updateDoc(doc(db, "usuarios", uidEditando), { cargo, jornadaSemanal, horariosSemanais, valorHoraExtra, ativo });
        } else {
            const nome = document.getElementById("colabNome").value.trim();
            const email = document.getElementById("colabEmail").value.trim();
            const senha = document.getElementById("colabSenha").value;
            if (!nome || !email || !senha) return showToast("Preencha nome, e-mail e senha.", "erro");
            if (senha.length < 6) return showToast("A senha precisa ter pelo menos 6 caracteres.", "erro");
            await cadastrarColaborador(nome, email, senha, cargo, jornadaSemanal, valorHoraExtra, horariosSemanais);
        }

        document.getElementById("modal-colaborador").style.display = "none";
        await mapearUsuarios();
        popularSelectColaboradores();
        popularSelectRelatorio();
        renderizarListaColaboradores();
        carregarPainelAdmin();
        showToast("Colaborador salvo com sucesso!", "sucesso");
    } catch (error) {
        console.error("Erro ao salvar colaborador:", error);
        showToast("Erro ao salvar colaborador: " + (error.message || error), "erro");
    }
}

// ==========================================================
// Feriados
// ==========================================================

async function carregarFeriados() {
    feriadosSet = new Set();
    feriadosLista = [];
    try {
        const qSnap = await getDocs(collection(db, "feriados"));
        qSnap.forEach((docSnap) => {
            const d = docSnap.data();
            if (d.data) {
                feriadosSet.add(d.data); // esperado no formato "yyyy-mm-dd"
                feriadosLista.push({ id: docSnap.id, data: d.data, descricao: d.descricao || "" });
            }
        });
        feriadosLista.sort((a, b) => a.data.localeCompare(b.data));
    } catch (error) {
        console.error("Erro ao carregar feriados (a coleção pode ainda não existir):", error);
    }
}

function renderizarListaFeriados() {
    const lista = document.getElementById("lista-feriados");
    if (!lista) return;
    lista.innerHTML = "";
    feriadosLista.forEach((f) => {
        const li = document.createElement("li");
        const [ano, mes, dia] = f.data.split("-");
        const info = document.createElement("div");
        info.innerHTML = `<strong style="color:#fff;">${dia}/${mes}/${ano}</strong> <span style="color:#94a3b8; margin-left:8px;">${f.descricao}</span>`;

        const btnGroup = document.createElement("div");
        const btnDel = document.createElement("button");
        btnDel.className = "btn-acao";
        btnDel.style.color = "#ef4444";
        btnDel.innerHTML = '<i class="fa-solid fa-trash"></i>';
        btnDel.onclick = async () => {
            if (!(await showConfirm(`Remover feriado de ${dia}/${mes}/${ano}?`))) return;
            await deleteDoc(doc(db, "feriados", f.id));
            await carregarFeriados();
            renderizarListaFeriados();
        };
        btnGroup.appendChild(btnDel);

        li.appendChild(info);
        li.appendChild(btnGroup);
        lista.appendChild(li);
    });
}

async function adicionarFeriado() {
    const inputData = document.getElementById("inputDataFeriado");
    const inputDescricao = document.getElementById("inputDescricaoFeriado");
    if (!inputData.value) return showToast("Selecione a data do feriado.", "erro");

    await addDoc(collection(db, "feriados"), {
        data: inputData.value, // já vem como "yyyy-mm-dd" do <input type="date">
        descricao: inputDescricao.value.trim() || "Feriado"
    });

    inputData.value = "";
    inputDescricao.value = "";
    await carregarFeriados();
    renderizarListaFeriados();
}

// ==========================================================
// Solicitações de ajuste de ponto
// ==========================================================
// Em vez de o colaborador editar o próprio ponto direto, ele PEDE um ajuste
// (registrar esquecido / corrigir horário / excluir), e o admin aprova ou rejeita.
// O admin continua podendo editar/excluir direto pela Auditoria de Turnos, quando necessário.

function abrirModalSolicitacao() {
    const modal = document.getElementById("modal-solicitacao");
    document.getElementById("solicitacaoAcao").value = "criar";
    document.getElementById("solicitacaoMotivo").value = "";
    document.getElementById("solicitacaoData").value = "";
    document.getElementById("solicitacaoTipo").value = "Entrada";

    const selectBatida = document.getElementById("solicitacaoBatidaId");
    selectBatida.innerHTML = "";
    minhasBatidasCache.slice(0, 40).forEach((batida) => {
        const opt = document.createElement("option");
        opt.value = batida.id;
        const dataFormatada = new Date(batida.data).toLocaleString("pt-BR", { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
        opt.textContent = `${batida.tipo} — ${dataFormatada}`;
        selectBatida.appendChild(opt);
    });

    atualizarCamposModalSolicitacao();
    modal.style.display = "block";
}

function atualizarCamposModalSolicitacao() {
    const acao = document.getElementById("solicitacaoAcao").value;
    const campoBatida = document.getElementById("campoSelecionarBatida");
    const camposNovoOuEditado = document.getElementById("camposNovoOuEditado");

    // "criar" = ponto esquecido (não existe batida pra escolher, precisa de tipo+data novos)    // "editar" = escolhe uma batida existente E informa o novo tipo/data
    // "excluir" = só escolhe a batida; não precisa de tipo/data
    campoBatida.style.display = (acao === "editar" || acao === "excluir") ? "block" : "none";
    camposNovoOuEditado.style.display = (acao === "criar" || acao === "editar") ? "block" : "none";

    if ((acao === "editar" || acao === "excluir") && minhasBatidasCache.length === 0) {
        showToast("Você ainda não tem nenhum ponto registrado para corrigir ou excluir.", "erro");
    }
}

async function enviarSolicitacao() {
    const acao = document.getElementById("solicitacaoAcao").value;
    const motivo = document.getElementById("solicitacaoMotivo").value.trim();
    if (!motivo) return showToast("Descreva o motivo da solicitação.", "erro");

    const solicitacao = {
        uid: usuarioLogadoUid,
        nome: usuariosMap[usuarioLogadoUid] || "Colaborador",
        acao: acao,
        motivo: motivo,
        status: "pendente",
        criadoEm: new Date().toISOString(),
        respondidoEm: null,
        respostaAdmin: null,
        batidaId: null,
        tipoOriginal: null,
        dataOriginal: null,
        tipoNovo: null,
        dataNova: null
    };

    if (acao === "criar") {
        const dataInformada = document.getElementById("solicitacaoData").value;
        if (!dataInformada) return showToast("Informe a data e hora do ponto esquecido.", "erro");
        solicitacao.tipoNovo = document.getElementById("solicitacaoTipo").value;
        solicitacao.dataNova = new Date(dataInformada).toISOString();
    } else {
        const batidaId = document.getElementById("solicitacaoBatidaId").value;
        if (!batidaId) return showToast("Selecione qual ponto você quer ajustar.", "erro");
        const batidaOriginal = minhasBatidasCache.find(b => b.id === batidaId);
        solicitacao.batidaId = batidaId;
        solicitacao.tipoOriginal = batidaOriginal ? batidaOriginal.tipo : null;
        solicitacao.dataOriginal = batidaOriginal ? batidaOriginal.data : null;

        if (acao === "editar") {
            const dataInformada = document.getElementById("solicitacaoData").value;
            if (!dataInformada) return showToast("Informe a data e hora corretas.", "erro");
            solicitacao.tipoNovo = document.getElementById("solicitacaoTipo").value;
            solicitacao.dataNova = new Date(dataInformada).toISOString();
        }
    }

    try {
        await addDoc(collection(db, "solicitacoes"), solicitacao);
        document.getElementById("modal-solicitacao").style.display = "none";
        showToast("Solicitação enviada! O admin vai revisar em breve.", "sucesso");
        await carregarMinhasSolicitacoes(usuarioLogadoUid);
    } catch (error) {
        console.error("Erro ao enviar solicitação:", error);
        showToast("Não foi possível enviar a solicitação. Tente novamente.", "erro");
    }
}

function descreverSolicitacao(sol) {
    const fmt = (iso) => iso ? new Date(iso).toLocaleString("pt-BR", { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : "--";
    if (sol.acao === "criar") return `Registrar <strong>${sol.tipoNovo}</strong> em ${fmt(sol.dataNova)}`;
    if (sol.acao === "editar") return `Corrigir <strong>${sol.tipoOriginal || '?'}</strong> de ${fmt(sol.dataOriginal)} para <strong>${sol.tipoNovo}</strong> em ${fmt(sol.dataNova)}`;
    if (sol.acao === "excluir") return `Excluir <strong>${sol.tipoOriginal || '?'}</strong> registrado em ${fmt(sol.dataOriginal)}`;
    return "Ajuste de ponto";
}

async function carregarMinhasSolicitacoes(uid) {
    const lista = document.getElementById("lista-minhas-solicitacoes");
    if (!lista) return;
    mostrarListaCarregando(lista);

    const q = query(collection(db, "solicitacoes"), where("uid", "==", uid));
    const querySnapshot = await getDocs(q);
    const solicitacoes = [];
    querySnapshot.forEach((docSnap) => solicitacoes.push({ id: docSnap.id, ...docSnap.data() }));
    solicitacoes.sort((a, b) => new Date(b.criadoEm) - new Date(a.criadoEm));

    const contadorMinhasSolicitacoes = document.getElementById("contador-minhas-solicitacoes");
    if (contadorMinhasSolicitacoes) {
        contadorMinhasSolicitacoes.textContent = solicitacoes.length + (solicitacoes.length === 1 ? " solicitação" : " solicitações");
    }

    lista.innerHTML = "";
    if (solicitacoes.length === 0) {
        lista.innerHTML = `<li style="justify-content:center; color: var(--text-muted);">Nenhuma solicitação enviada ainda.</li>`;
        return;
    }

    solicitacoes.forEach((sol) => {
        const li = document.createElement("li");
        li.className = "gb-request-card";
        const badgeMap = {
            pendente: { classe: "badge-neutro", texto: "Pendente" },
            aprovado: { classe: "badge-positivo", texto: "Aprovado" },
            rejeitado: { classe: "badge-negativo", texto: "Rejeitado" }
        };
        const badge = badgeMap[sol.status] || badgeMap.pendente;

        const info = document.createElement("div");
        const motivoSolicitacao = String(sol.motivo || "").trim();
        const linhaMotivo = motivoSolicitacao && motivoSolicitacao !== "."
            ? '<div style="color:#a8b5c8;font-size:0.85em;margin-top:4px;">Motivo: ' + motivoSolicitacao + '</div>'
            : "";
        info.innerHTML = `
            <div>${descreverSolicitacao(sol)} <span class="badge ${badge.classe}" style="margin-left:8px;">${badge.texto}</span></div>
            ${linhaMotivo}
            ${sol.status === "rejeitado" && sol.respostaAdmin ? `<div style="color:#fda4af; font-size:0.85em; margin-top:4px;">Resposta do admin: ${sol.respostaAdmin}</div>` : ""}
        `;
        li.appendChild(info);

        if (sol.status === "pendente") {
            const btnGroup = document.createElement("div");
            const btnCancelar = document.createElement("button");
            btnCancelar.className = "btn-acao";
            btnCancelar.style.color = "#ef4444";
            btnCancelar.innerHTML = '<i class="fa-solid fa-xmark"></i>';
            btnCancelar.title = "Cancelar solicitação";
            btnCancelar.onclick = async () => {
                if (!(await showConfirm("Cancelar esta solicitação?"))) return;
                await deleteDoc(doc(db, "solicitacoes", sol.id));
                carregarMinhasSolicitacoes(uid);
            };
            btnGroup.appendChild(btnCancelar);
            li.appendChild(btnGroup);
        }

        lista.appendChild(li);
    });
}

async function carregarSolicitacoesPendentes() {
    const lista = document.getElementById("lista-solicitacoes-pendentes");
    const contador = document.getElementById("contadorSolicitacoesPendentes");
    if (!lista) return;
    mostrarListaCarregando(lista);

    const q = query(collection(db, "solicitacoes"), where("status", "==", "pendente"));
    const querySnapshot = await getDocs(q);
    const solicitacoes = [];
    querySnapshot.forEach((docSnap) => solicitacoes.push({ id: docSnap.id, ...docSnap.data() }));
    solicitacoes.sort((a, b) => new Date(a.criadoEm) - new Date(b.criadoEm)); // mais antigas primeiro

    if (contador) {
        contador.textContent = `${solicitacoes.length} pendente(s)`;
        contador.className = `badge ${solicitacoes.length > 0 ? 'badge-negativo' : 'badge-neutro'}`;
    }

    lista.innerHTML = "";
    if (solicitacoes.length === 0) {
        lista.innerHTML = `<li style="justify-content:center; color: var(--text-muted);">Nenhuma solicitação pendente. 🎉</li>`;
        return;
    }

    solicitacoes.forEach((sol) => {
        const li = document.createElement("li");
        const info = document.createElement("div");
        info.innerHTML = `
            <strong style="color:#fff;">${sol.nome}</strong>
            <span style="color:#94a3b8; margin: 0 6px;">•</span>
            ${descreverSolicitacao(sol)}
            <div style="color:#64748b; font-size:0.85em; margin-top:4px;">Motivo: ${sol.motivo}</div>
        `;

        const btnGroup = document.createElement("div");
        btnGroup.className = "acoes-batida";

        const btnAprovar = document.createElement("button");
        btnAprovar.className = "btn-acao";
        btnAprovar.style.color = "#10b981";
        btnAprovar.innerHTML = '<i class="fa-solid fa-check"></i>';
        btnAprovar.title = "Aprovar";
        btnAprovar.onclick = () => aprovarSolicitacao(sol);
        btnGroup.appendChild(btnAprovar);

        const btnRejeitar = document.createElement("button");
        btnRejeitar.className = "btn-acao";
        btnRejeitar.style.color = "#ef4444";
        btnRejeitar.innerHTML = '<i class="fa-solid fa-xmark"></i>';
        btnRejeitar.title = "Rejeitar";
        btnRejeitar.onclick = () => rejeitarSolicitacao(sol);
        btnGroup.appendChild(btnRejeitar);

        li.appendChild(info);
        li.appendChild(btnGroup);
        lista.appendChild(li);
    });
}

async function aprovarSolicitacao(sol) {
    if (!(await showConfirm(`Aprovar a solicitação de ${sol.nome}?`))) return;

    try {
        if (sol.acao === "criar") {
            await addDoc(collection(db, "batidas"), { uid: sol.uid, tipo: sol.tipoNovo, data: sol.dataNova });
        } else if (sol.acao === "editar") {
            await updateDoc(doc(db, "batidas", sol.batidaId), { tipo: sol.tipoNovo, data: sol.dataNova });
        } else if (sol.acao === "excluir") {
            await deleteDoc(doc(db, "batidas", sol.batidaId));
        }

        await updateDoc(doc(db, "solicitacoes", sol.id), {
            status: "aprovado",
            respondidoEm: new Date().toISOString()
        });

        carregarSolicitacoesPendentes();
        carregarPainelAdmin();
        if (sol.uid === usuarioLogadoUid) carregarHistorico(usuarioLogadoUid);
    } catch (error) {
        console.error("Erro ao aprovar solicitação:", error);
        showToast("Não foi possível aprovar a solicitação.", "erro");
    }
}

async function rejeitarSolicitacao(sol) {
    const motivo = await showPrompt(`Motivo da rejeição para ${sol.nome}:`, "");
    if (motivo === null) return; // admin cancelou

    try {
        await updateDoc(doc(db, "solicitacoes", sol.id), {
            status: "rejeitado",
            respostaAdmin: motivo.trim() || "Sem motivo informado.",
            respondidoEm: new Date().toISOString()
        });
        carregarSolicitacoesPendentes();
    } catch (error) {
        console.error("Erro ao rejeitar solicitação:", error);
        showToast("Não foi possível rejeitar a solicitação.", "erro");
    }
}

// ==========================================================
// Histórico do colaborador (Espelho de Ponto)
// ==========================================================

async function carregarHistorico(uid) {
    const lista = document.getElementById("lista-pontos");
    if (!lista) return;
    mostrarListaCarregando(lista);

    try {
        // Sempre busca o perfil atual no Firestore para não cair na jornada padrão
        // quando o administrador acabou de alterar a jornada do colaborador.
        const perfilSnapshot = await getDoc(doc(db, "usuarios", uid));
        if (perfilSnapshot.exists()) {
            const perfilAtual = perfilSnapshot.data();
            perfisMap[uid] = {
                ...(perfisMap[uid] || {}),
                nome: perfilAtual.nome || perfilAtual.email || "(sem nome)",
                email: perfilAtual.email || "",
                cargo: perfilAtual.cargo || perfilAtual.role || "colaborador",
                jornadaSemanal: Array.isArray(perfilAtual.jornadaSemanal) ? perfilAtual.jornadaSemanal : null,
                horariosSemanais: Array.isArray(perfilAtual.horariosSemanais) ? perfilAtual.horariosSemanais : null,
                valorHoraExtra: typeof perfilAtual.valorHoraExtra === "number" ? perfilAtual.valorHoraExtra : 0,
                ativo: perfilAtual.ativo !== false
            };
        }

        const q = query(collection(db, "batidas"), where("uid", "==", uid));
        const querySnapshot = await getDocs(q);
        const batidas = [];
        querySnapshot.forEach((docSnap) => batidas.push({ id: docSnap.id, ...docSnap.data() }));

        // Mantém o cache atualizado mesmo quando o colaborador apenas abre o Espelho.
        minhasBatidasCache = [...batidas].sort((a, b) => new Date(b.data) - new Date(a.data));

        const { jornadas, tempoTotalDiaMs } = processarBatidas(batidas);
        const perfilAtual = perfisMap[uid] || {};
        const jornadaSemanal = Array.isArray(perfilAtual.jornadaSemanal) && perfilAtual.jornadaSemanal.length === 7
            ? perfilAtual.jornadaSemanal
            : JORNADA_PADRAO;
        const horariosSemanais = Array.isArray(perfilAtual.horariosSemanais)
            ? perfilAtual.horariosSemanais
            : [];

        lista.innerHTML = "";

        if (jornadas.length === 0) {
            lista.innerHTML = `
                <li class="espelho-vazio">
                    <i class="fa-regular fa-clock"></i>
                    <div>
                        <strong>Nenhum ponto registrado ainda</strong>
                        <span>Seus registros de entrada e saída aparecerão aqui assim que forem realizados.</span>
                    </div>
                </li>
            `;
            return;
        }

        let mesAtual = null;
        jornadas.forEach((jornada) => {
            const chaveDoMes = chaveMes(jornada.dataReferencia);
            if (chaveDoMes !== mesAtual) {
                mesAtual = chaveDoMes;
                lista.appendChild(criarCabecalhoMes(jornada.dataReferencia));
            }

            const li = document.createElement("li");
            li.className = "espelho-item";
            li.style.borderLeft = (jornada.entrada && jornada.saida) ? "4px solid #10b981" : "4px solid #f59e0b";

            const diaIndex = jornada.dataReferencia.getDay();
            const diaTexto = DIAS_SEMANA[diaIndex];
            const dataFormatada = jornada.dataReferencia.toLocaleDateString("pt-BR");
            const horaEntrada = jornada.entrada
                ? new Date(jornada.entrada.data).toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" })
                : "--:--";
            const horaSaida = jornada.saida
                ? new Date(jornada.saida.data).toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" })
                : "Trabalhando...";

            const horarioPrevisto = horariosSemanais[diaIndex] || {};
            const entradaPrevista = horarioPrevisto.entrada || "--:--";
            const saidaPrevista = horarioPrevisto.saida || "--:--";
            const temHorarioPrevisto = Boolean(horarioPrevisto.entrada || horarioPrevisto.saida);
            const cargaDiaria = ehFeriado(jornada.dataReferencia) ? 0 : Number(jornadaSemanal[diaIndex] || 0);

            let duracaoTurno = "";
            let totalDiaTexto = "--";
            let saldoHtml = "";
            let statusTexto = "Ponto incompleto";

            if (jornada.entrada && jornada.saida) {
                const duracaoTurnoHoras = (new Date(jornada.saida.data) - new Date(jornada.entrada.data)) / 3600000;
                duracaoTurno = formatarTempo(duracaoTurnoHoras);

                const totalDiaHoras = (tempoTotalDiaMs[dataFormatada] || 0) / 3600000;
                totalDiaTexto = formatarTempo(totalDiaHoras);

                const badge = calcularBadgeExtra(totalDiaHoras, cargaDiaria);
                if (badge) {
                    saldoHtml = `<span class="badge ${badge.classe} espelho-badge">${badge.texto}</span>`;
                }
                statusTexto = "Turno concluído";
            } else if (jornada.entrada && !jornada.saida) {
                const parcialHoras = Math.max(0, (new Date() - new Date(jornada.entrada.data)) / 3600000);
                duracaoTurno = `${formatarTempo(parcialHoras)} até o momento`;
                statusTexto = "Em andamento";
            } else if (!jornada.entrada && jornada.saida) {
                statusTexto = "Saída sem entrada";
            }

            const previstoHtml = temHorarioPrevisto
                ? `
                    <div class="espelho-meta">
                        <span><small>Jornada prevista</small><strong>${entradaPrevista} → ${saidaPrevista}</strong></span>
                        <span><small>Carga diária</small><strong>${cargaDiaria ? formatarTempo(cargaDiaria) : "Folga/feriado"}</strong></span>
                    </div>
                `
                : `
                    <div class="espelho-meta">
                        <span><small>Jornada prevista</small><strong>Não configurada</strong></span>
                        <span><small>Carga diária</small><strong>${cargaDiaria ? formatarTempo(cargaDiaria) : "Folga/feriado"}</strong></span>
                    </div>
                `;

            li.innerHTML = `
                <div class="espelho-item-header">
                    <div class="espelho-data">
                        <strong>${diaTexto}</strong>
                        <span>${dataFormatada}${ehFeriado(jornada.dataReferencia) ? " • FERIADO" : ""}</span>
                    </div>
                    <div class="espelho-status">${statusTexto}</div>
                </div>

                ${previstoHtml}

                <div class="espelho-realizado">
                    <div>
                        <small>Entrada registrada</small>
                        <strong>${horaEntrada}</strong>
                    </div>
                    <div>
                        <small>Saída registrada</small>
                        <strong>${horaSaida}</strong>
                    </div>
                    <div>
                        <small>Total do dia</small>
                        <strong>${totalDiaTexto}</strong>
                    </div>
                    <div>
                        <small>Duração deste turno</small>
                        <strong>${duracaoTurno || "--"}</strong>
                    </div>
                </div>

                <div class="espelho-item-footer">
                    <span class="espelho-legenda">
                        ${jornada.entrada && jornada.saida ? "Registro calculado a partir das batidas salvas." : "Finalize o turno para calcular o total e o saldo."}
                    </span>
                    ${saldoHtml}
                </div>
            `;

            lista.appendChild(li);
        });
    } catch (erro) {
        console.error("Erro ao carregar o espelho de ponto:", erro);
        lista.innerHTML = `
            <li class="espelho-vazio espelho-erro">
                <i class="fa-solid fa-triangle-exclamation"></i>
                <div>
                    <strong>Não foi possível carregar seu espelho</strong>
                    <span>Verifique sua conexão e tente abrir novamente.</span>
                </div>
            </li>
        `;
        showToast("Não foi possível carregar o espelho de ponto.", "erro");
    }
}

// ==========================================================
// Painel Admin / Auditoria de turnos
// ==========================================================

let jornadasAdminCache = []; // cache das jornadas de todos os colaboradores, para aplicar filtro sem refazer a consulta

async function carregarPainelAdmin() {
    const listaGeral = document.getElementById("lista-geral-pontos");
    if (!listaGeral) return;
    mostrarListaCarregando(listaGeral);

    const querySnapshot = await getDocs(collection(db, "batidas"));
    const batidasPorUsuario = {};
    querySnapshot.forEach((docSnap) => {
        const data = docSnap.data();
        if (!batidasPorUsuario[data.uid]) batidasPorUsuario[data.uid] = [];
        batidasPorUsuario[data.uid].push({ id: docSnap.id, ...data });
    });

    const jornadasParaExibir = [];
    for (const uid in batidasPorUsuario) {
        const { jornadas, tempoTotalDiaMs } = processarBatidas(batidasPorUsuario[uid]);
        jornadas.forEach((j) => jornadasParaExibir.push({ ...j, uid, tempoTotalDiaMs }));
    }
    jornadasParaExibir.sort((a, b) => b.dataReferencia - a.dataReferencia);

    jornadasAdminCache = jornadasParaExibir;
    popularSelectFiltroAuditoria();
    renderizarPainelAdmin();
}

function popularSelectFiltroAuditoria() {
    const select = document.getElementById("filtroAuditoriaColaborador");
    if (!select) return;
    const valorAtual = select.value;
    select.innerHTML = '<option value="">Todos os colaboradores</option>';

    Object.entries(perfisMap)
        .filter(([, perfil]) => perfil.ativo !== false)
        .sort((a, b) => a[1].nome.localeCompare(b[1].nome, "pt-BR", { sensitivity: "base" }))
        .forEach(([uid, perfil]) => {
            const opt = document.createElement("option");
            opt.value = uid;
            opt.textContent = perfil.nome;
            select.appendChild(opt);
        });

    select.value = valorAtual; // mantém a seleção ao recarregar, se ainda estiver ativa
}

function renderizarPainelAdmin() {
    const listaGeral = document.getElementById("lista-geral-pontos");
    if (!listaGeral) return;

    const filtroColaborador = document.getElementById("filtroAuditoriaColaborador")?.value || "";
    const filtroInicio = document.getElementById("filtroAuditoriaInicio")?.value || "";

    // Não exibe os pontos automaticamente. O histórico só aparece
    // depois que um colaborador for selecionado no filtro.
    if (!filtroColaborador) {
        listaGeral.innerHTML = "";
        return;
    }
    const filtroFim = document.getElementById("filtroAuditoriaFim")?.value || "";

    let jornadasFiltradas = jornadasAdminCache;

    if (filtroColaborador) {
        jornadasFiltradas = jornadasFiltradas.filter(j => j.uid === filtroColaborador);
    }
    if (filtroInicio) {
        const inicio = new Date(filtroInicio + "T00:00:00");
        jornadasFiltradas = jornadasFiltradas.filter(j => j.dataReferencia >= inicio);
    }
    if (filtroFim) {
        const fim = new Date(filtroFim + "T23:59:59");
        jornadasFiltradas = jornadasFiltradas.filter(j => j.dataReferencia <= fim);
    }

    listaGeral.innerHTML = "";

    if (jornadasFiltradas.length === 0) {
        listaGeral.innerHTML = `<li style="justify-content:center; color: var(--text-muted);">Nenhum registro encontrado para esse filtro.</li>`;
        return;
    }

    let mesAtualAdmin = null;
    jornadasFiltradas.forEach((jornada) => {
        const chaveDoMes = chaveMes(jornada.dataReferencia);
        if (chaveDoMes !== mesAtualAdmin) {
            mesAtualAdmin = chaveDoMes;
            listaGeral.appendChild(criarCabecalhoMes(jornada.dataReferencia));
        }

        const nomeColaborador = usuariosMap[jornada.uid] || "Desconhecido";
        const li = document.createElement("li");
        li.style.borderLeft = (jornada.entrada && jornada.saida) ? "4px solid #10b981" : "4px solid #f59e0b";

        const diaTexto = DIAS_SEMANA[jornada.dataReferencia.getDay()];
        const dataFormatada = jornada.dataReferencia.toLocaleDateString("pt-BR");
        const horaEntrada = jornada.entrada ? new Date(jornada.entrada.data).toLocaleTimeString("pt-BR", { hour: '2-digit', minute: '2-digit' }) : "--:--";
        const horaSaida = jornada.saida ? new Date(jornada.saida.data).toLocaleTimeString("pt-BR", { hour: '2-digit', minute: '2-digit' }) : "Trabalhando...";

        let turnoDuracao = "";
        let badgeHtml = "";

        if (jornada.entrada && jornada.saida) {
            const duracaoTurnoHoras = (new Date(jornada.saida.data) - new Date(jornada.entrada.data)) / 3600000;
            turnoDuracao = `<span style="color:#94a3b8; font-size: 0.9em; margin-left: 6px;">(${formatarTempo(duracaoTurnoHoras)})</span>`;

            const totalDiaHoras = (jornada.tempoTotalDiaMs[dataFormatada] || 0) / 3600000;
            const cargaDiaria = ehFeriado(jornada.dataReferencia) ? 0 : getJornadaSemanal(jornada.uid)[jornada.dataReferencia.getDay()];
            const badge = calcularBadgeExtra(totalDiaHoras, cargaDiaria);
            if (badge) badgeHtml = `<span class="badge ${badge.classe}">${badge.texto}</span>`;
        }

        const infoTexto = document.createElement("div");
        infoTexto.innerHTML = `
            <strong style="color:#fff;">${nomeColaborador}</strong>
            <span style="color:#94a3b8; margin: 0 6px;">•</span>
            <span style="color:#3b82f6; font-weight:600;">${diaTexto} (${dataFormatada})${ehFeriado(jornada.dataReferencia) ? ' <strong style="color:#f59e0b;">• FERIADO</strong>' : ""}</span>
            <span style="color:#94a3b8; margin: 0 6px;">•</span>
            <span style="color:#e2e8f0;">${horaEntrada} às ${horaSaida}</span>
            ${turnoDuracao}
            <span style="margin-left: 8px;">${badgeHtml}</span>
        `;

        const btnGroup = document.createElement("div");
        btnGroup.className = "acoes-batida";

        const registroParaEditar = jornada.entrada || jornada.saida;
        if (registroParaEditar) {
            const btnEdit = document.createElement("button");
            btnEdit.innerHTML = '<i class="fa-solid fa-pen"></i>';
            btnEdit.className = "btn-acao";
            btnEdit.onclick = () => abrirEdicao(registroParaEditar.id, registroParaEditar.tipo, registroParaEditar.data);
            btnGroup.appendChild(btnEdit);
        }

        const btnDel = document.createElement("button");
        btnDel.innerHTML = '<i class="fa-solid fa-trash"></i>';
        btnDel.className = "btn-acao";
        btnDel.style.color = "#ef4444";
        btnDel.onclick = async () => {
            if (!(await showConfirm(`Excluir turno de ${nomeColaborador}?`))) return;
            if (jornada.entrada) await deleteDoc(doc(db, "batidas", jornada.entrada.id));
            if (jornada.saida) await deleteDoc(doc(db, "batidas", jornada.saida.id));
            carregarPainelAdmin();
            carregarHistorico(usuarioLogadoUid);
        };
        btnGroup.appendChild(btnDel);

        li.appendChild(infoTexto);
        li.appendChild(btnGroup);
        listaGeral.appendChild(li);
    });
}

window.abrirEdicao = function (id, tipo, dataIso) {
    const modal = document.getElementById("modal-editar");
    modal.style.display = "block";
    document.getElementById("editBatidaId").value = id;
    document.getElementById("editTipo").value = tipo;
    const d = new Date(dataIso);
    d.setMinutes(d.getMinutes() - d.getTimezoneOffset());
    document.getElementById("editData").value = d.toISOString().slice(0, 16);
};

// ==========================================================
// Relatório / Fechamento financeiro (dia a dia, hora extra a valor fixo por colaborador)
// ==========================================================

async function gerarRelatorio(opcoes = {}) {
    const containerId = opcoes.containerId || "container-relatorio";
    const container = document.getElementById(containerId);
    const inputInicio = document.getElementById("dataInicioRelatorio").value;
    const inputFim = document.getElementById("dataFimRelatorio").value;
    const filtroUid = opcoes.uid || document.getElementById("filtroRelatorioColaborador")?.value || "";
    if (!inputInicio || !inputFim) return showToast("Selecione as datas.", "erro");
    const inicio = new Date(inputInicio + "T00:00:00");
    const fim = new Date(inputFim + "T23:59:59");
    if (inicio > fim) return showToast("A data de início precisa ser antes da data de fim.", "erro");
    container.innerHTML = '<div class="lista-carregando"><div class="spinner"></div> Calculando relatório...</div>';
    try {
        const limiteTolerancia = new Date(fim.getTime() + (14 * 60 * 60 * 1000));
        // Para o relatório individual, consulta somente as batidas do próprio colaborador.
        // Isso respeita as regras do Firestore e evita expor registros de terceiros.
        const consultaBatidas = filtroUid
            ? query(collection(db, "batidas"), where("uid", "==", filtroUid))
            : collection(db, "batidas");
        const querySnapshot = await getDocs(consultaBatidas);
        const batidasPorUsuario = {};
        if (filtroUid) batidasPorUsuario[filtroUid] = [];
        else Object.keys(usuariosMap).forEach(uid => { batidasPorUsuario[uid] = []; });

        querySnapshot.forEach((docSnap) => {
            const data = docSnap.data();
            const dataPonto = new Date(data.data);
            if (dataPonto >= inicio && dataPonto <= limiteTolerancia && batidasPorUsuario[data.uid]) {
                batidasPorUsuario[data.uid].push({ ...data, id: docSnap.id });
            }
        });

        dadosRelatorioAtual = {
            inicioStr: inicio.toLocaleDateString("pt-BR"),
            fimStr: fim.toLocaleDateString("pt-BR"),
            filtroUid,
            containerId,
            linhas: [],
            totais: { trabalhadas: 0, prevista: 0, excedenteHoras: 0, valorExtra: 0, valorExtraBruto: 0, valorCompensado: 0, valorFeriados: 0, extrasNormaisLiquidas: 0, horasCompensadas: 0, pendenteResidual: 0, pendenteHoras: 0, diasTrabalhados: 0 }
        };

        for (const uid in batidasPorUsuario) {
            const jornadaSemanal = getJornadaSemanal(uid);
            const valorHoraConfigurado = getValorHoraExtra(uid);
            const processado = processarBatidas(batidasPorUsuario[uid]);
            const tempoTotalDiaMs = processado.tempoTotalDiaMs;
            let totalTrabalhadoHoras = 0, totalPrevistoHoras = 0, totalExcedenteHoras = 0, totalPendenteHoras = 0, totalValorExtra = 0, totalExtrasNormais = 0, totalValorFeriados = 0, diasTrabalhados = 0;
            const detalheDiario = [];
            const cursor = new Date(inicio.getFullYear(), inicio.getMonth(), inicio.getDate());
            const fimLoop = new Date(fim.getFullYear(), fim.getMonth(), fim.getDate());

            while (cursor <= fimLoop) {
                const chaveDia = cursor.toLocaleDateString("pt-BR");
                const diaSemana = cursor.getDay();
                const feriado = ehFeriado(cursor);
                // Em feriados cadastrados, toda hora trabalhada vale R$ 15,00.
                const valorHoraDia = feriado ? 15 : valorHoraConfigurado;
                const cargaDia = feriado ? 0 : Number(jornadaSemanal[diaSemana] || 0);
                const trabalhadoHoras = (tempoTotalDiaMs[chaveDia] || 0) / 3600000;
                let excedenteDia = 0, pendenteDia = 0, valorExtraDia = 0;
                if (trabalhadoHoras > cargaDia) {
                    excedenteDia = trabalhadoHoras - cargaDia;
                    valorExtraDia = excedenteDia * valorHoraDia;
                } else if (trabalhadoHoras < cargaDia) {
                    // Um turno ainda aberto não deve gerar horas pendentes antes da saída.
                    const temTurnoAberto = processado.jornadas.some(j =>
                        new Date(j.dataReferencia).toLocaleDateString("pt-BR") === chaveDia &&
                        j.entrada && !j.saida
                    );
                    if (!temTurnoAberto) pendenteDia = cargaDia - trabalhadoHoras;
                }
                if (trabalhadoHoras > 0) diasTrabalhados++;
                totalTrabalhadoHoras += trabalhadoHoras;
                totalPrevistoHoras += cargaDia;
                totalExcedenteHoras += excedenteDia;
                totalPendenteHoras += pendenteDia;
                totalValorExtra += valorExtraDia;
                if (feriado) totalValorFeriados += valorExtraDia;
                else totalExtrasNormais += excedenteDia;

                if (trabalhadoHoras > 0 || cargaDia > 0) {
                    const jornadasDoDia = processado.jornadas.filter(j => new Date(j.dataReferencia).toLocaleDateString("pt-BR") === chaveDia);
                    const pares = jornadasDoDia.map(j => ({
                        entrada: j.entrada?.data ? new Date(j.entrada.data).toLocaleTimeString("pt-BR",{hour:"2-digit",minute:"2-digit"}) : "--:--",
                        saida: j.saida?.data ? new Date(j.saida.data).toLocaleTimeString("pt-BR",{hour:"2-digit",minute:"2-digit"}) : "--:--"
                    }));
                    detalheDiario.push({data:chaveDia,diaSemana:DIAS_SEMANA_ABREV[diaSemana],feriado,trabalhadoHoras,cargaDia,excedenteDia,pendenteDia,valorExtraDia,pares});
                }
                cursor.setDate(cursor.getDate() + 1);
            }

            // Abate pendências somente das horas extras de dias normais; feriados ficam protegidos.
            const horasCompensadas = Math.min(totalExtrasNormais, totalPendenteHoras);
            const pendenteResidual = Math.max(0, totalPendenteHoras - horasCompensadas);
            const extrasNormaisLiquidas = Math.max(0, totalExtrasNormais - totalPendenteHoras);
            const valorExtraBruto = totalValorExtra;
            const valorCompensado = horasCompensadas * valorHoraConfigurado;
            const valorExtraFinal = Math.max(0, valorExtraBruto - totalValorFeriados - valorCompensado) + totalValorFeriados;
            const nome = usuariosMap[uid] || "Colaborador";
            dadosRelatorioAtual.linhas.push({uid,nome,trabalhadas:totalTrabalhadoHoras,prevista:totalPrevistoHoras,excedente:totalExcedenteHoras,pendente:totalPendenteHoras,extrasNormais:totalExtrasNormais,horasCompensadas,pendenteResidual,extrasNormaisLiquidas,valorCompensado,valorFeriados:totalValorFeriados,valorExtraBruto,valorExtra:valorExtraFinal,diasTrabalhados,detalheDiario});
            dadosRelatorioAtual.totais.horasCompensadas += horasCompensadas;
            dadosRelatorioAtual.totais.pendenteResidual += pendenteResidual;
            dadosRelatorioAtual.totais.extrasNormaisLiquidas += extrasNormaisLiquidas;
            dadosRelatorioAtual.totais.valorFeriados += totalValorFeriados;
            dadosRelatorioAtual.totais.valorCompensado += valorCompensado;
            dadosRelatorioAtual.totais.valorExtraBruto += valorExtraBruto;
            dadosRelatorioAtual.totais.trabalhadas += totalTrabalhadoHoras;
            dadosRelatorioAtual.totais.prevista += totalPrevistoHoras;
            dadosRelatorioAtual.totais.excedenteHoras += totalExcedenteHoras;
            dadosRelatorioAtual.totais.pendenteHoras += totalPendenteHoras;
            dadosRelatorioAtual.totais.valorExtra += valorExtraFinal;
            dadosRelatorioAtual.totais.diasTrabalhados += diasTrabalhados;
        }

        if (!dadosRelatorioAtual.linhas.length) {
            container.innerHTML = '<p style="color:var(--text-muted);">Nenhum colaborador encontrado para os filtros selecionados.</p>';
            return false;
        }

        renderizarRelatorio(containerId);
        document.getElementById("btnExportarPDF").style.display = "inline-flex";
        document.getElementById("btnExportarCSV").style.display = "inline-flex";
        const btnImagem = document.getElementById("btnExportarImagem");
        if (btnImagem) btnImagem.style.display = "inline-flex";
        return true;
    } catch (erro) {
        console.error("Erro ao gerar relatório:", erro);
        container.innerHTML = '<p style="color:var(--danger-color);">Não foi possível gerar o relatório.</p>';
        showToast("Erro ao gerar relatório.", "erro");
        return false;
    }
}

function obterAgoraSaoPaulo() {
    const partes = new Intl.DateTimeFormat("en-US", {
        timeZone: "America/Sao_Paulo",
        year: "numeric", month: "2-digit", day: "2-digit",
        hour: "2-digit", minute: "2-digit", second: "2-digit",
        hourCycle: "h23"
    }).formatToParts(new Date());
    const valores = Object.fromEntries(partes.map(parte => [parte.type, parte.value]));
    return {
        data: new Date(Number(valores.year), Number(valores.month) - 1, Number(valores.day)),
        hora: Number(valores.hour)
    };
}

function obterDataISOlocal(data) {
    const ano = data.getFullYear();
    const mes = String(data.getMonth() + 1).padStart(2, "0");
    const dia = String(data.getDate()).padStart(2, "0");
    return `${ano}-${mes}-${dia}`;
}

function obterDataISOemSaoPaulo(data) {
    const partes = new Intl.DateTimeFormat("en-CA", {
        timeZone: "America/Sao_Paulo",
        year: "numeric", month: "2-digit", day: "2-digit"
    }).formatToParts(data);
    const valores = Object.fromEntries(partes.map(parte => [parte.type, parte.value]));
    return `${valores.year}-${valores.month}-${valores.day}`;
}

async function existeUltimaSaidaNoDomingo(uid, dataDomingoISO) {
    const consulta = query(collection(db, "batidas"), where("uid", "==", uid));
    const snapshot = await getDocs(consulta);
    const batidasDoDomingo = [];

    snapshot.forEach((docSnap) => {
        const batida = docSnap.data();
        if (batida.data && obterDataISOemSaoPaulo(new Date(batida.data)) === dataDomingoISO) {
            batidasDoDomingo.push(batida);
        }
    });

    batidasDoDomingo.sort((a, b) => new Date(a.data) - new Date(b.data));
    return batidasDoDomingo.length > 0 && batidasDoDomingo[batidasDoDomingo.length - 1].tipo === "Saída";
}

async function carregarRelatorioSemanalColaborador() {
    const secao = document.getElementById("secao-relatorio-semanal");
    const status = document.getElementById("status-relatorio-semanal");
    const container = document.getElementById("container-relatorio-semanal");
    if (!secao || !status || !container || !usuarioLogadoUid || ehAdmin) return;

    secao.style.display = "block";
    const horarioBrasil = obterAgoraSaoPaulo();
    const hojeISO = obterDataISOemSaoPaulo(new Date());
    const hoje = new Date(`${hojeISO}T12:00:00`);
    const diaSemana = hoje.getDay();
    const inicioSemanaAtual = new Date(hoje);
    inicioSemanaAtual.setDate(inicioSemanaAtual.getDate() - ((diaSemana + 6) % 7));

    const domingoComSaida = diaSemana === 0
        ? await existeUltimaSaidaNoDomingo(usuarioLogadoUid, hojeISO)
        : false;
    const liberacaoSegunda = diaSemana === 1 && horarioBrasil.hora < 9;

    if (liberacaoSegunda) {
        secao.dataset.aguardando = "true";
        status.textContent = "O relatório da semana anterior será liberado hoje às 9h.";
        container.innerHTML = "";
        document.getElementById("btnBaixarRelatorioSemanalPDF").style.display = "none";
        document.getElementById("btnBaixarRelatorioSemanalImagem").style.display = "none";
        return;
    }

    if (diaSemana === 0 && !domingoComSaida) {
        secao.dataset.aguardando = "true";
        status.textContent = "O relatório será liberado automaticamente após o registro da última saída de domingo.";
        container.innerHTML = "";
        document.getElementById("btnBaixarRelatorioSemanalPDF").style.display = "none";
        document.getElementById("btnBaixarRelatorioSemanalImagem").style.display = "none";
        return;
    }

    secao.dataset.aguardando = "false";
    let inicio;
    let fim;
    let mensagemDisponibilidade;

    if (diaSemana === 0 && domingoComSaida) {
        inicio = new Date(inicioSemanaAtual);
        fim = new Date(hoje);
        mensagemDisponibilidade = "disponível após a última saída de domingo";
    } else {
        inicio = new Date(inicioSemanaAtual);
        inicio.setDate(inicio.getDate() - 7);
        fim = new Date(inicioSemanaAtual);
        fim.setDate(fim.getDate() - 1);
        mensagemDisponibilidade = "disponível desde segunda-feira às 9h";
    }

    const inicioISO = obterDataISOlocal(inicio);
    const fimISO = obterDataISOlocal(fim);
    status.textContent = `Período: ${inicio.toLocaleDateString("pt-BR")} a ${fim.toLocaleDateString("pt-BR")} • ${mensagemDisponibilidade}.`;

    const btnPDF = document.getElementById("btnBaixarRelatorioSemanalPDF");
    const btnImagem = document.getElementById("btnBaixarRelatorioSemanalImagem");
    btnPDF.style.display = "none";
    btnImagem.style.display = "none";
    document.getElementById("dataInicioRelatorio").value = inicioISO;
    document.getElementById("dataFimRelatorio").value = fimISO;
    usuariosMap[usuarioLogadoUid] = perfisMap[usuarioLogadoUid]?.nome || usuariosMap[usuarioLogadoUid] || "Meu Relatório";

    const gerado = await gerarRelatorio({ uid: usuarioLogadoUid, containerId: "container-relatorio-semanal" });
    if (gerado) {
        btnPDF.style.display = "inline-flex";
        btnImagem.style.display = "inline-flex";
    }
}

function formatarHorasRelatorio(horas) {
    const sinal = horas < 0 ? "-" : "";
    const valor = Math.abs(horas);
    let h = Math.floor(valor);
    let m = Math.round((valor - h) * 60);
    if (m === 60) { h++; m = 0; }
    return h === 0 ? `${sinal}${m}m` : `${sinal}${h}h${m ? ` ${m}m` : ""}`;
}


function renderizarRelatorioSemanalTela(container, d) {
    const nomeFiltro = d.filtroUid ? (usuariosMap[d.filtroUid] || "Colaborador") : "Todos os colaboradores";
    const totais = d.totais;
    let tela = '<div class="gb-report-screen">';
    tela += '<div class="gb-report-person">' + nomeFiltro + '</div>';
    tela += '<div class="gb-report-metrics">';
    tela += '<div class="gb-metric"><span>Dias</span><strong>' + totais.diasTrabalhados + '</strong></div>';
    tela += '<div class="gb-metric"><span>Trabalhadas</span><strong>' + formatarHorasRelatorio(totais.trabalhadas) + '</strong></div>';
    tela += '<div class="gb-metric"><span>Previstas</span><strong>' + formatarHorasRelatorio(totais.prevista) + '</strong></div>';
    tela += '<div class="gb-metric gb-metric-extra"><span>Extras</span><strong>' + formatarHorasRelatorio(totais.excedenteHoras) + '</strong></div>';
    tela += '<div class="gb-metric gb-metric-pending"><span>Pendentes</span><strong>' + formatarHorasRelatorio(totais.pendenteHoras) + '</strong></div>';
    tela += '<div class="gb-metric"><span>Compensadas</span><strong>' + formatarHorasRelatorio(totais.horasCompensadas) + '</strong></div>';
    tela += '<div class="gb-metric"><span>Abatimento (R$)</span><strong>' + formatarMoeda(totais.valorCompensado) + '</strong></div>';
    tela += '<div class="gb-metric"><span>Extras normais líquidas</span><strong>' + formatarHorasRelatorio(totais.extrasNormaisLiquidas) + '</strong></div>';
    tela += '<div class="gb-metric gb-metric-value"><span>Valor final</span><strong>' + formatarMoeda(totais.valorExtra) + '</strong></div>';
    tela += '</div>';

    for (const l of d.linhas) {
        let cardsDias = "";
        let linhasTabela = "";
        l.detalheDiario.forEach((item) => {
            const pares = item.pares.length ? item.pares : [{ entrada: "--:--", saida: "--:--" }];
            const temEntrada = pares.some((par) => par.entrada && par.entrada !== "--:--");
            const semEntrada = !temEntrada;
            const saldo = item.excedenteDia > 0
                ? "+" + formatarHorasRelatorio(item.excedenteDia)
                : (item.pendenteDia > 0 ? "-" + formatarHorasRelatorio(item.pendenteDia) : "0m");
            const classeSaldo = item.excedenteDia > 0 ? "gb-report-positive" : (item.pendenteDia > 0 ? "gb-report-negative" : "");
            const diaData = item.diaSemana + " " + item.data + (item.feriado ? " • FERIADO" : "");
            let paresCelular = "";
            let paresEntrada = "";
            let paresSaida = "";
            pares.forEach((par) => {
                paresCelular += '<span>' + par.entrada + ' → ' + par.saida + '</span>';
                paresEntrada += '<span class="gb-report-time-pair">' + par.entrada + '</span>';
                paresSaida += '<span class="gb-report-time-pair">' + par.saida + '</span>';
            });
            const seloSemEntrada = semEntrada ? '<span class="gb-no-entry">Sem entrada</span>' : "";
            cardsDias += '<article class="gb-day-card">';
            cardsDias += '<div class="gb-day-card-main">';
            cardsDias += '<strong class="gb-day-date">' + diaData + '</strong>';
            cardsDias += '<div class="gb-day-times">' + paresCelular + '</div>';
            cardsDias += '<div class="gb-day-meta">Trabalhado ' + formatarHorasRelatorio(item.trabalhadoHoras) + ' · Carga ' + formatarHorasRelatorio(item.cargaDia) + '</div>';
            cardsDias += seloSemEntrada;
            cardsDias += '</div>';
            cardsDias += '<div class="gb-day-values"><strong class="gb-day-balance ' + classeSaldo + '">' + saldo + '</strong>';
            cardsDias += '<strong class="gb-day-value">Valor bruto: ' + formatarMoeda(item.valorExtraDia) + '</strong></div></article>';

            linhasTabela += '<tr><td>' + diaData + (semEntrada ? '<br><span class="gb-no-entry">Sem entrada</span>' : '') + '</td>';
            linhasTabela += '<td>' + paresEntrada + '</td><td>' + paresSaida + '</td>';
            linhasTabela += '<td>' + formatarHorasRelatorio(item.trabalhadoHoras) + '</td>';
            linhasTabela += '<td>' + formatarHorasRelatorio(item.cargaDia) + '</td>';
            linhasTabela += '<td class="' + classeSaldo + '">' + saldo + '</td>';
            linhasTabela += '<td class="gb-day-value">' + formatarMoeda(item.valorExtraDia) + '</td></tr>';
        });

        tela += '<div class="gb-report-days-mobile">' + cardsDias + '</div>';
        tela += '<div class="gb-report-table-wrap"><table class="gb-report-table"><thead><tr>';
        tela += '<th>Data</th><th>Entrada</th><th>Saída</th><th>Trabalhado</th><th>Carga</th><th>Saldo</th><th>Valor bruto do dia</th>';
        tela += '</tr></thead><tbody>' + linhasTabela + '</tbody></table></div>';
        tela += '<div class="gb-report-calculated">Valor bruto dos dias (antes da compensação): <strong>' + formatarMoeda(l.valorExtraBruto) + '</strong></div>';
    }

    tela += '<div class="gb-report-total"><strong>TOTAL DO RELATÓRIO</strong><br>';
    tela += 'Dias trabalhados: ' + totais.diasTrabalhados +
        ' • Trabalhadas: ' + formatarHorasRelatorio(totais.trabalhadas) +
        ' • Previstas: ' + formatarHorasRelatorio(totais.prevista) +
        ' • Extras: ' + formatarHorasRelatorio(totais.excedenteHoras) +
        ' • Pendentes: ' + formatarHorasRelatorio(totais.pendenteHoras) +
        ' • Compensadas: ' + formatarHorasRelatorio(totais.horasCompensadas) +
        ' • Pendentes após compensação: ' + formatarHorasRelatorio(totais.pendenteResidual) +
        ' • Extras normais líquidas: ' + formatarHorasRelatorio(totais.extrasNormaisLiquidas) +
        ' • Abatimento: ' + formatarMoeda(totais.valorCompensado) +
        ' • Valor dos feriados: ' + formatarMoeda(totais.valorFeriados) +
        ' • VALOR FINAL: ' + formatarMoeda(totais.valorExtra) + '</div></div>';

    // Cópia visual original, mantida fora da área de leitura para a exportação em imagem.
    // O PDF continua sendo produzido pela função exportarParaPDF existente.
    let exportacao = '<div id="relatorio-exportavel" style="background:#071018;color:#f8fafc;padding:24px;border-radius:16px;border:1px solid rgba(255,157,0,.35);">';
    exportacao += '<div style="text-align:center;margin-bottom:22px;"><h2 style="margin:0;color:#ffb000;">PONTO GOLDS BEER</h2>';
    exportacao += '<div style="margin-top:5px;color:#cbd5e1;font-weight:700;">ESPELHO DE PONTO / RELATÓRIO DE HORAS</div>';
    exportacao += '<div style="margin-top:8px;color:#94a3b8;">' + nomeFiltro + ' • ' + d.inicioStr + ' a ' + d.fimStr + '</div></div>';
    for (const l of d.linhas) {
        exportacao += '<div style="margin-bottom:28px;"><h3 style="color:#ffb000;margin-bottom:10px;">' + l.nome + '</h3>';
        exportacao += '<div style="display:grid;grid-template-columns:repeat(5,1fr);gap:8px;margin-bottom:12px;">';
        exportacao += '<div style="background:#111c26;padding:10px;border-radius:10px;">Dias<br><strong>' + l.diasTrabalhados + '</strong></div>';
        exportacao += '<div style="background:#111c26;padding:10px;border-radius:10px;">Trabalhadas<br><strong>' + formatarHorasRelatorio(l.trabalhadas) + '</strong></div>';
        exportacao += '<div style="background:#111c26;padding:10px;border-radius:10px;">Previstas<br><strong>' + formatarHorasRelatorio(l.prevista) + '</strong></div>';
        exportacao += '<div style="background:#111c26;padding:10px;border-radius:10px;">Extras<br><strong>' + formatarHorasRelatorio(l.excedente) + '</strong></div>';
        exportacao += '<div style="background:#111c26;padding:10px;border-radius:10px;">Pendentes<br><strong>' + formatarHorasRelatorio(l.pendente) + '</strong></div>';
        exportacao += '<div style="background:#111c26;padding:10px;border-radius:10px;">Compensadas<br><strong>' + formatarHorasRelatorio(l.horasCompensadas) + '</strong></div>';
        exportacao += '<div style="background:#111c26;padding:10px;border-radius:10px;">Abatimento<br><strong>' + formatarMoeda(l.valorCompensado) + '</strong></div></div>';
        exportacao += '<div style="overflow-x:auto;"><table style="width:100%;border-collapse:collapse;font-size:13px;"><thead><tr>';
        exportacao += '<th style="text-align:left;padding:9px;border-bottom:1px solid #334155;">Data</th><th>Entrada</th><th>Saída</th><th>Trabalhado</th><th>Carga</th><th>Saldo</th><th>Valor bruto do dia</th></tr></thead><tbody>';
        l.detalheDiario.forEach((item) => {
            const saldo = item.excedenteDia > 0 ? "+" + formatarHorasRelatorio(item.excedenteDia) : (item.pendenteDia > 0 ? "-" + formatarHorasRelatorio(item.pendenteDia) : "0m");
            const pares = item.pares.length ? item.pares : [{ entrada: "--:--", saida: "--:--" }];
            pares.forEach((par, index) => {
                exportacao += '<tr><td style="padding:8px;border-bottom:1px solid #1e293b;">' + (index === 0 ? item.diaSemana + " " + item.data + (item.feriado ? " • FERIADO" : "") : "") + '</td>';
                exportacao += '<td style="text-align:center;padding:8px;border-bottom:1px solid #1e293b;">' + par.entrada + '</td>';
                exportacao += '<td style="text-align:center;padding:8px;border-bottom:1px solid #1e293b;">' + par.saida + '</td>';
                exportacao += '<td style="text-align:center;padding:8px;border-bottom:1px solid #1e293b;">' + (index === 0 ? formatarHorasRelatorio(item.trabalhadoHoras) : "") + '</td>';
                exportacao += '<td style="text-align:center;padding:8px;border-bottom:1px solid #1e293b;">' + (index === 0 ? formatarHorasRelatorio(item.cargaDia) : "") + '</td>';
                exportacao += '<td style="text-align:center;padding:8px;border-bottom:1px solid #1e293b;">' + (index === 0 ? saldo : "") + '</td>';
                exportacao += '<td style="text-align:center;padding:8px;border-bottom:1px solid #1e293b;">' + (index === 0 ? formatarMoeda(item.valorExtraDia) : "") + '</td></tr>';
            });
        });
        exportacao += '</tbody></table></div><div style="text-align:right;margin-top:10px;color:#cbd5e1;">Abatimento: <strong>' + formatarMoeda(l.valorCompensado) + '</strong> • Feriados preservados: <strong>' + formatarMoeda(l.valorFeriados) + '</strong> • Valor final: <strong>' + formatarMoeda(l.valorExtra) + '</strong></div></div>';
    }
    exportacao += '<div style="border-top:1px solid #334155;padding-top:15px;margin-top:10px;"><strong style="color:#ffb000;">TOTAL DO RELATÓRIO</strong><br>';
    exportacao += 'Dias trabalhados: ' + totais.diasTrabalhados + ' • Trabalhadas: ' + formatarHorasRelatorio(totais.trabalhadas) +
        ' • Previstas: ' + formatarHorasRelatorio(totais.prevista) + ' • Extras: ' + formatarHorasRelatorio(totais.excedenteHoras) +
        ' • Pendentes: ' + formatarHorasRelatorio(totais.pendenteHoras) +
        ' • Compensadas: ' + formatarHorasRelatorio(totais.horasCompensadas) +
        ' • Extras normais líquidas: ' + formatarHorasRelatorio(totais.extrasNormaisLiquidas) +
        ' • Valor dos feriados: ' + formatarMoeda(totais.valorFeriados) +
        ' • VALOR FINAL: ' + formatarMoeda(totais.valorExtra);
    exportacao += '</div><div style="display:flex;justify-content:space-between;margin-top:50px;color:#94a3b8;"><span>____________________________<br>Responsável / RH</span><span>____________________________<br>Colaborador (ciente)</span></div></div>';

    container.innerHTML = tela + '<div class="gb-report-export-staging" aria-hidden="true">' + exportacao + '</div>';
}

function renderizarRelatorio(containerId = "container-relatorio") {
    const container = document.getElementById(containerId);
    if (containerId === "container-relatorio-semanal") {
        renderizarRelatorioSemanalTela(container, dadosRelatorioAtual);
        return;
    }
    const d = dadosRelatorioAtual;
    const nomeFiltro = d.filtroUid ? (usuariosMap[d.filtroUid] || "Colaborador") : "Todos os colaboradores";
    let html = `
        <div id="relatorio-exportavel" style="background:#071018;color:#f8fafc;padding:24px;border-radius:16px;border:1px solid rgba(255,157,0,.35);">
            <div style="text-align:center;margin-bottom:22px;">
                <h2 style="margin:0;color:#ffb000;">PONTO GOLDS BEER</h2>
                <div style="margin-top:5px;color:#cbd5e1;font-weight:700;">ESPELHO DE PONTO / RELATÓRIO DE HORAS</div>
                <div style="margin-top:8px;color:#94a3b8;">${nomeFiltro} • ${d.inicioStr} a ${d.fimStr}</div>
            </div>`;
    for (const l of d.linhas) {
        html += `<div style="margin-bottom:28px;">
            <h3 style="color:#ffb000;margin-bottom:10px;">${l.nome}</h3>
            <div style="display:grid;grid-template-columns:repeat(5,1fr);gap:8px;margin-bottom:12px;">
                <div style="background:#111c26;padding:10px;border-radius:10px;">Dias<br><strong>${l.diasTrabalhados}</strong></div>
                <div style="background:#111c26;padding:10px;border-radius:10px;">Trabalhadas<br><strong>${formatarHorasRelatorio(l.trabalhadas)}</strong></div>
                <div style="background:#111c26;padding:10px;border-radius:10px;">Previstas<br><strong>${formatarHorasRelatorio(l.prevista)}</strong></div>
                <div style="background:#111c26;padding:10px;border-radius:10px;">Extras<br><strong>${formatarHorasRelatorio(l.excedente)}</strong></div>
                <div style="background:#111c26;padding:10px;border-radius:10px;">Pendentes<br><strong>${formatarHorasRelatorio(l.pendente)}</strong></div>
                <div style="background:#111c26;padding:10px;border-radius:10px;">Compensadas<br><strong>${formatarHorasRelatorio(l.horasCompensadas)}</strong></div>
                <div style="background:#111c26;padding:10px;border-radius:10px;">Extras normais líquidas<br><strong>${formatarHorasRelatorio(l.extrasNormaisLiquidas)}</strong></div>
            </div>
            <div style="overflow-x:auto;"><table style="width:100%;border-collapse:collapse;font-size:13px;">
            <thead><tr><th style="text-align:left;padding:9px;border-bottom:1px solid #334155;">Data</th><th>Entrada</th><th>Saída</th><th>Trabalhado</th><th>Carga</th><th>Saldo</th><th>Valor bruto do dia</th></tr></thead><tbody>`;
        l.detalheDiario.forEach(item => {
            const saldo = item.excedenteDia > 0 ? `+${formatarHorasRelatorio(item.excedenteDia)}` : (item.pendenteDia > 0 ? `-${formatarHorasRelatorio(item.pendenteDia)}` : "0m");
            const pares = item.pares.length ? item.pares : [{entrada:"--:--",saida:"--:--"}];
            pares.forEach((par,index) => {
                html += `<tr>
                    <td style="padding:8px;border-bottom:1px solid #1e293b;">${index===0 ? item.diaSemana+" "+item.data+(item.feriado?" • FERIADO":"") : ""}</td>
                    <td style="text-align:center;padding:8px;border-bottom:1px solid #1e293b;">${par.entrada}</td>
                    <td style="text-align:center;padding:8px;border-bottom:1px solid #1e293b;">${par.saida}</td>
                    <td style="text-align:center;padding:8px;border-bottom:1px solid #1e293b;">${index===0?formatarHorasRelatorio(item.trabalhadoHoras):""}</td>
                    <td style="text-align:center;padding:8px;border-bottom:1px solid #1e293b;">${index===0?formatarHorasRelatorio(item.cargaDia):""}</td>
                    <td style="text-align:center;padding:8px;border-bottom:1px solid #1e293b;">${index===0?saldo:""}</td>
                    <td style="text-align:center;padding:8px;border-bottom:1px solid #1e293b;">${index===0?formatarMoeda(item.valorExtraDia):""}</td>
                </tr>`;
            });
        });
        html += `</tbody></table></div><div style="text-align:right;margin-top:10px;color:#cbd5e1;">Abatimento por compensação: <strong>${formatarMoeda(l.valorCompensado)}</strong> • Feriados preservados: <strong>${formatarMoeda(l.valorFeriados)}</strong> • Valor final: <strong>${formatarMoeda(l.valorExtra)}</strong></div></div>`;
    }
    html += `<div style="border-top:1px solid #334155;padding-top:15px;margin-top:10px;"><strong style="color:#ffb000;">TOTAL DO RELATÓRIO</strong><br>
        Dias trabalhados: ${d.totais.diasTrabalhados} • Trabalhadas: ${formatarHorasRelatorio(d.totais.trabalhadas)} • Previstas: ${formatarHorasRelatorio(d.totais.prevista)} • Extras: ${formatarHorasRelatorio(d.totais.excedenteHoras)} • Pendentes: ${formatarHorasRelatorio(d.totais.pendenteHoras)} • Compensadas: ${formatarHorasRelatorio(d.totais.horasCompensadas)} • Pendentes após compensação: ${formatarHorasRelatorio(d.totais.pendenteResidual)} • Extras normais líquidas: ${formatarHorasRelatorio(d.totais.extrasNormaisLiquidas)} • Feriados: ${formatarMoeda(d.totais.valorFeriados)} • VALOR FINAL: ${formatarMoeda(d.totais.valorExtra)}
    </div><div style="display:flex;justify-content:space-between;margin-top:50px;color:#94a3b8;"><span>____________________________<br>Responsável / RH</span><span>____________________________<br>Colaborador (ciente)</span></div></div>`;
    container.innerHTML = html;
}

function exportarParaPDF() {
    if (!dadosRelatorioAtual) return showToast("Gere o relatório primeiro.", "erro");
    const { jsPDF } = window.jspdf;
    const docPdf = new jsPDF({orientation:"landscape",unit:"mm",format:"a4"});
    const d = dadosRelatorioAtual;
    const titulo = d.filtroUid ? (usuariosMap[d.filtroUid] || "Colaborador") : "Todos os colaboradores";
    docPdf.setFontSize(18);
    docPdf.text("Ponto Golds Beer — Espelho de Ponto",14,16);
    docPdf.setFontSize(10);
    docPdf.text(`Colaborador: ${titulo}`,14,23);
    docPdf.text(`Período: ${d.inicioStr} a ${d.fimStr}`,14,29);
    const corpo=[];
    d.linhas.forEach(l=>l.detalheDiario.forEach(item=>{
        const pares=item.pares.length?item.pares:[{entrada:"--:--",saida:"--:--"}];
        pares.forEach((par,index)=>corpo.push([
            index===0?item.diaSemana+" "+item.data+(item.feriado?" (Feriado)":""):"",
            par.entrada,par.saida,
            index===0?formatarHorasRelatorio(item.trabalhadoHoras):"",
            index===0?formatarHorasRelatorio(item.cargaDia):"",
            index===0?(item.excedenteDia>0?"+"+formatarHorasRelatorio(item.excedenteDia):item.pendenteDia>0?"-"+formatarHorasRelatorio(item.pendenteDia):"0m"):"",
            index===0?formatarMoeda(item.valorExtraDia):""
        ]));
    }));
    docPdf.autoTable({startY:35,head:[["Data","Entrada","Saída","Trabalhado","Carga","Saldo","Valor bruto do dia"]],body:corpo,theme:"striped",headStyles:{fillColor:[180,115,0]},styles:{fontSize:8,cellPadding:3}});
    let y=docPdf.lastAutoTable.finalY+10;
    docPdf.setFontSize(10);
    docPdf.text(`Dias trabalhados: ${d.totais.diasTrabalhados}   Trabalhadas: ${formatarHorasRelatorio(d.totais.trabalhadas)}   Previstas: ${formatarHorasRelatorio(d.totais.prevista)}   Extras: ${formatarHorasRelatorio(d.totais.excedenteHoras)}   Pendentes: ${formatarHorasRelatorio(d.totais.pendenteHoras)}`,14,y);
    const resumoFinanceiro = `Bruto: ${formatarMoeda(d.totais.valorExtraBruto)} | Abatimento: ${formatarMoeda(d.totais.valorCompensado)} | Feriados preservados: ${formatarMoeda(d.totais.valorFeriados)} | Final: ${formatarMoeda(d.totais.valorExtra)}`;
    const linhasFinanceiras = docPdf.splitTextToSize(resumoFinanceiro, 265);
    docPdf.text(linhasFinanceiras,14,y+7);
    const resumoHoras = `Compensadas: ${formatarHorasRelatorio(d.totais.horasCompensadas)} | Pendentes após compensação: ${formatarHorasRelatorio(d.totais.pendenteResidual)} | Extras normais líquidas: ${formatarHorasRelatorio(d.totais.extrasNormaisLiquidas)}`;
    docPdf.text(docPdf.splitTextToSize(resumoHoras,265),14,y+7+(linhasFinanceiras.length*5));
    docPdf.line(20,y+30,110,y+30); docPdf.text("Responsável / RH",20,y+36);
    docPdf.line(175,y+30,265,y+30); docPdf.text("Colaborador (ciente)",175,y+36);
    const paginas=docPdf.internal.getNumberOfPages();
    for(let i=1;i<=paginas;i++){docPdf.setPage(i);docPdf.setFontSize(8);docPdf.setTextColor(120);docPdf.text(`Página ${i} de ${paginas} — Ponto Golds Beer`,14,200);}
    docPdf.save(`Relatorio_${titulo.replace(/\s+/g,"_")}_${d.inicioStr.replace(/\//g,"-")}_a_${d.fimStr.replace(/\//g,"-")}.pdf`);
}

async function exportarParaImagem() {
    if (!dadosRelatorioAtual) return showToast("Gere o relatório primeiro.", "erro");
    const alvo=document.getElementById(dadosRelatorioAtual.containerId || "container-relatorio").querySelector("#relatorio-exportavel");
    if (!alvo || typeof html2canvas==="undefined") return showToast("Não foi possível preparar a imagem.", "erro");
    try {
        const canvas=await html2canvas(alvo,{scale:2,useCORS:true,backgroundColor:"#071018"});
        const link=document.createElement("a");
        const nome=dadosRelatorioAtual.filtroUid?(usuariosMap[dadosRelatorioAtual.filtroUid]||"Colaborador"):"Todos";
        link.download=`Relatorio_${nome.replace(/\s+/g,"_")}_${dadosRelatorioAtual.inicioStr.replace(/\//g,"-")}_a_${dadosRelatorioAtual.fimStr.replace(/\//g,"-")}.png`;
        link.href=canvas.toDataURL("image/png");
        link.click();
    } catch(e) { console.error(e); showToast("Erro ao gerar a imagem.","erro"); }
}

function exportarParaCSV() {
    if (!dadosRelatorioAtual) return showToast("Gere o relatório primeiro.", "erro");
    const d = dadosRelatorioAtual;

    const linhasCSV = [
        ["Colaborador", "Horas Trabalhadas", "Horas Previstas", "Horas Pendentes Originais", "Horas Extras Brutas", "Horas Compensadas", "Horas Pendentes após Compensação", "Extras Normais Líquidas", "Abatimento (R$)", "Valor Feriados (R$)", "Valor Bruto (R$)", "Valor Final (R$)"]
    ];
    d.linhas.forEach(l => {
        linhasCSV.push([
            l.nome,
            l.trabalhadas.toFixed(2).replace('.', ','),
            l.prevista.toFixed(2).replace('.', ','),
            l.pendente.toFixed(2).replace('.', ','),
            l.excedente.toFixed(2).replace('.', ','),
            l.horasCompensadas.toFixed(2).replace('.', ','),
            l.pendenteResidual.toFixed(2).replace('.', ','),
            l.extrasNormaisLiquidas.toFixed(2).replace('.', ','),
            l.valorCompensado.toFixed(2).replace('.', ','),
            l.valorFeriados.toFixed(2).replace('.', ','),
            l.valorExtraBruto.toFixed(2).replace('.', ','),
            l.valorExtra.toFixed(2).replace('.', ',')
        ]);
    });
    linhasCSV.push([
        "TOTAL GERAL",
        d.totais.trabalhadas.toFixed(2).replace('.', ','),
        d.totais.prevista.toFixed(2).replace('.', ','),
        d.totais.pendenteHoras.toFixed(2).replace('.', ','),
        d.totais.excedenteHoras.toFixed(2).replace('.', ','),
        d.totais.horasCompensadas.toFixed(2).replace('.', ','),
        d.totais.pendenteResidual.toFixed(2).replace('.', ','),
        d.totais.extrasNormaisLiquidas.toFixed(2).replace('.', ','),
        d.totais.valorCompensado.toFixed(2).replace('.', ','),
        d.totais.valorFeriados.toFixed(2).replace('.', ','),
        d.totais.valorExtraBruto.toFixed(2).replace('.', ','),
        d.totais.valorExtra.toFixed(2).replace('.', ',')
    ]);

    const csvConteudo = linhasCSV.map(linha => linha.map(campo => `"${String(campo).replace(/"/g, '""')}"`).join(";")).join("\r\n");
    // BOM para o Excel reconhecer acentuação em UTF-8 corretamente
    const blob = new Blob(["\uFEFF" + csvConteudo], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `Fechamento_${d.inicioStr.replace(/\//g, '-')}_a_${d.fimStr.replace(/\//g, '-')}.csv`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
}
