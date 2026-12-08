"""Robôs de simulação do Portside (Locust).

Cada classe é um tipo de robô; cada "usuário" do Locust é uma instância
rodando em paralelo, usando a API de verdade, com as mesmas regras e travas
que um humano encontraria.

| Robô        | Perfil   | O que faz                                                        |
| ----------- | -------- | ---------------------------------------------------------------- |
| RoboCliente | externo  | agenda entregas e retiradas na janela atual; às vezes cancela    |
| RoboPortao  | operador | atende os agendamentos da janela: gate-in e gate-out; remaneja   |
|             |          | quem está em cima quando o container a sair está por baixo       |
| RoboPatio   | operador | tira containers do topo de pilhas altas e põe no chão livre      |
| RoboAdmin   | admin    | mantém uma janela "agora" aberta, cadastra containers, bloqueia  |
| RoboComercial | admin  | traz empresas e navios, programa escalas, atraca e desatraca,    |
|             |          | e abre blocos novos no pátio quando ele passa de 75%             |

Crescimento (porto.py): o porto começa regional e cresce por fases até
"Escala Santos": mais empresas, navios, containers e robôs a cada dia de porto
(1 dia = SIM_MINUTOS_POR_DIA minutos reais). O formato CrescimentoPorto controla
quantos robôs rodam; escolha-o no painel do Locust (ou rode sem ele, com número fixo).

Respostas 400/404/409 são a regra de negócio barrando a ação (janela lotada,
posição ocupada...). Elas contam como sucesso e aparecem no painel com o nome
"<ação> [409 <codigo>]", para ver quantas vezes cada regra disparou.
Qualquer 5xx, 401/403 ou 422 conta como falha: é bug (no sistema ou no robô).

Escala Santos: o botão na tela Simulação (POST /simulacao/cenario/santos) abre o pátio com as
dimensões de um terminal de Santos. Os robôs percebem pelo GET /simulacao/cenario e vão direto
às metas da última fase (porto.SANTOS), sem esperar o crescimento.

Opções no formulário do Locust (ou por variável de ambiente):
- Velocidade (SIM_VELOCIDADE): x1, x10 ou x100. Os robôs esperam 10 ou 100 vezes menos entre
  as ações, cadastram mais containers por rodada e o porto cresce mais rápido. O teto real é
  a vazão da API: em x100 o Locust mostra onde ela satura.
- Ocupação inicial (SIM_OCUPACAO_INICIAL): % do pátio já cheio ao dar Start (ex.: 70), posto de
  uma vez pela API (POST /simulacao/encher), arrumado por ETD.

Uso (pelo Docker): docker compose --profile simulacao up --build
e abra http://localhost:8089. Para encher o pátio primeiro, rode uma vez
com --exclude-tags retirada.
"""

import logging
import os
import random
import string
import time
from datetime import datetime, timedelta, timezone

import requests
from locust import HttpUser, LoadTestShape, between, events, tag, task

import porto

SENHA_ADMIN = os.environ.get("SEED_SENHA_ADMIN") or "admin"  # padrão = conta de demonstração do seed
SENHA_PADRAO = os.environ.get("SEED_SENHA_PADRAO") or "admin"
ADMIN = "admin@portside.com.br"
OPERADOR = "operador@portside.com.br"
CLIENTES = ["ana@transportesoeste.com.br", "bruno@importadorasul.com.br"]

# Contas das empresas que o RoboComercial traz durante a simulação (compartilhadas entre os robôs)
DOMINIO_SIM = "sim.portside.com.br"
SENHA_ROBOS = "robo-porto-2026"  # a API exige 8+ caracteres para contas criadas pelo admin
CONTAS_CLIENTES = list(CLIENTES)
SENHAS = {email: SENHA_PADRAO for email in CLIENTES}


def registrar_conta(email: str) -> None:
    if email not in SENHAS:
        SENHAS[email] = SENHA_ROBOS
        CONTAS_CLIENTES.append(email)

