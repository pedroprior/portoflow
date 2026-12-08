"""Cenário Escala Santos: o pátio ganha as dimensões de um terminal de Santos."""

from app.services import cenario


def test_cenario_comeca_crescente_com_referencias_de_santos(client, fab, operador):
    r = client.get("/simulacao/cenario", headers=fab.headers(operador))
    assert r.status_code == 200, r.text
    dados = r.json()
    assert dados["cenario"] == "crescente"
    assert dados["blocos_santos"] == []
    ref = dados["referencia"]
    assert ref["teu_ano"] == 5_900_000
    assert ref["teu_dia"] == round(5_900_000 / 365)
    assert ref["navios_dia"] == round(5_700 / 365, 1)


def test_escala_santos_abre_os_blocos_que_faltam_e_e_idempotente(client, fab, admin):
    fab.posicoes(bloco="A")  # pátio pequeno de antes: mantido, e o nome A não é reaproveitado
    h = fab.headers(admin)

    r = client.post("/simulacao/cenario/santos", json={"ocupacao_pct": 0}, headers=h)
    assert r.status_code == 200, r.text
    dados = r.json()
    assert dados["cenario"] == "santos"
    assert len(dados["blocos_abertos"]) == cenario.BLOCOS_SANTOS
    assert "A" not in dados["blocos_abertos"]
    assert dados["blocos_total"] == cenario.BLOCOS_SANTOS + 1
    assert dados["carga_inicial"] is None  # 0% = blocos vazios

    por_bloco = cenario.BLOCO_SANTOS["fileiras"] * cenario.BLOCO_SANTOS["pilhas"] * cenario.BLOCO_SANTOS["alturas"]
    bloco = dados["blocos_abertos"][0]
    posicoes = client.get(f"/patio/posicoes?bloco={bloco}", headers=h).json()
    assert len(posicoes) == por_bloco == 600
    assert {p["bloco"] for p in posicoes} == {bloco}

    de_novo = client.post("/simulacao/cenario/santos", json={"ocupacao_pct": 0}, headers=h).json()
    assert de_novo["blocos_abertos"] == []
    assert de_novo["blocos_total"] == cenario.BLOCOS_SANTOS + 1


def test_escala_santos_ja_comeca_com_o_patio_70_por_cento_cheio(client, fab, admin):
    fab.cliente()
    fab.escala()
    h = fab.headers(admin)
    assert client.get("/simulacao/cenario", headers=h).json()["terminal"]["ocupacao_inicial_pct"] == 70

    dados = client.post("/simulacao/cenario/santos", headers=h).json()  # sem corpo: padrão de 70%
    total = cenario.BLOCOS_SANTOS * 600
    assert dados["carga_inicial"] == {"inseridos": round(total * 0.7), "ocupacao_pct": 70.0}

    painel = client.get("/monitor/painel", headers=h).json()
    assert painel["patio"]["ocupacao_pct"] == 70.0
    assert painel["patio"]["conflitos_empilhamento"] == 0  # arrumado por ETD

    de_novo = client.post("/simulacao/cenario/santos", headers=h).json()
    assert de_novo["carga_inicial"]["inseridos"] == 0  # não passa de 70%


def test_filtro_por_bloco_traz_so_os_ocupantes_do_bloco(client, fab, operador):
    a = fab.posicoes(bloco="A")
    b = fab.posicoes(bloco="B")
    fab.container(status="no_patio", posicao=a[0])
    fab.container(status="no_patio", posicao=b[0])
    h = fab.headers(operador)
    so_b = client.get("/patio/posicoes?bloco=B", headers=h).json()
    assert {p["bloco"] for p in so_b} == {"B"}
    assert sum(p["ocupada"] for p in so_b) == 1


def test_encher_patio_ate_a_ocupacao_pedida_sem_conflito(client, fab, admin):
    fab.posicoes(pilhas=4, alturas=5, bloco="A")  # 20 posições
    fab.cliente()
    fab.escala()
    h = fab.headers(admin)

    r = client.post("/simulacao/encher", json={"ocupacao_pct": 70}, headers=h)
    assert r.status_code == 200, r.text
    assert r.json() == {"inseridos": 14, "ocupacao_pct": 70.0}

    painel = client.get("/monitor/painel", headers=h).json()
    assert painel["patio"]["ocupadas"] == 14
    assert painel["patio"]["conflitos_empilhamento"] == 0  # quem sai antes ficou em cima
    assert painel["movimentacoes_total"]["gate_in"] == 14

    posicoes = client.get("/patio/posicoes", headers=h).json()
    ocupada = {(p["pilha"], p["altura"]): p["ocupada"] for p in posicoes}
    assert all(ocupada[(pi, a - 1)] for (pi, a), tem in ocupada.items() if tem and a > 1)  # nada flutuando

    de_novo = client.post("/simulacao/encher", json={"ocupacao_pct": 70}, headers=h).json()
    assert de_novo["inseridos"] == 0


def test_encher_exige_admin_e_ocupacao_valida(client, fab, admin, operador):
    assert client.post("/simulacao/encher", json={"ocupacao_pct": 70}, headers=fab.headers(operador)).status_code == 403
    assert client.post("/simulacao/encher", json={"ocupacao_pct": 120}, headers=fab.headers(admin)).status_code == 422
