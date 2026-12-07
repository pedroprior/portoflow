"""Regras físicas do pátio (UC05).

- Uma posição comporta um container.
- Acima da altura 1, só se empilha sobre outro container (não há container "flutuando").
- Só se move ou retira um container que não tenha outro em cima.
"""

from sqlalchemy import select
from sqlalchemy.orm import Session, selectinload

from app.core.constantes import StatusContainer, TipoMovimentacao
from app.core.errors import conflito, nao_encontrado
from app.core.tempo import como_utc
from app.models import Container, Escala, Movimentacao, PosicaoPatio, Usuario
from app.repositories import containers as repo
from app.repositories.base import obter_ou_404


def listar_posicoes(db: Session, somente_livres: bool = False) -> list[dict]:
    posicoes = db.scalars(
        select(PosicaoPatio).order_by(
            PosicaoPatio.bloco, PosicaoPatio.fileira, PosicaoPatio.pilha, PosicaoPatio.altura
        )
    ).all()
    ocupantes = {
        c.posicao_id: c
        for c in db.scalars(
            select(Container)
            .options(
                selectinload(Container.escala).selectinload(Escala.navio),
                selectinload(Container.cliente),
            )
            .where(Container.posicao_id.is_not(None))
        )
    }
    # (bloco, fileira, pilha, altura) -> container, para apoio e conflito em O(1)
    por_endereco = {(p.bloco, p.fileira, p.pilha, p.altura): ocupantes.get(p.id) for p in posicoes}
    saida = []
    for p in posicoes:
        c = ocupantes.get(p.id)
        if somente_livres and (c is not None or not _tem_apoio(p, por_endereco)):
            continue
        saida.append(
            {
                "id": p.id,
                "bloco": p.bloco,
                "fileira": p.fileira,
                "pilha": p.pilha,
                "altura": p.altura,
                "endereco": p.endereco,
                "ocupada": c is not None,
                "container": _ocupante(c, p, por_endereco) if c else None,
            }
        )
    return saida


def _ocupante(c: Container, p: PosicaoPatio, por_endereco: dict) -> dict:
    abaixo = (por_endereco.get((p.bloco, p.fileira, p.pilha, a)) for a in range(1, p.altura))
    return {
        "id": c.id,
        "codigo": c.codigo,
        "bloqueado": c.bloqueado,
        "tamanho": c.tamanho,
        "tipo": c.tipo,
        "cheio": c.cheio,
        "perigoso": c.perigoso,
        "cliente": c.cliente.razao_social,
        "escala_id": c.escala_id,
        "navio": c.escala.navio.nome,
        "etd": c.escala.etd,
        "conflito": any(b is not None and bloqueia(c, b) for b in abaixo),
    }


def _tem_apoio(posicao: PosicaoPatio, por_endereco: dict) -> bool:
    if posicao.altura == 1:
        return True
    return por_endereco.get((posicao.bloco, posicao.fileira, posicao.pilha, posicao.altura - 1)) is not None


def criar_bloco(db: Session, bloco: str, fileiras: int, pilhas: int, alturas: int) -> dict:
    """Abre um bloco novo no pátio (expansão do terminal). Bloco já existente -> 409."""
    if db.scalar(select(PosicaoPatio.id).where(PosicaoPatio.bloco == bloco).limit(1)):
        raise conflito("bloco_existente", f"O bloco {bloco} já existe no pátio")
    db.add_all(
        PosicaoPatio(bloco=bloco, fileira=f, pilha=p, altura=a)
        for f in range(1, fileiras + 1)
        for p in range(1, pilhas + 1)
        for a in range(1, alturas + 1)
    )
    db.commit()
    return {"bloco": bloco, "posicoes": fileiras * pilhas * alturas}


def travar_pilhas(db: Session, *posicoes: PosicaoPatio | None) -> None:
    """Trava (FOR UPDATE) as posições das pilhas envolvidas, sempre na mesma ordem.

    Sem isso, duas operações simultâneas na mesma pilha validam sobre a mesma foto do
    banco e as duas gravam: ex. um gate-in empilha sobre um container que, ao mesmo tempo,
    está sendo movido dali, e o novo fica "flutuando" (achado pela simulação com robôs).
    """
    for bloco, fileira, pilha in sorted({(p.bloco, p.fileira, p.pilha) for p in posicoes if p is not None}):
        db.execute(
            select(PosicaoPatio.id)
            .where(PosicaoPatio.bloco == bloco, PosicaoPatio.fileira == fileira, PosicaoPatio.pilha == pilha)
            .with_for_update()
        )


def tem_container_acima(db: Session, posicao: PosicaoPatio) -> bool:
    acima = repo.posicao_vizinha(db, posicao, +1)
    return acima is not None and repo.ocupante(db, acima.id) is not None