ESPERADOS = {400, 404, 409}  # regra de negócio barrando a ação: o sistema funcionando
DURACAO_JANELA = timedelta(hours=2)
VAGAS_JANELA = 500  # máximo aceito pela API
TAMANHO_BLOCO = {"fileiras": 8, "pilhas": 6, "alturas": 5}  # 240 posições por bloco novo
BLOCO_SANTOS = {"fileiras": 6, "pilhas": 20, "alturas": 5}  # bloco de RTG de Santos: 600 posições
EXPANDIR_ACIMA_DE = 75  # % de ocupação do pátio


def aguardando_alvo(empresas: int) -> int:
    """Quantos containers a caminho do terminal o admin mantém: cresce com o número de empresas."""
    teto = (2000 if cenario_atual() == "santos" else 600) * min(RITMO["x"], 10)
    return max(60, min(teto, 10 * empresas * min(RITMO["x"], 10)))

log = logging.getLogger("simulador")

# Velocidade da simulação (x1, x10, x100): lida do formulário do Locust no Start
RITMO = {"x": int(os.environ.get("SIM_VELOCIDADE") or 1)}


def ritmo(minimo: float, maximo: float):
    """wait_time que encolhe com a velocidade: x10 = 10 vezes mais ações por robô."""
    return lambda _robo: random.uniform(minimo, maximo) / RITMO["x"]


@events.init_command_line_parser.add_listener
def opcoes_da_simulacao(parser):
    parser.add_argument(
        "--velocidade", choices=["1", "10", "100"], default=os.environ.get("SIM_VELOCIDADE") or "1",
        include_in_web_ui=True, help="Velocidade da simulação: x1, x10 ou x100",
    )
    parser.add_argument(
        "--ocupacao-inicial", type=int, default=int(os.environ.get("SIM_OCUPACAO_INICIAL") or 0),
        include_in_web_ui=True, help="Ocupação inicial do pátio no Start, em porcentagem (0 = como está; ex.: 70)",
    )

_cenario = {"valor": "crescente", "ate": 0.0, "host": None}


def cenario_atual() -> str:
    """'crescente' ou 'santos', lido da API (GET /simulacao/cenario) no máximo a cada 15 s."""
    if _cenario["host"] and time.monotonic() >= _cenario["ate"]:
        _cenario["ate"] = time.monotonic() + 15
        try:
            s = _sessao_admin(_cenario["host"])
            _cenario["valor"] = s.get(f"{_cenario['host']}/simulacao/cenario", timeout=10).json()["cenario"]
        except (requests.RequestException, KeyError, ValueError) as e:
            log.warning("Não consegui ler o cenário: %s", e)
    return _cenario["valor"]


# --- utilidades ---------------------------------------------------------------


def agora() -> datetime:
    return datetime.now(timezone.utc)


def data_api(valor: str) -> datetime:
    """Data da API em UTC. Sem fuso (banco SQLite), vale UTC, como em app/core/tempo.py."""
    data = datetime.fromisoformat(valor.replace("Z", "+00:00"))
    if data.tzinfo is None:
        return data.replace(tzinfo=timezone.utc)
    return data.astimezone(timezone.utc)


def em_andamento(janela: dict, folga: timedelta = timedelta(0)) -> bool:
    return data_api(janela["inicio"]) <= agora() <= data_api(janela["fim"]) - folga


def _valores_iso6346() -> dict[str, int]:
    valores, valor = {}, 10
    for letra in string.ascii_uppercase:
        if valor % 11 == 0:
            valor += 1
        valores[letra] = valor
        valor += 1
    return valores


_VALORES = _valores_iso6346()


def codigo_container() -> str:
    """Código ISO 6346 válido (mesma conta de backend/app/services/iso6346.py)."""
    base = "".join(random.choices(string.ascii_uppercase, k=3)) + "U" + f"{random.randrange(10**6):06d}"
    total = sum((_VALORES[c] if c.isalpha() else int(c)) * 2**i for i, c in enumerate(base))
    return base + str(total % 11 % 10)


def placa() -> str:
    letras = string.ascii_uppercase
    return (
        "".join(random.choices(letras, k=3))
        + random.choice(string.digits)
        + random.choice(letras)
        + "".join(random.choices(string.digits, k=2))
    )


