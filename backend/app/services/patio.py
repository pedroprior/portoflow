"""Regras físicas do pátio (UC05).

- Uma posição comporta um container.
- Acima da altura 1, só se empilha sobre outro container (não há container "flutuando").
- Só se move ou retira um container que não tenha outro em cima.
"""

import heapq
from types import SimpleNamespace

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.constantes import StatusContainer, TipoMovimentacao
from app.core.errors import conflito, nao_encontrado
from app.core.tempo import como_utc
from app.models import Cliente, Container, Escala, Movimentacao, Navio, PosicaoPatio, Usuario
from app.repositories import containers as repo
from app.repositories.base import obter_ou_404


def listar_posicoes(db: Session, somente_livres: bool = False, bloco: str | None = None) -> list[dict]:
    """Posições do pátio com o ocupante. Lê tuplas, não objetos ORM: o pátio de Santos tem
    18 mil posições e o mapa 3D pede a lista inteira a cada poucos segundos."""
    consulta = select(
        PosicaoPatio.id, PosicaoPatio.bloco, PosicaoPatio.fileira, PosicaoPatio.pilha, PosicaoPatio.altura
    ).order_by(PosicaoPatio.bloco, PosicaoPatio.fileira, PosicaoPatio.pilha, PosicaoPatio.altura)
    ocupados = (
        select(
            Container.posicao_id, Container.id, Container.codigo, Container.bloqueado, Container.tamanho,
            Container.tipo, Container.cheio, Container.perigoso, Cliente.razao_social, Container.escala_id,
            Navio.nome, Escala.etd,
        )
        .join(Escala, Container.escala_id == Escala.id)
        .join(Navio, Escala.navio_id == Navio.id)
        .join(Cliente, Container.cliente_id == Cliente.id)
        .where(Container.posicao_id.is_not(None))
    )
    if bloco is not None:  # pátio em escala Santos: filtrar evita trazer tudo
        consulta = consulta.where(PosicaoPatio.bloco == bloco)
        ocupados = ocupados.join(PosicaoPatio, Container.posicao_id == PosicaoPatio.id).where(
            PosicaoPatio.bloco == bloco
        )
    posicoes = db.execute(consulta).all()
    escalas: dict[int, SimpleNamespace] = {}
    ocupantes = {}
    for pos_id, cid, codigo, bloqueado, tamanho, tipo, cheio, perigoso, cliente, escala_id, navio, etd in db.execute(
        ocupados
    ):
        escala = escalas.setdefault(escala_id, SimpleNamespace(etd=etd))
        ocupantes[pos_id] = SimpleNamespace(
            id=cid, codigo=codigo, bloqueado=bloqueado, tamanho=tamanho, tipo=tipo, cheio=cheio,
            perigoso=perigoso, cliente=cliente, escala_id=escala_id, navio=navio, escala=escala,
        )
    # (bloco, fileira, pilha, altura) -> container, para apoio e conflito em O(1)
    por_endereco = {(b, f, pi, a): ocupantes.get(pid) for pid, b, f, pi, a in posicoes}
    saida = []
    for pid, b, f, pi, a in posicoes:
        c = ocupantes.get(pid)
        if somente_livres and (c is not None or (a > 1 and por_endereco.get((b, f, pi, a - 1)) is None)):
            continue
        conflito_ = False
        if c is not None:
            abaixo = (por_endereco.get((b, f, pi, n)) for n in range(1, a))
            conflito_ = any(x is not None and bloqueia(c, x) for x in abaixo)
        saida.append(
            {
                "id": pid,
                "bloco": b,
                "fileira": f,
                "pilha": pi,
                "altura": a,
                "endereco": f"{b}-{f:02d}-{pi:02d}-{a}",
                "ocupada": c is not None,
                "container": (
                    {
                        "id": c.id,
                        "codigo": c.codigo,
                        "bloqueado": c.bloqueado,
                        "tamanho": c.tamanho,
                        "tipo": c.tipo,
                        "cheio": c.cheio,
                        "perigoso": c.perigoso,
                        "cliente": c.cliente,
                        "escala_id": c.escala_id,
                        "navio": c.navio,
                        "etd": c.escala.etd,
                        "conflito": conflito_,
                    }
                    if c
                    else None
                ),
            }
        )
    return saida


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


def tentar_travar_pilha(db: Session, posicao: PosicaoPatio) -> bool:
    """Trava a pilha se ninguém estiver nela agora (SKIP LOCKED); False = outro caminhão está usando.

    Gate-ins simultâneos recebem as mesmas melhores posições: em vez de todos esperarem na fila
    da mesma pilha, cada um pula a que está travada e fica com a próxima da lista.
    """
    travadas = db.execute(
        select(PosicaoPatio.id)
        .where(
            PosicaoPatio.bloco == posicao.bloco,
            PosicaoPatio.fileira == posicao.fileira,
            PosicaoPatio.pilha == posicao.pilha,
        )
        .with_for_update(skip_locked=True)
    ).all()
    return bool(travadas)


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
    melhores = candidatos_posicao(db, container, limite=1)
    return melhores[0] if melhores else None


def candidatos_posicao(db: Session, container: Container | None = None, limite: int = 20) -> list[PosicaoPatio]:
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
    # Tuplas leves em vez de objetos ORM: no pátio de Santos são 18 mil posições e mais de
    # 12 mil containers, e esta conta roda a cada gate-in.
    posicoes = db.execute(
        select(PosicaoPatio.id, PosicaoPatio.bloco, PosicaoPatio.fileira, PosicaoPatio.pilha, PosicaoPatio.altura)
    ).all()
    ocupantes = ocupantes_leves(db)
    por_coordenada = {(b, f, pi, a): pid for pid, b, f, pi, a in posicoes}

    chaves = []
    for pid, bloco, fileira, pilha, altura in posicoes:
        if pid in ocupantes:
            continue
        pilha_abaixo = []  # do chão até logo abaixo de p
        for nivel in range(1, altura):
            ocupante = ocupantes.get(por_coordenada.get((bloco, fileira, pilha, nivel)))
            if ocupante is None:
                break
            pilha_abaixo.append(ocupante)
        if len(pilha_abaixo) != altura - 1:
            continue  # sem apoio: não dá para empilhar
        chave = (
            _penalidade(container, pilha_abaixo),
            altura,
            _bonus(container, pilha_abaixo),
            bloco,
            fileira,
            pilha,
        )
        chaves.append((chave, pid))
    return [db.get(PosicaoPatio, pid) for _, pid in heapq.nsmallest(limite, chaves)]


def ocupantes_leves(db: Session) -> dict[int, SimpleNamespace]:
    """posicao_id -> container só com o que a regra de empilhamento usa (escala_id, tamanho, escala.etd)."""
    escalas: dict[int, SimpleNamespace] = {}
    saida = {}
    for posicao_id, escala_id, tamanho, etd in db.execute(
        select(Container.posicao_id, Container.escala_id, Container.tamanho, Escala.etd)
        .join(Escala, Container.escala_id == Escala.id)
        .where(Container.posicao_id.is_not(None))
    ):
        escala = escalas.setdefault(escala_id, SimpleNamespace(etd=etd))
        saida[posicao_id] = SimpleNamespace(escala_id=escala_id, tamanho=tamanho, escala=escala)
    return saida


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
