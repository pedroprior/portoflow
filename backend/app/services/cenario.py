"""Cenário "Escala Santos": o pátio com as dimensões de um terminal de contêineres de Santos.

A simulação normal começa com um terminal regional e cresce por fases. Este cenário pula
direto para o tamanho real: um terminal do porte da BTP (Brasil Terminal Portuário, ~490 mil m²,
1,5 milhão de TEU/ano) com cais de 1.100 m (como o da DP World Santos) e o pátio dividido em
blocos de RTG com as medidas usadas nos terminais da cidade.

Bloco de RTG: 6 fileiras de largura (a faixa do caminhão fica sob o pórtico), 20 pilhas de
40' de comprimento (~270 m) e 5 de altura = 600 posições. 30 blocos = 18.000 posições,
~36 mil TEU de capacidade estática (o Tecon Santos tinha 43-52 mil TEU estáticos).

Números do porto (Autoridade Portuária de Santos, 2025): 186,4 Mt, 5,9 milhões de TEU,
5,7 mil atracações. Caminhões: até 13-14 mil por dia no pico da safra (Setcesp / SPA).
"""

import random
import string
from datetime import timedelta
from decimal import Decimal

from sqlalchemy import func, insert, select
from sqlalchemy.orm import Session

from app.core.constantes import ALTURA_MAXIMA, StatusContainer, StatusEscala, TipoMovimentacao
from app.core.errors import conflito
from app.core.tempo import agora_utc, como_utc
from app.models import Cliente, Container, Escala, Movimentacao, Navio, PosicaoPatio, Usuario
from app.services.iso6346 import completar

# Bloco de RTG de Santos (fileira = largura, pilha = 40' de comprimento)
BLOCO_SANTOS = {"fileiras": 6, "pilhas": 20, "alturas": ALTURA_MAXIMA}
BLOCOS_SANTOS = 30  # 3 colunas x 10 linhas paralelas ao cais
OCUPACAO_INICIAL_SANTOS = 70  # % do pátio já cheio ao aplicar: o mapa e o 3D começam com o porto movimentado

TERMINAL = {
    "nome": "Terminal tipo Santos (porte BTP)",
    "area_m2": 490_000,
    "cais_m": 1_100,
    "bercos": 3,
    "capacidade_teu_ano": 1_500_000,
    "blocos": BLOCOS_SANTOS,
    "bloco": BLOCO_SANTOS,
    "colunas": 3,
    "ocupacao_inicial_pct": OCUPACAO_INICIAL_SANTOS,
}

ANO_REFERENCIA = 2025
REFERENCIA = {
    "toneladas_ano": 186_400_000,
    "teu_ano": 5_900_000,
    "atracacoes_ano": 5_700,
    "caminhoes_dia_pico": 13_000,
    "teu_por_container": 1.6,  # estimativa: mistura de 20' e 40'
}


def _por_dia(valor_ano: float) -> int:
    return round(valor_ano / 365)


def referencia_santos() -> dict:
    teu_dia = _por_dia(REFERENCIA["teu_ano"])
    return {
        "ano": ANO_REFERENCIA,
        **REFERENCIA,
        "teu_dia": teu_dia,
        "containers_dia": round(teu_dia / REFERENCIA["teu_por_container"]),
        "navios_dia": round(REFERENCIA["atracacoes_ano"] / 365, 1),
        "toneladas_dia": _por_dia(REFERENCIA["toneladas_ano"]),
        "teu_minuto": round(REFERENCIA["teu_ano"] / 365 / 1440, 1),
    }


def _dimensoes_blocos(db: Session) -> dict[str, tuple[int, int, int]]:
    linhas = db.execute(
        select(
            PosicaoPatio.bloco,
            func.max(PosicaoPatio.fileira),
            func.max(PosicaoPatio.pilha),
            func.max(PosicaoPatio.altura),
        ).group_by(PosicaoPatio.bloco)
    ).all()
    return {bloco: (f, p, a) for bloco, f, p, a in linhas}


def _e_bloco_santos(dim: tuple[int, int, int]) -> bool:
    return dim == (BLOCO_SANTOS["fileiras"], BLOCO_SANTOS["pilhas"], BLOCO_SANTOS["alturas"])


