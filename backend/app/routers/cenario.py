from fastapi import APIRouter, Depends
from sqlalchemy.orm import Session

from app.core.database import get_db
from app.core.deps import get_usuario_atual, so_admin
from app.models import Usuario
from app.schemas.cenario import CenarioSaida, EncherEntrada, EncherSaida, EscalaSantosEntrada
from app.services import cenario as servico

router = APIRouter(tags=["Simulação"])


@router.get(
    "/simulacao/cenario",
    response_model=CenarioSaida,
    summary="Cenário do pátio (crescente ou Escala Santos) e números de referência do Porto de Santos",
)
def obter(_: Usuario = Depends(get_usuario_atual), db: Session = Depends(get_db)):
    return servico.obter(db)


@router.post(
    "/simulacao/cenario/santos",
    response_model=CenarioSaida,
    summary="Escala Santos: abre os blocos de um terminal de Santos e já enche o pátio (padrão: 70%)",
    description=(
        "Abre os blocos que faltam e põe containers até a ocupação pedida (padrão 70%), arrumados por ETD, "
        "para a simulação começar com o porto movimentado. Idempotente: chamar de novo não cria blocos "
        "repetidos nem passa da ocupação. Blocos já existentes são mantidos."
    ),
)
def aplicar_santos(
    dados: EscalaSantosEntrada | None = None,
    usuario: Usuario = Depends(so_admin),
    db: Session = Depends(get_db),
):
    return servico.aplicar_santos(db, usuario, (dados or EscalaSantosEntrada()).ocupacao_pct)


@router.post(
    "/simulacao/encher",
    response_model=EncherSaida,
    summary="Carga inicial: enche o pátio até a ocupação pedida (ex.: 70%)",
    description=(
        "Põe containers no pátio de uma vez, como se tivessem passado pelo portão (com movimentação "
        "gate_in), arrumados por ETD. Serve para a simulação começar com o porto já movimentado."
    ),
)
def encher(dados: EncherEntrada, usuario: Usuario = Depends(so_admin), db: Session = Depends(get_db)):
    return servico.encher(db, usuario, dados.ocupacao_pct)
