"""Heurística de alocação: evitar empilhar em cima de quem sai antes (menos remanejamentos)."""

from datetime import datetime, timedelta, timezone

from app.services import monitor, patio


def _pos(posicoes, pilha, altura):
    return next(p for p in posicoes if p.pilha == pilha and p.altura == altura)


def _escala(fab, db, dias_ate_sair: int):
    escala = fab.escala()
    escala.etd = datetime.now(timezone.utc) + timedelta(days=dias_ate_sair)
    db.commit()
    return escala


def _patio_sem_chao(fab, db, escala_pilha1, escala_pilha2, tamanho2=20):
    """2 pilhas com o chão ocupado: só resta empilhar."""
    posicoes = fab.posicoes()
    fab.container(status="no_patio", posicao=_pos(posicoes, 1, 1), escala=escala_pilha1)
    fab.container(status="no_patio", posicao=_pos(posicoes, 2, 1), escala=escala_pilha2, tamanho=tamanho2)
    return posicoes


def test_nao_empilha_em_cima_de_quem_sai_antes(db, fab):
    cedo, tarde = _escala(fab, db, 1), _escala(fab, db, 5)
    _patio_sem_chao(fab, db, escala_pilha1=cedo, escala_pilha2=tarde)
    novo = fab.container(escala=_escala(fab, db, 3))
    # Pilha 1 sai em 1 dia (o novo a bloquearia); pilha 2 sai em 5 dias.
    assert patio.sugerir_posicao(db, novo).endereco == "A-01-02-2"


def test_prefere_a_mesma_escala_embaixo(db, fab):
    a, b = _escala(fab, db, 5), _escala(fab, db, 5)
    _patio_sem_chao(fab, db, escala_pilha1=a, escala_pilha2=b)
    novo = fab.container(escala=b)
    assert patio.sugerir_posicao(db, novo).endereco == "A-01-02-2"


def test_evita_tamanho_diferente_mesmo_que_bloqueie(db, fab):
    cedo, tarde = _escala(fab, db, 1), _escala(fab, db, 5)
    _patio_sem_chao(fab, db, escala_pilha1=cedo, escala_pilha2=tarde, tamanho2=40)
    novo = fab.container(escala=_escala(fab, db, 3))  # 20'
    # Pilha 2 tem um 40' embaixo: pior que bloquear a pilha 1.
    assert patio.sugerir_posicao(db, novo).endereco == "A-01-01-2"


def test_chao_livre_continua_tendo_prioridade(db, fab):
    posicoes = fab.posicoes()
    fab.container(status="no_patio", posicao=_pos(posicoes, 1, 1), escala=_escala(fab, db, 9))
    novo = fab.container(escala=_escala(fab, db, 1))
    assert patio.sugerir_posicao(db, novo).endereco == "A-01-02-1"


def test_painel_conta_conflitos_de_empilhamento(db, fab):
    posicoes = fab.posicoes(pilhas=1)
    fab.container(status="no_patio", posicao=_pos(posicoes, 1, 1), escala=_escala(fab, db, 1))
    fab.container(status="no_patio", posicao=_pos(posicoes, 1, 2), escala=_escala(fab, db, 4))
    resumo = monitor.painel(db)
    assert resumo["patio"]["ocupadas"] == 2
    assert resumo["patio"]["conflitos_empilhamento"] == 1


def test_conflito_conta_a_pilha_inteira_nao_so_o_vizinho(db, fab):
    # A (sai em 1 dia) no chão, B (7 dias) em cima, C (5 dias) em cima de B:
    # C não atrapalha B, mas atrapalha A. São 2 conflitos (B e C).
    posicoes = fab.posicoes(pilhas=1)
    fab.container(status="no_patio", posicao=_pos(posicoes, 1, 1), escala=_escala(fab, db, 1))
    fab.container(status="no_patio", posicao=_pos(posicoes, 1, 2), escala=_escala(fab, db, 7))
    fab.container(status="no_patio", posicao=_pos(posicoes, 1, 3), escala=_escala(fab, db, 5))
    assert monitor.painel(db)["patio"]["conflitos_empilhamento"] == 2


def test_sugestao_olha_a_pilha_inteira(db, fab):
    # Pilha 1: chão sai em 1 dia, 2º nível em 9 dias. Pilha 2: chão sai em 9 dias, 2º em 9 dias.
    posicoes = fab.posicoes(pilhas=2, alturas=3)
    nove = _escala(fab, db, 9)
    fab.container(status="no_patio", posicao=_pos(posicoes, 1, 1), escala=_escala(fab, db, 1))
    fab.container(status="no_patio", posicao=_pos(posicoes, 1, 2), escala=nove)
    fab.container(status="no_patio", posicao=_pos(posicoes, 2, 1), escala=nove)
    fab.container(status="no_patio", posicao=_pos(posicoes, 2, 2), escala=nove)
    novo = fab.container(escala=_escala(fab, db, 5))
    # Na pilha 1 o vizinho de baixo (9 dias) não seria bloqueado, mas o do chão (1 dia) sim.
    assert patio.sugerir_posicao(db, novo).endereco == "A-01-02-3"