def nome_bloco(indice: int) -> str:
    """0 -> A, 25 -> Z, 26 -> AA ... (mesma regra do simulador)."""
    letras = ""
    indice += 1
    while indice:
        indice, resto = divmod(indice - 1, 26)
        letras = chr(65 + resto) + letras
    return letras


def obter(db: Session) -> dict:
    dims = _dimensoes_blocos(db)
    santos = sorted((b for b, d in dims.items() if _e_bloco_santos(d)), key=lambda b: (len(b), b))
    return {
        "cenario": "santos" if len(santos) >= BLOCOS_SANTOS else "crescente",
        "blocos_santos": santos,
        "blocos_total": len(dims),
        "terminal": TERMINAL,
        "referencia": referencia_santos(),
    }


def aplicar_santos(db: Session, usuario: Usuario, ocupacao_pct: int = OCUPACAO_INICIAL_SANTOS) -> dict:
    """Abre os blocos que faltam para o pátio ter as dimensões do terminal de Santos e enche o pátio
    até `ocupacao_pct` (0 = deixa vazio). Idempotente: não repete blocos nem passa da ocupação pedida."""
    dims = _dimensoes_blocos(db)
    faltam = BLOCOS_SANTOS - sum(1 for d in dims.values() if _e_bloco_santos(d))
    novos, indice = [], 0
    while len(novos) < faltam:
        nome = nome_bloco(indice)
        indice += 1
        if nome not in dims:
            novos.append(nome)
    if novos:
        db.execute(
            insert(PosicaoPatio),
            [
                {"bloco": b, "fileira": f, "pilha": p, "altura": a}
                for b in novos
                for f in range(1, BLOCO_SANTOS["fileiras"] + 1)
                for p in range(1, BLOCO_SANTOS["pilhas"] + 1)
                for a in range(1, BLOCO_SANTOS["alturas"] + 1)
            ],
        )
        db.commit()
    carga = encher(db, usuario, ocupacao_pct) if ocupacao_pct else None
    return {**obter(db), "blocos_abertos": novos, "carga_inicial": carga}


# --- carga inicial: começar a simulação com o pátio já cheio -----------------

ESCALAS_MINIMAS = 6  # navios diferentes no pátio, para o empilhamento por ETD fazer sentido


def _escalas_abertas(db: Session, agora) -> list[Escala]:
    return [
        e
        for e in db.scalars(select(Escala).where(Escala.ativo.is_(True), Escala.status != StatusEscala.ENCERRADA))
        if como_utc(e.etd) > agora
    ]


def _garantir_escalas(db: Session, agora) -> list[Escala]:
    """Escalas futuras para os containers da carga inicial; programa novas nos navios que existem."""
    escalas = _escalas_abertas(db, agora)
    navios = db.scalars(select(Navio).where(Navio.ativo.is_(True)).order_by(Navio.id)).all()
    if not navios:
        raise conflito("sem_navios", "Cadastre ao menos um navio antes de encher o pátio")
    usadas = {(e.navio_id, e.viagem) for e in db.scalars(select(Escala))}
    n = 0
    while len(escalas) < ESCALAS_MINIMAS:
        n += 1
        navio = navios[n % len(navios)]
        viagem = f"PC{n:03d}"
        if (navio.id, viagem) in usadas:
            continue
        eta = agora + timedelta(hours=6 * n)
        escala = Escala(navio_id=navio.id, viagem=viagem, eta=eta, etd=eta + timedelta(hours=20))
        db.add(escala)
        escalas.append(escala)
    db.flush()
    return escalas


def _codigos(db: Session, quantidade: int) -> list[str]:
    existentes = set(db.scalars(select(Container.codigo)))
    codigos: set[str] = set()
    while len(codigos) < quantidade:
        dono = "".join(random.choices(string.ascii_uppercase, k=3)) + "U"
        codigo = completar(f"{dono}{random.randrange(10**6):06d}")
        if codigo not in existentes:
            codigos.add(codigo)
    return list(codigos)


