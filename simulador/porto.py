"""Crescimento do porto ao longo da simulação, inspirado em Santos.

Santos é o maior porto de contêineres da América do Sul: dezenas de armadores,
centenas de exportadores e importadores (café, açúcar, soja, celulose, suco de
laranja, carnes...) e um pátio que cresce em blocos. A simulação começa como um
terminal regional e vai ganhando empresas, navios, pátio e caminhões por fases.

Relógio acelerado: 1 "dia de porto" = SIM_MINUTOS_POR_DIA minutos reais (padrão 1).
As escalas (ETA/ETD) usam esse relógio, então navios chegam e partem durante a demo.

As empresas e os navios gerados são fictícios; os armadores são as linhas que
operam no Brasil, só como texto do campo "armador".
"""

import os
import random
import time
from datetime import timedelta

MINUTOS_POR_DIA = float(os.environ.get("SIM_MINUTOS_POR_DIA") or 1)

# (dia de porto, fase, empresas, navios, robôs simultâneos)
FASES = [
    (0, "Terminal regional", 4, 4, 10),
    (2, "Terminal em expansão", 10, 8, 25),
    (5, "Hub regional", 20, 14, 50),
    (9, "Porto concentrador", 35, 22, 80),
    (14, "Escala Santos", 60, 35, 120),
]

# Botão "Escala Santos" (tela Simulação / POST /simulacao/cenario/santos): o pátio já nasce com
# as dimensões de um terminal de Santos (30 blocos de RTG, 18 mil posições) e a simulação vai
# direto às metas da última fase, com mais robôs. Ritmo real do porto inteiro em 2025:
# ~16 mil TEU/dia, ~15 atracações/dia, até 13 mil caminhões/dia no pico da safra.
SANTOS = {
    "fase": "Escala Santos (pátio real)",
    "empresas": 60,
    "navios": 35,
    "robos": int(os.environ.get("SIM_ROBOS_SANTOS") or 150),
}

_inicio = time.monotonic()


def reiniciar_relogio() -> None:
    global _inicio
    _inicio = time.monotonic()


def dia_atual() -> float:
    return (time.monotonic() - _inicio) / 60 / MINUTOS_POR_DIA


def dias(qtd: float) -> timedelta:
    """Converte dias de porto em tempo real (para ETA/ETD das escalas)."""
    return timedelta(minutes=qtd * MINUTOS_POR_DIA)


def alvo(dia: float, cenario: str = "crescente") -> dict:
    """Metas da fase atual, interpoladas entre as fases para o crescimento ser contínuo."""
    if cenario == "santos":
        return dict(SANTOS)
    for (d0, nome, e0, n0, r0), (d1, _, e1, n1, r1) in zip(FASES, FASES[1:]):
        if dia < d1:
            t = (dia - d0) / (d1 - d0)
            return {
                "fase": nome,
                "empresas": round(e0 + (e1 - e0) * t),
                "navios": round(n0 + (n1 - n0) * t),
                "robos": round(r0 + (r1 - r0) * t),
            }
    _, nome, e, n, r = FASES[-1]
    return {"fase": nome, "empresas": e, "navios": n, "robos": r}


# --- nomes e documentos -------------------------------------------------------

ARMADORES = ["MSC", "Maersk", "CMA CGM", "Hapag-Lloyd", "COSCO", "ONE", "Evergreen", "HMM", "ZIM", "Yang Ming"]
LUGARES = [
    "Santos", "Guarujá", "Bertioga", "Cubatão", "Ilhabela", "Ubatuba", "Paranaguá", "Itajaí", "Vitória",
    "Suape", "Rio Grande", "Salvador", "Pecém", "Manaus", "Montevideo", "Buenos Aires", "Valparaíso",
    "Callao", "Cartagena", "Algeciras", "Roterdã", "Hamburgo", "Antuérpia", "Xangai", "Ningbo",
    "Singapura", "Busan", "Lagos", "Durban", "Houston",
]
CARGAS = [
    "Café", "Açúcar", "Soja", "Celulose", "Suco de Laranja", "Carnes", "Algodão", "Milho",
    "Autopeças", "Químicos", "Máquinas", "Eletrônicos", "Têxtil", "Frutas",
]
ADJETIVOS = [
    "Paulista", "Santista", "Atlântica", "Bandeirante", "do Vale", "Litorânea", "Planalto",
    "Serra do Mar", "Baixada", "Tropical", "Cerrado", "Mogiana",
]
RAMOS = ["Exportadora", "Importadora", "Comércio Exterior", "Trading", "Agroindústria"]


def _dv_cnpj(base: str) -> str:
    for pesos in ([5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2], [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]):
        resto = sum(int(d) * p for d, p in zip(base, pesos)) % 11
        base += "0" if resto < 2 else str(11 - resto)
    return base


def empresa() -> dict:
    """Razão social e CNPJ (com dígitos verificadores válidos) de uma empresa fictícia."""
    carga, adjetivo, ramo = random.choice(CARGAS), random.choice(ADJETIVOS), random.choice(RAMOS)
    tipo = random.choice(["Ltda", "S.A."])
    cnpj = _dv_cnpj(f"{random.randrange(10**8):08d}0001")
    return {"razao_social": f"{ramo} {carga} {adjetivo} {tipo}", "cnpj": cnpj}


def _dv_imo(seis: str) -> str:
    return seis + str(sum(int(d) * (7 - i) for i, d in enumerate(seis)) % 10)


def navio() -> dict:
    """Navio fictício com número IMO válido (dígito verificador)."""
    armador = random.choice(ARMADORES)
    return {
        "nome": f"{armador} {random.choice(LUGARES)}",
        "imo": _dv_imo(f"9{random.randrange(10**5):05d}"),
        "armador": armador,
    }


def nome_bloco(indice: int) -> str:
    """0 -> A, 25 -> Z, 26 -> AA ..."""
    letras = ""
    indice += 1
    while indice:
        indice, resto = divmod(indice - 1, 26)
        letras = chr(65 + resto) + letras
    return letras