# --- base ---------------------------------------------------------------------


class Robo(HttpUser):
    abstract = True
    email = ""
    ultimo_erro: str | None = None  # código do último 4xx esperado (ex.: container_por_baixo)

    def senha(self) -> str:
        return SENHA_ADMIN if self.email == ADMIN else SENHAS.get(self.email, SENHA_PADRAO)

    def on_start(self):
        self.entrar()

    def entrar(self):
        self.client.headers.pop("Authorization", None)
        r = self.client.post("/auth/login", json={"email": self.email, "senha": self.senha()}, name="login")
        if r.status_code != 200:
            log.error("Login de %s falhou (%s). Confira SEED_SENHA_* no .env.", self.email, r.status_code)
            self.stop()
            return
        self.client.headers["Authorization"] = f"Bearer {r.json()['access_token']}"

    def chamar(self, metodo: str, url: str, nome: str, **kwargs):
        """Faz a requisição e classifica o resultado. Devolve o JSON, ou None se a regra barrou."""
        with self.client.request(metodo, url, name=nome, catch_response=True, **kwargs) as r:
            if r.status_code < 300:
                r.success()
                return r.json() if r.content else {}
            if r.status_code == 401:
                r.success()
                self.entrar()  # token expirou: entra de novo e segue
                return None
            if r.status_code in ESPERADOS:
                try:
                    codigo = r.json()["erro"]["codigo"]
                except (ValueError, KeyError, TypeError):
                    codigo = "?"
                r.request_meta["name"] = f"{nome} [{r.status_code} {codigo}]"
                r.success()
                self.ultimo_erro = codigo
                return None
            r.failure(f"{r.status_code}: {r.text[:300]}")
            return None

    def janela_atual(self) -> dict | None:
        janelas = self.chamar("get", "/janelas", "janelas: listar", params={"com_vaga": "true"}) or []
        abertas = [j for j in janelas if em_andamento(j, folga=timedelta(minutes=1))]
        # Prefere a de mais vagas (a janela grande que o admin da simulação abre)
        return max(abertas, key=lambda j: j["vagas_livres"], default=None)

    def containers(self, status: str) -> list[dict]:
        pagina = self.chamar(
            "get", "/containers", f"containers: listar {status}",
            params={"status": status, "tamanho_pagina": 100},
        )
        return pagina["itens"] if pagina else []


# --- robôs --------------------------------------------------------------------


class RoboCliente(Robo):
    weight = 6
    wait_time = ritmo(1, 3)

    def on_start(self):
        self.email = random.choice(CONTAS_CLIENTES)
        super().on_start()

    @task(1)
    def trocar_de_empresa(self):
        """De vez em quando o robô passa a atender outra empresa (as novas também)."""
        if random.random() < 0.3 and len(CONTAS_CLIENTES) > 1:
            self.email = random.choice(CONTAS_CLIENTES)
            self.entrar()

    def _agendar(self, operacao: str, candidatos: list[dict]):
        if not candidatos:
            return
        janela = self.janela_atual()
        if janela is None:
            return
        escolhido = random.choice(candidatos)
        ids = [escolhido["id"]]
        vinte = [c for c in candidatos if c["tamanho"] == 20 and c["id"] != escolhido["id"]]
        if escolhido["tamanho"] == 20 and vinte and random.random() < 0.3:
            ids.append(random.choice(vinte)["id"])  # caminhão com 2 de 20'
        self.chamar(
            "post", "/agendamentos", f"agendar {operacao}",
            json={
                "janela_id": janela["id"],
                "operacao": operacao,
                "container_ids": ids,
                "placa": placa(),
                "motorista": f"Motorista Robô {random.randint(1, 999)}",
            },
        )

    @task(5)  # mais entregas que retiradas: o pátio enche e o empilhamento entra em jogo
    def agendar_entrega(self):
        self._agendar("entrega", self.containers("aguardando_chegada"))

    @tag("retirada")  # --exclude-tags retirada: só entram containers (enche o pátio rápido)
    @task(1)
    def agendar_retirada(self):
        if random.random() < 0.5:  # retira menos do que entrega: o volume no pátio cresce com o porto
            return
        no_patio = [c for c in self.containers("no_patio") if not c["bloqueado"]]
        self._agendar("retirada", no_patio)

    @task(1)
    def cancelar(self):
        if random.random() > 0.2:
            return
        pagina = self.chamar("get", "/agendamentos/meus", "agendamentos: meus", params={"tamanho_pagina": 20})
        confirmados = [a for a in (pagina or {}).get("itens", []) if a["status"] == "confirmado"]
        if confirmados:
            a = random.choice(confirmados)
            self.chamar("patch", f"/agendamentos/{a['id']}/status", "agendamento: cancelar", json={"status": "cancelado"})