def validar_destino(db: Session, destino: PosicaoPatio, container_id: int | None = None) -> None:
    if repo.ocupante(db, destino.id) is not None:
        raise conflito("posicao_ocupada", f"A posição {destino.endereco} já está ocupada")
    if destino.altura > 1:
        abaixo = repo.posicao_vizinha(db, destino, -1)
        apoio = repo.ocupante(db, abaixo.id) if abaixo else None
        if apoio is None or apoio.id == container_id:
            raise conflito("sem_apoio", f"Não há container embaixo da posição {destino.endereco}")


def sugerir_posicao(db: Session, container: Container | None = None) -> PosicaoPatio | None:
    """Melhor posição livre e com apoio para o container (heurística de empilhamento).

    O objetivo é evitar remanejamentos: cada container posto em cima de outro que
    sai antes obriga a tirá-lo do caminho na hora da saída. A previsão de saída
    é o ETD da escala (navio) do container. Critérios, em ordem:

    1. Penalidade: tamanho diferente do de baixo (20' sobre 40' ou o contrário)
       pesa mais; depois, ficar em cima de qualquer container da pilha que sai antes.
    2. Altura: prefere o chão, depois o 2º nível e assim por diante.
    3. Mesma escala embaixo é bônus: sobem juntos no mesmo navio.
    4. Endereço (bloco, fileira, pilha), para a sugestão ser determinística.

    Sem container (ou com chão livre), cai no critério antigo: o chão mais próximo.
    """
    posicoes = db.scalars(select(PosicaoPatio)).all()
    ocupantes = {
        c.posicao_id: c
        for c in db.scalars(
            select(Container).options(selectinload(Container.escala)).where(Container.posicao_id.is_not(None))
        )
    }
    por_coordenada = {(p.bloco, p.fileira, p.pilha, p.altura): p for p in posicoes}

    melhor, melhor_chave = None, None
    for p in posicoes:
        if p.id in ocupantes:
            continue
        pilha_abaixo = []  # do chão até logo abaixo de p
        for altura in range(1, p.altura):
            apoio = por_coordenada.get((p.bloco, p.fileira, p.pilha, altura))
            ocupante = ocupantes.get(apoio.id) if apoio else None
            if ocupante is None:
                break
            pilha_abaixo.append(ocupante)
        if len(pilha_abaixo) != p.altura - 1:
            continue  # sem apoio: não dá para empilhar
        chave = (
            _penalidade(container, pilha_abaixo),
            p.altura,
            _bonus(container, pilha_abaixo),
            p.bloco,
            p.fileira,
            p.pilha,
        )
        if melhor_chave is None or chave < melhor_chave:
            melhor, melhor_chave = p, chave
    return melhor


def _penalidade(container: Container | None, pilha_abaixo: list[Container]) -> int:
    if container is None or not pilha_abaixo:
        return 0
    if pilha_abaixo[-1].tamanho != container.tamanho:
        return 2
    if any(bloqueia(container, c) for c in pilha_abaixo):
        return 1
    return 0


def _bonus(container: Container | None, pilha_abaixo: list[Container]) -> int:
    """Menor é melhor (entra na chave de ordenação): -1 quando o de baixo é da mesma escala."""
    if container is None or not pilha_abaixo:
        return 0
    return -1 if pilha_abaixo[-1].escala_id == container.escala_id else 0


def bloqueia(em_cima: Container, embaixo: Container) -> bool:
    """True se `em_cima` vai atrapalhar a saída de `embaixo` (o de baixo sai antes)."""
    if em_cima.escala_id == embaixo.escala_id:
        return False
    return como_utc(embaixo.escala.etd) < como_utc(em_cima.escala.etd)


def movimentar(db: Session, operador: Usuario, container_id: int, posicao_id: int) -> Container:
    container = obter_ou_404(db, Container, container_id, "Container")
    if container.status != StatusContainer.NO_PATIO or container.posicao is None:
        raise conflito("fora_do_patio", "Só é possível movimentar container que está no pátio")
    destino = db.get(PosicaoPatio, posicao_id)
    if destino is None:
        raise nao_encontrado("Posição não encontrada")
    origem = container.posicao
    if destino.id == origem.id:
        raise conflito("mesma_posicao", "O container já está nesta posição")
    travar_pilhas(db, origem, destino)
    if tem_container_acima(db, origem):
        raise conflito("container_por_baixo", "Há outro container em cima deste")
    validar_destino(db, destino, container.id)

    container.posicao_id = destino.id
    db.add(
        Movimentacao(
            container_id=container.id,
            tipo=TipoMovimentacao.REMOCAO,
            origem_id=origem.id,
            destino_id=destino.id,
            usuario_id=operador.id,
        )
    )
    db.commit()
    db.refresh(container)
    return container