def encher(db: Session, usuario: Usuario, ocupacao_pct: int) -> dict:
    """Põe containers no pátio até a ocupação pedida, como se tivessem passado pelo portão.

    Alturas variadas por pilha (média = ocupação), sempre com apoio embaixo, e em cada pilha
    quem sai antes (ETD menor) fica em cima: o pátio começa arrumado, sem conflito de
    empilhamento, e a simulação mostra a bagunça (ou não) que a operação cria a partir daí.
    """
    agora = agora_utc()
    posicoes = db.scalars(select(PosicaoPatio)).all()
    ocupadas = set(db.scalars(select(Container.posicao_id).where(Container.posicao_id.is_not(None))))
    total = len(posicoes)
    faltam = round(total * ocupacao_pct / 100) - len(ocupadas)
    if faltam <= 0:
        return {"inseridos": 0, "ocupacao_pct": round(100 * len(ocupadas) / total, 1) if total else 0.0}
    clientes = db.scalars(select(Cliente.id).where(Cliente.ativo.is_(True))).all()
    if not clientes:
        raise conflito("sem_clientes", "Cadastre ao menos um cliente antes de encher o pátio")
    escalas = _garantir_escalas(db, agora)

    # Pilhas: posições livres acima do topo atual, de baixo para cima
    pilhas: dict[tuple, list[PosicaoPatio]] = {}
    for p in sorted(posicoes, key=lambda p: p.altura):
        pilhas.setdefault((p.bloco, p.fileira, p.pilha), []).append(p)
    livres = {}
    for chave, coluna in pilhas.items():
        topo = max((p.altura for p in coluna if p.id in ocupadas), default=0)
        if all(p.id in ocupadas for p in coluna if p.altura <= topo):  # sem buraco embaixo
            livres[chave] = [p for p in coluna if p.altura > topo]
    chaves = list(livres)
    if not chaves:
        raise conflito("patio_cheio", "Não há posição livre no pátio")

    # Quantos containers cada pilha recebe: média = o que falta, com variação de ±1,5
    media = faltam / len(chaves)
    quanto = {k: max(0, min(len(livres[k]), round(media + random.uniform(-1.5, 1.5)))) for k in chaves}
    diferenca = faltam - sum(quanto.values())
    while diferenca:
        k = random.choice(chaves)
        passo = 1 if diferenca > 0 else -1
        if 0 <= quanto[k] + passo <= len(livres[k]):
            quanto[k] += passo
            diferenca -= passo
        if all(quanto[c] == len(livres[c]) for c in chaves) and diferenca > 0:
            break  # pátio lotado antes da meta

    codigos = iter(_codigos(db, sum(quanto.values())))
    novos = []
    for k in chaves:
        if not quanto[k]:
            continue
        # embaixo quem sai por último; mesma escala tende a ficar junta (sobem juntos no navio)
        da_pilha = sorted(random.choices(escalas, k=quanto[k]), key=lambda e: como_utc(e.etd), reverse=True)
        for posicao, escala in zip(livres[k], da_pilha):
            novos.append(
                Container(
                    codigo=next(codigos),
                    tamanho=random.choice([20, 20, 20, 40]),
                    tipo=random.choice(["dry", "dry", "dry", "reefer"]),
                    peso_kg=Decimal(f"{random.uniform(3000, 28000):.2f}"),
                    cheio=random.random() < 0.85,
                    perigoso=random.random() < 0.03,
                    status=StatusContainer.NO_PATIO,
                    posicao_id=posicao.id,
                    cliente_id=random.choice(clientes),
                    escala_id=escala.id,
                )
            )
    db.add_all(novos)
    db.flush()
    db.execute(
        insert(Movimentacao),
        [
            {
                "container_id": c.id,
                "tipo": TipoMovimentacao.GATE_IN,
                "destino_id": c.posicao_id,
                "usuario_id": usuario.id,
                "observacao": "Carga inicial da simulação",
            }
            for c in novos
        ],
    )
    db.commit()
    return {"inseridos": len(novos), "ocupacao_pct": round(100 * (len(ocupadas) + len(novos)) / total, 1)}