class RoboPortao(Robo):
    weight = 3
    wait_time = ritmo(1, 2)
    email = OPERADOR

    @task
    def atender_caminhao(self):
        pagina = self.chamar(
            "get", "/agendamentos", "agendamentos: confirmados",
            params={"status": "confirmado", "tamanho_pagina": 100},
        )
        da_janela = [a for a in (pagina or {}).get("itens", []) if em_andamento(a["janela"])]
        if not da_janela:
            return
        agendamento = random.choice(da_janela)
        placa_chegada = agendamento["placa"]
        corpo_extra = {}
        if random.random() < 0.1:  # motorista chegou com outro caminhão
            placa_chegada = placa()
            corpo_extra["justificativa"] = "Caminhão substituído (simulação)"
        for c in agendamento["containers"]:
            corpo = {"codigo_container": c["codigo"], "placa": placa_chegada, **corpo_extra}
            if agendamento["operacao"] == "entrega" and c["status"] == "aguardando_chegada":
                self.chamar("post", "/portao/entradas", "portão: gate-in", json=corpo)
            elif agendamento["operacao"] == "retirada" and c["status"] == "no_patio":
                self.ultimo_erro = None
                self.chamar("post", "/portao/saidas", "portão: gate-out", json=corpo)
                if self.ultimo_erro == "container_por_baixo" and self.remanejar(c):
                    self.chamar("post", "/portao/saidas", "portão: gate-out após remanejar", json=corpo)

    def remanejar(self, container: dict) -> bool:
        """Tira do caminho tudo o que está em cima do container. Cada movimento é um remanejamento."""
        pos = container.get("posicao")
        if not pos:
            return False
        posicoes = self.chamar(
            "get", "/patio/posicoes", "pátio: posições do bloco", params={"bloco": pos["bloco"]},
        ) or []
        mesma_pilha = lambda p: (p["bloco"], p["fileira"], p["pilha"]) == (pos["bloco"], pos["fileira"], pos["pilha"])  # noqa: E731
        acima = sorted(
            (p for p in posicoes if mesma_pilha(p) and p["altura"] > pos["altura"] and p["ocupada"]),
            key=lambda p: -p["altura"],
        )
        for p in acima:  # de cima para baixo
            livres = [q for q in self.chamar(
                "get", "/patio/posicoes", "pátio: livres do bloco", params={"livres": "true", "bloco": pos["bloco"]},
            ) or [] if not mesma_pilha(q)]
            if not livres:
                livres = [q for q in self.chamar(
                    "get", "/patio/posicoes", "pátio: livres", params={"livres": "true"},
                ) or [] if not mesma_pilha(q)]
            if not livres:
                return False
            destino = min(livres, key=lambda q: q["altura"])
            feito = self.chamar(
                "post", f"/containers/{p['container']['id']}/movimentacoes", "pátio: REMANEJAMENTO",
                json={"posicao_id": destino["id"]},
            )
            if feito is None:
                return False
        return True


