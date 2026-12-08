"""Painel de operação ao vivo (admin): números do pátio e últimas movimentações.

A tela de Simulação consulta este resumo a cada poucos segundos, então ele
precisa ser barato: algumas contagens e as últimas N movimentações.
"""

from datetime import datetime, timedelta

from sqlalchemy import func, select
from sqlalchemy.orm import Session, selectinload

from app.core.constantes import StatusAgendamento, StatusContainer, StatusEscala, TipoMovimentacao
from app.core.tempo import agora_utc, como_utc
from app.models import Agendamento, Cliente, Container, Escala, Movimentacao, Navio, PosicaoPatio
from app.services.patio import bloqueia, ocupantes_leves


def _conflitos_de_empilhamento(db: Session) -> int:
    """Containers em cima de outro que sai antes: cada um é um remanejamento futuro garantido."""
    leves = ocupantes_leves(db)
    enderecos = {
        pid: (b, f, pi, a)
        for pid, b, f, pi, a in db.execute(
            select(PosicaoPatio.id, PosicaoPatio.bloco, PosicaoPatio.fileira, PosicaoPatio.pilha, PosicaoPatio.altura)
        )
        if pid in leves
    }
    ocupantes = {enderecos[pid]: c for pid, c in leves.items()}
    total = 0
    for (bloco, fileira, pilha, altura), c in ocupantes.items():
        abaixo = (ocupantes.get((bloco, fileira, pilha, a)) for a in range(1, altura))
        if any(b is not None and bloqueia(c, b) for b in abaixo):
            total += 1
    return total


def _contar_por_tipo(db: Session, desde: datetime | None = None) -> dict[str, int]:
    consulta = select(Movimentacao.tipo, func.count()).group_by(Movimentacao.tipo)
    if desde is not None:
        consulta = consulta.where(Movimentacao.criado_em >= desde)
    contagem = dict(db.execute(consulta).all())
    return {t.value: contagem.get(t.value, 0) for t in TipoMovimentacao}


def painel(db: Session, limite_eventos: int = 20, agora: datetime | None = None) -> dict:
    agora = como_utc(agora) if agora else agora_utc()
    total_posicoes = db.scalar(select(func.count()).select_from(PosicaoPatio)) or 0
    ocupadas = db.scalar(select(func.count()).where(Container.posicao_id.is_not(None))) or 0
    status = dict(
        db.execute(
            select(Container.status, func.count()).where(Container.ativo.is_(True)).group_by(Container.status)
        ).all()
    )
    bloqueados = db.scalar(
        select(func.count()).where(Container.bloqueado.is_(True), Container.status == StatusContainer.NO_PATIO)
    ) or 0
    teu = db.scalar(
        select(func.coalesce(func.sum(Container.tamanho), 0)).where(Container.posicao_id.is_not(None))
    ) // 20  # 20' = 1 TEU, 40' = 2 TEU
    blocos = db.scalar(select(func.count(func.distinct(PosicaoPatio.bloco)))) or 0
    escalas = dict(
        db.execute(
            select(Escala.status, func.count()).where(Escala.ativo.is_(True)).group_by(Escala.status)
        ).all()
    )
    confirmados = db.scalar(
        select(func.count()).where(Agendamento.status == StatusAgendamento.CONFIRMADO)
    ) or 0

    eventos = db.scalars(
        select(Movimentacao)
        .options(
            selectinload(Movimentacao.container),
            selectinload(Movimentacao.origem),
            selectinload(Movimentacao.destino),
            selectinload(Movimentacao.usuario),
        )
        .order_by(Movimentacao.id.desc())
        .limit(limite_eventos)
    ).all()

    return {
        "gerado_em": agora,
        "patio": {
            "posicoes": total_posicoes,
            "ocupadas": ocupadas,
            "ocupacao_pct": round(100 * ocupadas / total_posicoes, 1) if total_posicoes else 0.0,
            "bloqueados": bloqueados,
            "conflitos_empilhamento": _conflitos_de_empilhamento(db),
            "teu": teu,
            "blocos": blocos,
        },
        "porto": {
            "clientes": db.scalar(select(func.count()).where(Cliente.ativo.is_(True))) or 0,
            "navios": db.scalar(select(func.count()).where(Navio.ativo.is_(True))) or 0,
            "escalas": {s.value: escalas.get(s.value, 0) for s in StatusEscala},
        },
        "containers": {s.value: status.get(s.value, 0) for s in StatusContainer},
        "agendamentos_confirmados": confirmados,
        "movimentacoes_total": _contar_por_tipo(db),
        "movimentacoes_ultimo_minuto": _contar_por_tipo(db, agora - timedelta(minutes=1)),
        "eventos": [
            {
                "id": m.id,
                "tipo": m.tipo,
                "container": m.container.codigo,
                "origem": m.origem.endereco if m.origem else None,
                "destino": m.destino.endereco if m.destino else None,
                "usuario": m.usuario.nome,
                "observacao": m.observacao,
                "criado_em": m.criado_em,
            }
            for m in eventos
        ],
    }