class RoboPatio(Robo):
    weight = 1
    wait_time = ritmo(3, 6)
    email = OPERADOR
    blocos: list[str] = []

    @task
    def baixar_pilha_alta(self):
        """Arrumação: leva o topo da pilha mais alta para um chão livre (pilhas baixas = menos remanejamento).

        Um bloco por vez, como o operador de um RTG: no pátio de Santos são 18 mil posições.
        """
        if not self.blocos or random.random() < 0.01:
            self.blocos = sorted({p["bloco"] for p in self.chamar("get", "/patio/posicoes", "pátio: posições") or []})
        if not self.blocos:
            return
        posicoes = self.chamar(
            "get", "/patio/posicoes", "pátio: posições do bloco", params={"bloco": random.choice(self.blocos)},
        ) or []
        ocupadas = [p for p in posicoes if p["ocupada"]]
        chao_livre = [p for p in posicoes if p["altura"] == 1 and not p["ocupada"]]
        if not ocupadas or not chao_livre:
            return
        topo = max(ocupadas, key=lambda p: p["altura"])
        if topo["altura"] < 3:
            return
        self.chamar(
            "post", f"/containers/{topo['container']['id']}/movimentacoes", "pátio: arrumar",
            json={"posicao_id": random.choice(chao_livre)["id"]},
        )


class RoboAdmin(Robo):
    weight = 1
    fixed_count = 1
    wait_time = ritmo(2, 4)
    email = ADMIN

    @task(2)
    def garantir_janela(self):
        janela = self.janela_atual()
        if janela is None or not em_andamento(janela, folga=timedelta(minutes=15)):
            self.chamar("post", "/janelas", "janelas: criar", json=nova_janela())

    @task(3)
    def cadastrar_containers(self):
        """Containers a caminho do terminal, para navios que ainda não partiram, de qualquer empresa."""
        clientes = [c["id"] for c in self.chamar("get", "/clientes", "clientes: listar") or [] if c["ativo"]]
        escalas = [
            e["id"] for e in self.chamar("get", "/escalas", "escalas: listar") or []
            if e["status"] != "encerrada" and data_api(e["etd"]) > agora()
        ]
        if not clientes or not escalas:
            return
        pagina = self.chamar(
            "get", "/containers", "containers: contar aguardando",
            params={"status": "aguardando_chegada", "tamanho_pagina": 1},
        )
        if pagina is None:
            return
        faltam = aguardando_alvo(len(clientes)) - pagina["total"]
        for _ in range(min(faltam, 15 * RITMO["x"], 300)):
            self.chamar(
                "post", "/containers", "containers: cadastrar",
                json={
                    "codigo": codigo_container(),
                    "tamanho": random.choice([20, 20, 20, 40]),
                    "tipo": random.choice(["dry", "dry", "dry", "reefer"]),
                    "peso_kg": f"{random.uniform(3000, 28000):.2f}",
                    "cheio": random.random() < 0.85,
                    "perigoso": random.random() < 0.05,
                    "cliente_id": random.choice(clientes),
                    "escala_id": random.choice(escalas),
                },
            )

    @task(1)
    def alternar_bloqueio(self):
        no_patio = self.containers("no_patio")
        if not no_patio:
            return
        c = random.choice(no_patio)
        if not c["bloqueado"]:
            if random.random() < 0.3:
                self.chamar("post", f"/containers/{c['id']}/bloqueios", "bloqueio: criar",
                            json={"motivo": "Inspeção aleatória (simulação)"})
            return
        detalhe = self.chamar("get", f"/containers/{c['id']}", "containers: detalhe") or {}
        ativo = next((b for b in detalhe.get("bloqueios", []) if b["liberado_em"] is None), None)
        if ativo:
            self.chamar("delete", f"/containers/{c['id']}/bloqueios/{ativo['id']}", "bloqueio: liberar")


class RoboComercial(Robo):
    """O porto crescendo: empresas, navios e escalas novas, navios atracando e partindo, pátio expandindo."""

    fixed_count = 1
    wait_time = between(3, 5)
    email = ADMIN
    ultimo_dia = -1

    @task
    def crescer(self):
        dia = porto.dia_atual()
        cenario = cenario_atual()
        meta = porto.alvo(dia * RITMO["x"], cenario)  # x10: o porto cresce 10 vezes mais rápido
        lote = 10 if cenario == "santos" else 3  # Santos: chega logo nas metas
        if int(dia) != self.ultimo_dia:
            self.ultimo_dia = int(dia)
            log.info(
                "Dia %d do porto - %s: meta de %d empresas, %d navios, %d robôs",
                int(dia), meta["fase"], meta["empresas"], meta["navios"], meta["robos"],
            )
        self.trazer_empresas(meta["empresas"], lote)
        navios = self.trazer_navios(meta["navios"], lote)
        self.programar_escalas(navios)
        self.expandir_patio(cenario)

    def trazer_empresas(self, meta: int, lote: int = 3):
        ativos = [c for c in self.chamar("get", "/clientes", "clientes: listar") or [] if c["ativo"]]
        for _ in range(min(meta - len(ativos), lote)):  # poucas por rodada: crescimento gradual
            cliente = self.chamar("post", "/clientes", "comercial: nova empresa", json=porto.empresa())
            if cliente:
                email = f"compras{cliente['id']}@{DOMINIO_SIM}"
                conta = self.chamar(
                    "post", "/usuarios", "comercial: conta da empresa",
                    json={
                        "nome": f"Compras {cliente['razao_social']}"[:120],
                        "email": email,
                        "senha": SENHA_ROBOS,
                        "papel": "externo",
                        "cliente_id": cliente["id"],
                    },
                )
                if conta:
                    registrar_conta(email)

    def trazer_navios(self, meta: int, lote: int = 3) -> list[dict]:
        navios = self.chamar("get", "/navios", "navios: listar") or []
        for _ in range(min(meta - len(navios), max(2, lote // 2))):
            novo = self.chamar("post", "/navios", "comercial: novo navio", json=porto.navio())
            if novo:
                navios.append(novo)
        return navios

    def programar_escalas(self, navios: list[dict]):
        """Atraca quem chegou (ETA), desatraca quem partiu (ETD) e programa a próxima viagem de cada navio."""
        com_escala = set()
        for e in self.chamar("get", "/escalas", "escalas: listar") or []:
            if e["status"] == "prevista" and data_api(e["eta"]) <= agora():
                self.chamar("put", f"/escalas/{e['id']}", "escala: atracar", json={"status": "atracada"})
                com_escala.add(e["navio_id"])
            elif e["status"] == "atracada" and data_api(e["etd"]) <= agora():
                self.chamar("put", f"/escalas/{e['id']}", "escala: desatracar", json={"status": "encerrada"})
            elif e["status"] != "encerrada":
                com_escala.add(e["navio_id"])
        for n in navios:
            if n["id"] in com_escala:
                continue
            eta = agora() + porto.dias(random.uniform(0.2, 1.5))
            etd = eta + porto.dias(random.uniform(0.5, 1.5))
            self.chamar(
                "post", "/escalas", "comercial: programar escala",
                json={
                    "navio_id": n["id"],
                    "viagem": f"{random.randint(1, 999):03d}{random.choice('NSEW')}",
                    "eta": eta.isoformat(),
                    "etd": etd.isoformat(),
                },
            )

    def expandir_patio(self, cenario: str = "crescente"):
        painel = self.chamar("get", "/monitor/painel", "monitor: painel", params={"eventos": 1})
        if painel and painel["patio"]["ocupacao_pct"] >= EXPANDIR_ACIMA_DE:
            bloco = porto.nome_bloco(painel["patio"]["blocos"])
            tamanho = BLOCO_SANTOS if cenario == "santos" else TAMANHO_BLOCO
            if self.chamar("post", "/patio/blocos", "comercial: abrir bloco", json={"bloco": bloco, **tamanho}):
                log.info("Pátio com %.0f%%: bloco %s aberto", painel["patio"]["ocupacao_pct"], bloco)


class CrescimentoPorto(LoadTestShape):
    """Quantidade de robôs segue a fase do porto (porto.FASES): de 10 a 120 caminhões e operadores."""

    def tick(self):
        tempo = self.get_run_time()
        opcoes = self.runner.environment.parsed_options if self.runner else None
        limite = getattr(opcoes, "run_time", None)  # -t: o Locust só respeita se o formato ler
        if limite and tempo >= limite:
            return None  # encerra o teste
        cenario = cenario_atual()
        dia = tempo / 60 / porto.MINUTOS_POR_DIA * RITMO["x"]
        return porto.alvo(dia, cenario)["robos"], 10 if cenario == "santos" else 5


def nova_janela() -> dict:
    """Janela grande começando agora: os robôs têm onde agendar e o portão pode atender na hora."""
    inicio = agora() - timedelta(minutes=1)
    return {"inicio": inicio.isoformat(), "fim": (inicio + DURACAO_JANELA).isoformat(), "vagas_total": VAGAS_JANELA}


# --- antes e depois do teste --------------------------------------------------


def _sessao_admin(host: str) -> requests.Session:
    s = requests.Session()
    r = s.post(f"{host}/auth/login", json={"email": ADMIN, "senha": SENHA_ADMIN}, timeout=10)
    r.raise_for_status()
    s.headers["Authorization"] = f"Bearer {r.json()['access_token']}"
    return s


@events.test_start.add_listener
def abrir_janela(environment, **_):
    """Garante uma janela grande cobrindo agora, para os robôs terem onde agendar desde o 1º segundo.

    Também zera o relógio do porto e recupera as contas das empresas de rodadas anteriores.
    """
    porto.reiniciar_relogio()
    _cenario.update(host=environment.host, ate=0.0)
    opcoes = environment.parsed_options
    RITMO["x"] = int(getattr(opcoes, "velocidade", None) or RITMO["x"])
    log.info("Cenário do pátio: %s | velocidade x%d", cenario_atual(), RITMO["x"])
    ocupacao = int(getattr(opcoes, "ocupacao_inicial", 0) or 0)
    if ocupacao > 0:
        try:
            r = _sessao_admin(environment.host).post(
                f"{environment.host}/simulacao/encher", json={"ocupacao_pct": min(ocupacao, 95)}, timeout=600,
            )
            r.raise_for_status()
            log.info("Carga inicial: %d containers postos no pátio, ocupação %.1f%%", r.json()["inseridos"], r.json()["ocupacao_pct"])
        except requests.RequestException as e:
            log.error("Não consegui encher o pátio: %s", e)
    try:
        s = _sessao_admin(environment.host)
        for u in s.get(f"{environment.host}/usuarios", timeout=10).json():
            if u["email"].endswith("@" + DOMINIO_SIM) and u["status"] == "ativo":
                registrar_conta(u["email"])
        janela = nova_janela()
        s.post(f"{environment.host}/janelas", json=janela, timeout=10).raise_for_status()
        log.info("Janela de simulação aberta: %s até %s", janela["inicio"], janela["fim"])
    except requests.RequestException as e:
        log.error("Não consegui abrir a janela de simulação: %s", e)


@events.test_stop.add_listener
def verificar_invariantes(environment, **_):
    """Ao parar, confere pela API se as regras físicas e de vagas continuam de pé."""
    try:
        s = _sessao_admin(environment.host)
        posicoes = s.get(f"{environment.host}/patio/posicoes", timeout=30).json()
        janelas = s.get(f"{environment.host}/janelas", timeout=30).json()
    except requests.RequestException as e:
        log.error("Invariantes: não consegui consultar a API: %s", e)
        return

    problemas = []
    ocupada = {(p["bloco"], p["fileira"], p["pilha"], p["altura"]): p["ocupada"] for p in posicoes}
    for (b, f, pi, a), tem in ocupada.items():
        if tem and a > 1 and not ocupada.get((b, f, pi, a - 1)):
            problemas.append(f"container flutuando em {b}-{f:02d}-{pi:02d}-{a}")
    codigos = [p["container"]["codigo"] for p in posicoes if p["container"]]
    if len(codigos) != len(set(codigos)):
        problemas.append("container em duas posições ao mesmo tempo")
    for j in janelas:
        if not 0 <= j["vagas_livres"] <= j["vagas_total"]:
            problemas.append(f"janela {j['id']} com vagas_livres={j['vagas_livres']} de {j['vagas_total']}")

    if problemas:
        environment.process_exit_code = 1
        log.error("INVARIANTES QUEBRADAS (%d):\n  %s", len(problemas), "\n  ".join(problemas[:50]))
    else:
        log.info("Invariantes OK: %d posições ocupadas, %d janelas conferidas.", len(codigos), len(janelas))
